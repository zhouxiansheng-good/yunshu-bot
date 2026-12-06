import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';

const runFile = promisify(execFile);
const LIMIT = 8;
const INPUT_LIMIT = 4096;
const INTERNET_SETTINGS = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`;
const ports = { 'http:': 80, 'https:': 443, 'socks5:': 1080, 'socks5h:': 1080 };

// Parse an authority, not a general URL: reject credentials, paths, numeric aliases,
// control characters and URL escapes instead of normalizing them into trusted endpoints.
function endpoint(value, allowBare = false) {
  if (typeof value !== 'string' || value.length > 128) return null;
  const match = /^(?:(https?|socks5h?):\/\/)?(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?\/?$/iu.exec(value.trim());
  if (!match || (!match[1] && !(allowBare && match[3]))) return null;
  const scheme = (match[1] || 'http').toLowerCase() + ':';
  const port = match[3] ? Number(match[3]) : ports[scheme];
  if (port < 1 || port > 65535) return null;
  return scheme + '//' + match[2].toLowerCase() + ':' + port;
}

function explicitList(raw) {
  if (typeof raw !== 'string' || raw.length > INPUT_LIMIT) return [];
  return raw.split(/[\s,;]+/u).map(value => endpoint(value)).filter(Boolean);
}

function manualList(settings) {
  if (!settings || settings.enabled !== true || settings.pac || typeof settings.server !== 'string' ||
      settings.server.length > INPUT_LIMIT) return [];
  const server = settings.server.trim();
  if (!server.includes('=')) return [endpoint(server, true)].filter(Boolean);
  // WinINET's "https=host:port" selects destinations, not the protocol to speak
  // to the proxy. A bare socks= mapping does not establish the SOCKS version.
  const parts = server.split(';').map(x => x.trim());
  const values = [];
  for (const label of ['https', 'http', 'socks']) {
    for (const part of parts) {
      const pair = /^(https|http|socks)\s*=\s*([^\s]+)$/iu.exec(part);
      if (!pair || pair[1].toLowerCase() !== label) continue;
      const url = endpoint(pair[2], label !== 'socks');
      if (url) values.push(url);
    }
  }
  return values;
}

async function readWindowsManualSettings() {
  // No shell, PAC execution, proxy bypass-list probing or enumeration of ports.
  // Read a single non-recursive key, so enable/server are not sampled by separate processes.
  const exe = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  const { stdout } = await runFile(exe, ['query', INTERNET_SETTINGS], {
    timeout: 1800, windowsHide: true, maxBuffer: 64 * 1024, encoding: 'utf8',
  });
  return parseWindowsProxySettings(stdout);
}

export function parseWindowsProxySettings(stdout) {
  const value = (name, type) => new RegExp('^[ \\t]*' + name + '[ \\t]+(?:' + type + ')[ \\t]+([^\\r\\n]*)', 'im').exec(stdout)?.[1]?.trim() || '';
  return {
    enabled: Number(value('ProxyEnable', 'REG_DWORD')) === 1,
    pac: Boolean(value('AutoConfigURL', 'REG_SZ|REG_EXPAND_SZ')),
    server: value('ProxyServer', 'REG_SZ'),
  };
}

/**
 * Returns an async () => string[] provider. YUNSHU_PROXY_CANDIDATES is a list of
 * full loopback proxy URLs, separated by commas, semicolons or whitespace.
 * Registry failures are negatively cached; explicit edits take effect next call.
 */
export function createProxyCandidateProvider({
  env = process.env, platform = process.platform, readSystem = readWindowsManualSettings,
  cacheMs = 5000, clock = () => performance.now(),
} = {}) {
  const ttl = Number.isFinite(cacheMs) ? Math.min(60000, Math.max(0, cacheMs)) : 5000;
  let cache = [], expiresAt = -Infinity, pending = null;
  return async () => {
    const explicit = explicitList(env.YUNSHU_PROXY_CANDIDATES);
    if (platform === 'win32' && clock() >= expiresAt) {
      pending ??= Promise.resolve().then(readSystem).then(manualList).catch(() => []).then(list => {
        cache = list;
        expiresAt = clock() + ttl;
      }).finally(() => { pending = null; });
      await pending;
    }
    return [...new Set([...explicit, ...cache])].slice(0, LIMIT);
  };
}
