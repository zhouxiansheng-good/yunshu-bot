import { open } from 'node:fs/promises';
import { get } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createChannelApiFetch } from './channel-api-fetch.mjs';
import { probeRelay } from './codex-relay.mjs';
import { profiles, workerAdapter, workerApiKey } from './worker-profiles.mjs';

const maxBytes = 2 * 1024 * 1024;
const maxModels = 1000;
const networkFetch = createChannelApiFetch({timeoutMs: 12000});
const modelId = /^[A-Za-z0-9][A-Za-z0-9.+/:@_-]{0,159}$/u;
const result = (state, reason, models = []) => ({state, models, ...(reason ? {reason} : {})});
const loopbacks = new Set(['127.0.0.1', 'localhost', '[::1]']);

function requestModels(url, init) {
  if (url.protocol === 'https:') return networkFetch(url, init);
  // HTTP is only allowed for saved loopback connections. Do not forward a
  // loopback key through a proxy or resolve "localhost" to a remote address.
  const target = new URL(url);
  if (target.hostname === 'localhost') target.hostname = '127.0.0.1';
  return new Promise((resolve, reject) => {
    const req = get(target, {headers: init.headers, signal: init.signal, agent: false}, response => {
      const status = response.statusCode;
      if (status >= 300 && status < 400) {
        response.destroy();
        reject(Object.assign(Error('CHANNEL_REDIRECT_DENIED'), {code: 'CHANNEL_REDIRECT_DENIED'}));
        return;
      }
      resolve({ok: status >= 200 && status < 300, status, body: Readable.toWeb(response)});
    });
    req.once('error', reject);
  });
}

function options(rows, idKey, labelKey, secret = '') {
  const models = new Map();
  for (const row of rows) {
    const id = row?.[idKey];
    if (typeof id !== 'string' || !modelId.test(id) || /^(?:sk-|AIza|ghp_)/u.test(id) ||
        secret && id.includes(secret) || models.has(id)) continue;
    const label = row[labelKey];
    models.set(id, {id, label: typeof label === 'string' && label.trim() && label.length <= 120 &&
      !/[\p{Cc}\p{Cf}]/u.test(label) && !(secret && label.includes(secret)) ? label.trim() : id});
    if (models.size === maxModels) break;
  }
  return [...models.values()];
}

async function boundedJson(response) {
  const reader = response.body?.getReader();
  if (!reader) throw Error('MODEL_CATALOG_EMPTY_BODY');
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw Error('MODEL_CATALOG_TOO_LARGE');
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function codexCache(worker, configuredHome, signal) {
  // A local Codex client can be configured to use a relay. Its cached ChatGPT
  // list does not attest that the relay serves the same models.
  const directory = worker.home || configuredHome || process.env.CODEX_HOME || join(homedir(), '.codex');
  if (!['official-provider', 'relay-config-unavailable'].includes(probeRelay(directory).reason))
    return result('unsupported', '此本机 Codex 使用自定义渠道，请按对应客户端设置填写模型标识。');
  let file;
  try {
    file = await open(join(directory, 'models_cache.json'), 'r');
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw Error('MODEL_CACHE_INVALID');
    const buffer = Buffer.alloc(stat.size + 1);
    let count = 0;
    while (count < buffer.length) {
      signal.throwIfAborted();
      const {bytesRead} = await file.read(buffer, count, buffer.length - count);
      if (!bytesRead) break;
      count += bytesRead;
    }
    if (count !== stat.size) throw Error('MODEL_CACHE_CHANGED');
    const cache = JSON.parse(buffer.subarray(0, count).toString('utf8'));
    const models = options(cache.models.filter(row => row?.visibility === 'list'), 'slug', 'display_name');
    return models.length ? result('ready', '来自本机 Codex 最近一次缓存。', models)
      : result('unavailable', '本机 Codex 缓存里没有可显示的模型。');
  } catch {
    signal.throwIfAborted();
    return result('unavailable', '暂未读到本机 Codex 模型列表。可先打开 Codex，或手动填写。');
  } finally {
    await file?.close();
  }
}

export async function workerModelCatalog(directory, id, signal, {
  codexHome, request = requestModels, keyFor = workerApiKey,
} = {}) {
  signal?.throwIfAborted();
  const worker = profiles(directory.config()).find(row => row.id === id);
  if (!worker || !worker.enabled) return result('unavailable', '请先保存并启用该成员，再读取模型。');
  const adapter = workerAdapter(worker);
  const deadline = AbortSignal.timeout(15000);
  const cancel = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const isCurrent = () => {
    const latest = profiles(directory.config()).find(row => row.id === id);
    return latest?.enabled && ['stamp', 'provider', 'mode', 'endpoint', 'secret', 'home', 'auth']
      .every(field => latest[field] === worker[field]);
  };
  if (worker.mode === 'local') {
    if (adapter !== 'codex') return result('unsupported', '本机 Claude Code 没有可读取的模型目录，可沿用客户端默认模型或手动填写。');
    const catalog = await codexCache(worker, codexHome, cancel);
    return isCurrent() ? catalog : result('unavailable', '成员连接已更新，请重新读取。');
  }
  if (!worker.secret) return result('unavailable', '请先保存此渠道的密钥。');

  try {
    const url = new URL(worker.endpoint);
    // The channel credential is scoped to its saved origin. Match the
    // Responses base verbatim and add the version prefix for Messages roots.
    const safeTransport = url.protocol === 'https:' || url.protocol === 'http:' && loopbacks.has(url.hostname);
    if (!safeTransport || url.username || url.password || url.search || url.hash)
      return result('unsupported', '请使用 HTTPS 或本机回环地址读取模型。');
    const base = url.pathname.replace(/\/+$/u, '');
    url.pathname = base + (adapter === 'claude' && !/\/v\d+$/u.test(base) ? '/v1' : '') + '/models';
    const key = await keyFor(worker, cancel);
    cancel.throwIfAborted();
    if (!isCurrent()) return result('unavailable', '成员连接已更新，请重新读取。');
    const headers = adapter === 'claude' && worker.auth === 'key'
      ? {'x-api-key': key} : {authorization: 'Bearer ' + key};
    if (adapter === 'claude') headers['anthropic-version'] = '2023-06-01';
    const response = await request(url, {method: 'GET', headers, signal: cancel, redirect: 'error'});
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if ([401, 403].includes(response.status)) return result('unavailable', '渠道拒绝读取模型，请核对账号权限或密钥。');
      if ([404, 405, 410, 501].includes(response.status)) return result('unsupported', '渠道未开放模型列表，可手动填写模型标识。');
      return result('unavailable', '渠道读取模型失败（HTTP ' + response.status + '）。');
    }
    const data = await boundedJson(response);
    cancel.throwIfAborted();
    if (!isCurrent()) return result('unavailable', '成员连接已更新，请重新读取。');
    if (!Array.isArray(data?.data)) return result('unavailable', '渠道返回的模型列表格式无效。');
    const models = options(data.data, 'id', 'display_name', key);
    return models.length ? result('ready', data.has_more ? '渠道还有更多模型，可手动填写其他模型标识。' : null, models)
      : result('unavailable', '渠道未返回可显示的模型标识。');
  } catch (error) {
    signal?.throwIfAborted();
    return result('unavailable', deadline.aborted ? '读取模型超时，请重试。' :
      error?.code === 'CHANNEL_REDIRECT_DENIED' ? '渠道要求跳转，请核对已保存的接口地址。' :
        '无法读取渠道模型，请核对已保存的连接与密钥。');
  }
}
