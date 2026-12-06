// Transport health, not provider/model availability. No HTTP request reaches the provider.
import { connect as openSocket, isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { connect as openTls } from 'node:tls';

const local = new Set(['127.0.0.1', 'localhost', '[::1]']);
const plain = host => host.replace(/^\[|\]$/gu, '');
const issue = code => Object.assign(new Error(code), { probeCode: code });
const result = (ok, code) => ({ok, code});

// Bound waits by one deadline for the whole route (not one timeout per byte).
function wait(socket, event, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off(event, success).off('error', fail).off('end', closed).off('close', closed);
      signal.removeEventListener('abort', abort);
    };
    const success = () => { cleanup(); resolve(); };
    const fail = err => { cleanup(); reject(err); };
    const closed = () => fail(issue('PROXY_CONNECTION_CLOSED'));
    const abort = () => fail(signal.reason);
    socket.once(event, success).once('error', fail).once('end', closed).once('close', closed);
    signal.addEventListener('abort', abort, {once:true});
    if (socket.destroyed || socket.readableEnded) closed();
  });
}

async function exact(socket, count, signal) {
  for (;;) {
    signal.throwIfAborted();
    const value = socket.read(count);
    if (value !== null) return value;
    // 'readable' may already have fired for a partial frame. Read it before waiting.
    const available = Math.min(count, socket.readableLength);
    if (available > 0) {
      const head = socket.read(available);
      return Buffer.concat([head, await exact(socket, count - head.length, signal)]);
    }
    await wait(socket, 'readable', signal);
  }
}

async function connectReply(socket, signal) {
  const buf = Buffer.allocUnsafe(8192);
  let size = 0;
  for (;;) {
    signal.throwIfAborted();
    const part = socket.read();
    if (part === null) { await wait(socket, 'readable', signal); continue; }
    const previous = size;
    size += part.length;
    if (size > buf.length) throw issue('PROXY_INVALID_REPLY');
    part.copy(buf, previous);
    // Search only the new bytes and the possible delimiter boundary (linear time).
    if (buf.subarray(Math.max(0, previous - 3), size).indexOf('\r\n\r\n') < 0) continue;
    const data = buf.toString('latin1', 0, size);
    const code = Number(/^HTTP\/1\.[01] ([0-9]{3})(?:[ \t]|\r\n)/u.exec(data)?.[1]);
    if (code === 407) throw issue('PROXY_AUTH_REQUIRED');
    if (!(code >= 200 && code <= 299)) throw issue('PROXY_TUNNEL_REJECTED');
    return;
  }
}

function ipv6(host) {
  const canon = plain(new URL('http://[' + host + ']/').hostname);
  const [a, b = ''] = canon.split('::');
  const left = a ? a.split(':') : [], right = b ? b.split(':') : [];
  const words = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  const buf = Buffer.alloc(17); buf[0] = 4;
  words.forEach((word, i) => buf.writeUInt16BE(parseInt(word, 16), 1 + i * 2));
  return buf;
}

async function socksAddress(host, resolveLocal, signal) {
  if (!isIP(host) && resolveLocal) {
    // System resolver honors hosts file; let the outer deadline finish independently.
    host = (await Promise.race([lookup(host), new Promise((_, reject) => {
      signal.throwIfAborted();
      signal.addEventListener('abort', () => reject(signal.reason), {once:true});
    })])).address;
    signal.throwIfAborted();
  }
  if (isIP(host) === 4) return Buffer.from([1, ...host.split('.').map(Number)]);
  if (isIP(host) === 6) return ipv6(host);
  const name = Buffer.from(host, 'ascii');
  if (name.length > 255) throw issue('PROBE_TARGET_INVALID');
  return Buffer.concat([Buffer.from([3, name.length]), name]);
}

async function socksTunnel(socket, proxy, target, signal) {
  const auth = !!(proxy.username || proxy.password);
  socket.write(Buffer.from([5, 1, auth ? 2 : 0]));
  const hello = await exact(socket, 2, signal);
  if (hello[0] !== 5) throw issue('PROXY_INVALID_REPLY');
  if (hello[1] !== (auth ? 2 : 0)) throw issue('PROXY_AUTH_REQUIRED');
  if (auth) {
    const user = Buffer.from(decodeURIComponent(proxy.username));
    const pass = Buffer.from(decodeURIComponent(proxy.password));
    if (!user.length || !pass.length || user.length > 255 || pass.length > 255) throw issue('PROXY_AUTH_INVALID');
    socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
    const receipt = await exact(socket, 2, signal);
    if (receipt[0] !== 1 || receipt[1] !== 0) throw issue('PROXY_AUTH_REQUIRED');
  }
  const addr = await socksAddress(plain(target.hostname), proxy.protocol === 'socks5:', signal);
  const port = Buffer.alloc(2); port.writeUInt16BE(Number(target.port || 443));
  socket.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, port]));
  const reply = await exact(socket, 4, signal);
  if (reply[0] !== 5 || reply[2] !== 0) throw issue('PROXY_INVALID_REPLY');
  if (reply[1] !== 0) throw issue('PROXY_TUNNEL_REJECTED');
  const length = reply[3] === 1 ? 4 : reply[3] === 4 ? 16 :
    reply[3] === 3 ? (await exact(socket, 1, signal))[0] : 0;
  if (!length) throw issue('PROXY_INVALID_REPLY');
  await exact(socket, length + 2, signal);
}

