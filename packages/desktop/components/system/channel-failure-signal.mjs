// Diagnostics are inspected locally; only this finite set crosses the host boundary.
// Inputs are thrown transport exceptions / native error envelopes, never model replies.
const valid=new Set(['CONNECTION','TIMEOUT','UPSTREAM_5XX','PROXY']);
const conn=/\b(?:ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ERR_SOCKET_CLOSED|UND_ERR_SOCKET|NETWORK_ERROR|CHANNEL_REQUEST_FAILED|CHANNEL_TLS_FAILED|DIRECT_TLS_FAILED|TARGET_TLS_FAILED)\b|stream disconnected before completion|error sending request for url|connection reset by peer|fetch failed|network (?:error|unreachable)|无法连接图像中转|本机未能与渠道建立或维持连接|网络连接(?:失败|中断)/iu;
const timeout=/\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT|CONNECT_TIMEOUT|CHANNEL_TIMEOUT|PROBE_TIMEOUT|TimeoutError)\b|connect(?:ion)? (?:timeout|timed out)|连接超时/iu;
const proxy=/\b(?:ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|PROXY_CONNECT_FAILED|PROXY_CONNECTION_FAILED|PROXY_CONNECTION_CLOSED|PROXY_TUNNEL_(?:FAILED|REJECTED)|PROXY_INVALID_REPLY|PROXY_CONFIG_UNSUPPORTED|PROXY_URL_INVALID)\b|proxy (?:connection|connect|tunnel) (?:failed|refused)|代理(?:端口|连接|隧道)(?:失效|拒绝|失败)/iu;
const veto=/\b(?:ABORT_ERR|AbortError|ERR_CANCELED|cancelled|canceled|invalid.api.key|authentication.failed|PROXY_AUTH_(?:REQUIRED|INVALID)|rate.limit|billing.error|invalid.request|model.not.found|permission.denied)\b|用户取消|已取消|额度不足|密钥未通过|请求频率过高/iu;
const upstream=[500,502,503,504,520,521,522,523,524,529];
export function transportSignal(error,signal) {
  if(signal?.aborted)return signal.reason?.name==='TimeoutError'?'TIMEOUT':null;
  const words=[],statuses=[],seen=new Set();
  for(let e=error;e&&seen.size<5&&!seen.has(e);e=typeof e==='object'?e.cause:null) {
    seen.add(e);
    for(const x of [e.status,e.statusCode,e.response?.status])if(/^[45]\d\d$/u.test(String(x)))statuses.push(Number(x));
    const msg=typeof e==='string'?e:[e.name,e.code,e.category,e.message].filter(x=>typeof x==='string').join(' ');
    words.push(msg.slice(0,1200));
  }
  const s=words.join(' | ');
  for(const m of s.matchAll(/\b(401|403|404|407|429)\b/gu))statuses.push(Number(m[1]));
  for(const m of s.matchAll(/(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?|unexpected status|api error)\s*[:=]?\s*([45]\d\d)\b/igu))statuses.push(Number(m[1]));
  if(veto.test(s)||statuses.some(x=>x<500||x===501))return null;
  if(statuses.some(x=>upstream.includes(x))||/\b(?:overloaded|server_error|service.unavailable)\b/iu.test(s))return 'UPSTREAM_5XX';
  if(proxy.test(s))return 'PROXY';
  if(timeout.test(s))return 'TIMEOUT';
  return conn.test(s)?'CONNECTION':null;
}

export function notifySignal(observer,provider,signalCode) {
  if(!valid.has(signalCode)||typeof observer!=='function')return;
  try{Promise.resolve(observer({provider,signalCode})).catch(()=>{});}catch{/* diagnostics never change the business result */}
}
export function nativeFailure(provider,o,signal) {
  if(signal?.aborted||!o||o.status!=='failed')return null;
  if(provider==='claude')return valid.has(o.channelSignal)?o.channelSignal:null;
  if(provider!=='codex')return null;
  // Native Codex error event strings only. A failed shell command, answer,
  // stderr log, or timeout of the entire coding job is not a network failure.
  return transportSignal((Array.isArray(o.errors)?o.errors:[]).slice(-5).map(e=>typeof e==='string'?e:e?.message??'').join(' | '));
}
// Narrower than the healer signal: only a settled native transport fault, not
// text in a thrown exception, a timeout, a tool item, or an unsettled writer.
export const isConfirmedNativeFault=code=>code==='CONNECTION'||code==='UPSTREAM_5XX'||code==='PROXY';
export function confirmedNativeFault(provider,outcome,signal) {
  if(signal?.aborted||outcome?.status!=='failed'||outcome.outcomeKnown===false||
     outcome.fresh?.providerOutcomeKnown===false)return null;
  const code=provider==='codex'?outcome.report?.terminalTransportSignal:
    provider==='claude'?outcome.terminalTransportSignal:null;
  return isConfirmedNativeFault(code)?code:null;
}
export async function watchNativeCall(observer,provider,fn,signal) {
  let result;
  try{result=await fn();}
  catch(error){if(!signal?.aborted)notifySignal(observer,provider,transportSignal(error));throw error;}
  notifySignal(observer,provider,nativeFailure(provider,result?.outcome,signal));return result;
}
