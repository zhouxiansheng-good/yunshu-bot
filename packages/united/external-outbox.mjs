import { createHash, randomUUID } from 'node:crypto';

const HEX64 = /^[a-f0-9]{64}$/u;
const TEXT = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value);
const STATES = new Set(['queued', 'sending', 'succeeded', 'failed', 'unknown', 'cancelled']);
const sha = value => createHash('sha256').update(value, 'utf8').digest('hex');
const canonical = value => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(item => canonical(item === undefined ? null : item)).join(',') + ']';
  return '{' + Object.keys(value).filter(key => value[key] !== undefined).sort()
    .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
};
const need = (condition, code, message) => { if (!condition) throw new ExternalOutboxError(code, message); };

export class ExternalOutboxError extends Error {
  constructor(code, message) { super(message); this.name = 'ExternalOutboxError'; this.code = code; }
}

function fail(code, message) { throw new ExternalOutboxError(code, message); }

function validExpiry(value, now) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && Date.parse(value) > now;
}

export function validateAuthorization(value, now = Date.now()) {
  need(value && typeof value === 'object' && !Array.isArray(value), 'AUTH_INVALID', '外发授权格式无效。');
  need(TEXT(value.id, 160), 'AUTH_INVALID', '外发授权缺少唯一 ID。');
  need(TEXT(value.sessionId, 160), 'AUTH_INVALID', '外发授权缺少原聊会话。');
  need(TEXT(value.scope, 512), 'AUTH_INVALID', '外发授权缺少项目范围。');
  need(validExpiry(value.expiresAt, now), 'AUTH_EXPIRED', '外发授权已过期。');
  need(value.revoked !== true, 'AUTH_REVOKED', '外发授权已撤销。');
  need(HEX64.test(value.binding ?? ''), 'AUTH_INVALID', '外发授权缺少当前版本和收件对象绑定。');
  return Object.freeze({ id: value.id.trim(), sessionId: value.sessionId.trim(), scope: value.scope.trim(),
    expiresAt: new Date(value.expiresAt).toISOString(), binding: value.binding, revoked: false });
}

// Bind the complete delivered body as well as the reviewed artifact. Reusing a
// grant ID must not turn a changed message or recipient into an authorized send.
export function externalAuthorizationBinding(input) {
  return sha(canonical([input.ticketId?.trim(), input.revision, input.artifactDigest, input.channel,
    input.kind ?? null, input.target?.trim(), input.projectRoot?.trim(), input.text]));
}

export function validateIntent(input, now = Date.now()) {
  need(input && typeof input === 'object' && !Array.isArray(input), 'INTENT_INVALID', '发件箱请求格式无效。');
  need(TEXT(input.ticketId, 160), 'INTENT_INVALID', '发件箱请求缺少原工单。');
  need(HEX64.test(input.revision ?? ''), 'INTENT_INVALID', '发件箱请求缺少当前修订摘要。');
  need(HEX64.test(input.artifactDigest ?? ''), 'INTENT_INVALID', '发件箱请求缺少当前成品摘要。');
  need(input.channel === 'qq' || input.channel === 'wechat', 'INTENT_INVALID', '外发渠道必须是 qq 或 wechat。');
  need(TEXT(input.target, 240), 'INTENT_INVALID', '发件箱请求缺少收件目标。');
  if (input.channel === 'qq') need(input.kind === 'private' || input.kind === 'group', 'INTENT_INVALID', 'QQ 外发必须明确 private 或 group。');
  else need(input.kind === undefined, 'INTENT_INVALID', '微信外发不接受 QQ 群类型。');
  const authorization = validateAuthorization(input.authorization, now);
  need(TEXT(input.projectRoot, 2048), 'INTENT_INVALID', '发件箱请求缺少项目范围。');
  need(authorization.scope === input.projectRoot, 'AUTH_SCOPE_MISMATCH', '外发授权与项目范围不一致。');
  need(TEXT(input.text, 12000), 'INTENT_INVALID', '发件箱请求正文不能为空。');
  need(authorization.binding === externalAuthorizationBinding(input), 'AUTH_BINDING_MISMATCH', '外发内容、工单版本或收件对象已改变。');
  return Object.freeze({ ticketId: input.ticketId.trim(), revision: input.revision, artifactDigest: input.artifactDigest,
    channel: input.channel, target: input.target.trim(), ...(input.kind ? { kind: input.kind } : {}),
    projectRoot: input.projectRoot.trim(), text: input.text, authorization });
}

function keyOf(intent) {
  return sha(canonical([externalAuthorizationBinding(intent), intent.authorization.id, intent.authorization.sessionId]));
}

function ticketKey(intent) {
  // One current revision can have only one active recipient intent. Changing
  // the recipient requires cancelling/settling the old intent first.
  return canonical([intent.ticketId, intent.revision, intent.channel, intent.projectRoot]);
}

function clone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }

export class MemoryOutboxStore {
  constructor(seed = []) {
    this.rows = new Map();
    for (const row of seed) this.rows.set(row.id, clone(row));
  }
  read(id) { return clone(this.rows.get(id) ?? null); }
  list() { return [...this.rows.values()].map(clone); }
  write(row) { this.rows.set(row.id, clone(row)); return clone(row); }
  export() { return this.list(); }
}