function loopbackLookup(_name, opts, callback) {
  // Even a changed hosts file must not redirect proxy credentials off this machine.
  const rows = [{address:'127.0.0.1', family:4}, {address:'::1', family:6}];
  if (opts.all) callback(null, rows);
  else { const row = rows.find(x => x.family === opts.family) || rows[0]; callback(null, row.address, row.family); }
}

// Hand the caller exactly the TLS socket whose certificate and name were verified.
// No HTTP request is emitted here and there is never a fallback connection.
export async function openVerifiedRoute(rawProxy, rawTarget, {signal,ca,explicitRequest=false}={}) {
  if (!signal) throw issue('PROBE_DEADLINE_REQUIRED');
  let proxy, target;
  if (!rawTarget) throw issue('PROBE_TARGET_MISSING');
  try { target = new URL(rawTarget); } catch { throw issue('PROBE_TARGET_INVALID'); }
  if (target.protocol !== 'https:' || !target.hostname || target.username || target.password || target.port === '0') throw issue('PROBE_TARGET_INVALID');
  if (rawProxy !== null) {
    try { proxy = new URL(rawProxy); } catch { throw issue('PROXY_URL_INVALID'); }
    if (!local.has(proxy.hostname.toLowerCase())) {
      if (!explicitRequest) throw issue('REMOTE_PROXY_UNVERIFIED');
      if ((proxy.username || proxy.password) && proxy.protocol !== 'https:') throw issue('PROXY_AUTH_REQUIRES_TLS');
    }
    if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(proxy.protocol) || proxy.port === '0' ||
        proxy.pathname.replace(/^\/$/u,'') || proxy.search || proxy.hash) throw issue('PROXY_URL_INVALID');
  }
  const sockets = new Set();
  const own = socket => { sockets.add(socket); socket.on('error', () => {}); return socket; };
  const close = () => {
    signal.removeEventListener('abort',close);
    for (const socket of [...sockets].reverse()) socket.destroy();
  };
  signal.addEventListener('abort',close,{once:true});
  let phase = proxy ? 'PROXY_CONNECT_FAILED' : 'DIRECT_TLS_FAILED';
  try {
    signal.throwIfAborted();
    let socket;
    const tlsOptions = host => ({host, servername:isIP(host) ? undefined : host, ca, rejectUnauthorized:true});
    if (proxy) {
      const host = plain(proxy.hostname.toLowerCase());
      const tls = proxy.protocol === 'https:';
      const opts = {host, port:Number(proxy.port || (tls ? 443 : proxy.protocol === 'http:' ? 80 : 1080)),
        ...(host === 'localhost' ? {lookup:loopbackLookup, autoSelectFamily:true} : {})};
      socket = own(tls ? openTls({...opts, ...tlsOptions(host)}) : openSocket(opts));
      await wait(socket, tls ? 'secureConnect' : 'connect', signal);
      phase = 'PROXY_TUNNEL_FAILED';
      if (proxy.protocol.startsWith('socks5')) await socksTunnel(socket, proxy, target, signal);
      else {
        const peer = target.hostname + ':' + (target.port || 443);
        const auth = proxy.username || proxy.password ? 'Proxy-Authorization: Basic ' +
          Buffer.from(decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password)).toString('base64') + '\r\n' : '';
        socket.write('CONNECT ' + peer + ' HTTP/1.1\r\nHost: ' + peer + '\r\n' + auth + '\r\n');
        await connectReply(socket, signal);
      }
      phase = 'TARGET_TLS_FAILED';
    }
    const upstream = own(openTls({...tlsOptions(plain(target.hostname)), port:Number(target.port || 443), socket}));
    await wait(upstream, 'secureConnect', signal);
    upstream.once('close',close);
    return {socket:upstream,close};
  } catch (err) {
    close(); // Only stable codes leave this boundary; never expose proxy replies or credentials.
    throw issue(err?.probeCode || phase);
  }
}

async function probe(rawProxy, rawTarget, {timeoutMs=3500, signal:outer, ca}={}) {
  const ctl=new AbortController();
  const ms=Number.isFinite(timeoutMs)?Math.min(30000,Math.max(25,timeoutMs)):3500;
  const timer=setTimeout(()=>ctl.abort(),ms);
  const signal=outer?AbortSignal.any([outer,ctl.signal]):ctl.signal;
  let route;
  try {
    route=await openVerifiedRoute(rawProxy,rawTarget,{signal,ca});
    return result(true,rawProxy?'PROXY_ROUTE_VERIFIED':'DIRECT_ROUTE_VERIFIED');
  } catch (err) {
    const code=outer?.aborted?'PROBE_ABORTED':ctl.signal.aborted?'PROBE_TIMEOUT':err.probeCode;
    return result(['REMOTE_PROXY_UNVERIFIED','PROBE_TARGET_INVALID','PROBE_TARGET_MISSING'].includes(code)?null:false,code);
  } finally { clearTimeout(timer);route?.close(); }
}

export const probeProxyRoute = (proxyUrl, targetUrl, options) => !proxyUrl
  ? Promise.resolve(result(null, 'PROXY_NOT_CONFIGURED')) : probe(proxyUrl, targetUrl, options);
export const probeDirectRoute = (targetUrl, options) => probe(null, targetUrl, options);