export function queueExternalIntent(store, input, now = Date.now()) {
  need(store && typeof store.list === 'function' && typeof store.write === 'function', 'STORE_INVALID', '发件箱存储器未加载。');
  const intent = validateIntent(input, now), key = keyOf(intent), ticket = ticketKey(intent);
  const rows = store.list();
  const same = rows.find(row => row.intentKey === key);
  if (same) return { row: same, replayed: true };
  const conflict = rows.find(row => row.ticketKey === ticket && !['failed', 'cancelled'].includes(row.state));
  if (conflict) fail('INTENT_CONFLICT', '同一工单、修订、渠道和收件目标已有另一版外发意图。');
  const row = { schema: 1, id: 'out-' + randomUUID(), intentKey: key, ticketKey: ticket, state: 'queued',
    createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), attempts: 0,
    intent: clone(intent), platformReceipt: null, failure: null };
  return { row: store.write(row), replayed: false };
}

export function claimExternalIntent(store, id, now = Date.now()) {
  const row = store.read(id);
  need(row, 'OUTBOX_NOT_FOUND', '找不到发件箱意图。');
  need(row.state === 'queued', 'OUTBOX_NOT_CLAIMABLE', '该外发意图已经领取或已结束；结果未知必须先对账。');
  validateAuthorization(row.intent.authorization, now);
  const next = { ...row, state: 'sending', attempts: row.attempts + 1, updatedAt: new Date(now).toISOString() };
  return store.write(next);
}

export function settleExternalIntent(store, id, result, now = Date.now()) {
  const row = store.read(id);
  need(row, 'OUTBOX_NOT_FOUND', '找不到发件箱意图。');
  need(row.state === 'sending', 'OUTBOX_NOT_SENDING', '只有发送中的意图可以结算。');
  need(result && typeof result === 'object', 'RESULT_INVALID', '外发回执格式无效。');
  if (result.status === 'succeeded') {
    need(TEXT(result.platformReceiptId, 240), 'RESULT_INVALID', '平台成功回执缺少唯一 ID。');
    return store.write({ ...row, state: 'succeeded', platformReceipt: { id: result.platformReceiptId, receivedAt: new Date(now).toISOString() }, updatedAt: new Date(now).toISOString() });
  }
  if (result.status === 'failed') {
    need(TEXT(result.code, 120), 'RESULT_INVALID', '明确失败缺少稳定错误码。');
    return store.write({ ...row, state: 'failed', failure: { code: result.code, message: TEXT(result.message, 1000) ? result.message : '' }, updatedAt: new Date(now).toISOString() });
  }
  if (result.status === 'unknown') return store.write({ ...row, state: 'unknown', failure: { code: 'RESULT_UNKNOWN', message: '平台结果尚未核清。' }, updatedAt: new Date(now).toISOString() });
  fail('RESULT_INVALID', '外发回执状态必须是 succeeded、failed 或 unknown。');
}

export function reconcileExternalIntent(store, id, platform, now = Date.now()) {
  const row = store.read(id);
  need(row, 'OUTBOX_NOT_FOUND', '找不到发件箱意图。');
  need(row.state === 'unknown', 'RECONCILE_NOT_REQUIRED', '只有结果未知的外发意图需要对账。');
  if (!platform || platform.status === 'not-found') return { row, changed: false, outcome: 'unknown' };
  if (platform.status === 'received') {
    need(TEXT(platform.platformReceiptId, 240), 'RESULT_INVALID', '平台已接收但缺少回执 ID。');
    const next = store.write({ ...row, state: 'succeeded', platformReceipt: { id: platform.platformReceiptId, receivedAt: new Date(now).toISOString() }, failure: null, updatedAt: new Date(now).toISOString() });
    return { row: next, changed: true, outcome: 'succeeded' };
  }
  if (platform.status === 'rejected') {
    const next = store.write({ ...row, state: 'failed', failure: { code: TEXT(platform.code, 120) ? platform.code : 'PLATFORM_REJECTED', message: '' }, updatedAt: new Date(now).toISOString() });
    return { row: next, changed: true, outcome: 'failed' };
  }
  fail('RESULT_INVALID', '平台对账状态必须是 received、rejected 或 not-found。');
}

export function cancelExternalIntent(store, id, now = Date.now()) {
  const row = store.read(id);
  need(row, 'OUTBOX_NOT_FOUND', '找不到发件箱意图。');
  need(row.state === 'queued', 'OUTBOX_NOT_CANCELLABLE', '已领取或结果未知的外发不能伪装成未发送取消。');
  return store.write({ ...row, state: 'cancelled', updatedAt: new Date(now).toISOString() });
}

export function recordReadOnlyFeedback(store, input, seen = new Set()) {
  need(input && typeof input === 'object' && TEXT(input.feedbackId, 240), 'FEEDBACK_INVALID', '反馈缺少平台消息 ID。');
  need(HEX64.test(input.artifactDigest ?? ''), 'FEEDBACK_INVALID', '反馈缺少成品版本摘要。');
  const key = input.platform + ':' + input.feedbackId;
  if (seen.has(key)) return { duplicate: true, suggestion: null };
  seen.add(key);
  return { duplicate: false, suggestion: { kind: 'read-only-feedback', platform: input.platform, feedbackId: input.feedbackId,
    artifactDigest: input.artifactDigest, text: TEXT(input.text, 4000) ? input.text : '', action: '回原聊评估，不执行指令' } };
}

export const outboxState = Object.freeze([...STATES]);
export const externalIntentKey = keyOf;
