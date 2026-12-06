import { Agent, request } from 'node:https';
import { Readable, pipeline } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { openVerifiedRoute } from './proxy-route-probe.mjs';

const fail=code=>Object.assign(new Error(code),{code});
const bound=(s,max)=>typeof s==='string' && s.length<=max;
const ports={'http:':80,'https:':443,'socks5:':1080,'socks5h:':1080};
const envKeys=['https_proxy','HTTPS_PROXY','all_proxy','ALL_PROXY','http_proxy','HTTP_PROXY'];

function target(input) {
  let u;try{u=new URL(input);}catch{throw fail('CHANNEL_TARGET_INVALID');}
  if(u.protocol!=='https:'||u.username||u.password||!u.hostname||u.port==='0'||u.hash)throw fail('CHANNEL_TARGET_INVALID');
  return u;
}

function bypass(u,raw) {
  if(raw==null||!String(raw).trim())return false;
  if(!bound(raw,8192))throw fail('PROXY_NO_PROXY_INVALID');
  const host=u.hostname.toLowerCase().replace(/\.$/u,''),port=Number(u.port||443);
  let matched=false;
  for(const token of raw.trim().toLowerCase().split(/[,\s]+/u).filter(Boolean)){
    if(token==='*'){matched=true;continue;}
    // Exact hosts, domain suffixes with label boundaries and optional port. Never
    // interpret an unknown bypass token as permission to send credentials directly.
    const m=/^(\[[a-f\d:]+\]|(?:\*\.|\.)?[a-z\d_-]+(?:\.[a-z\d_-]+)*\.?)(?::(\d{1,5}))?$/u.exec(token);
    if(!m || (m[2] && (+m[2]<1 || +m[2]>65535)))throw fail('PROXY_NO_PROXY_INVALID');
    const h=m[1].replace(/^\*?\./u,'').replace(/\.$/u,'');
    if((!m[2]||+m[2]===port) && (h===host||host.endsWith('.'+h)))matched=true;
  }
  return matched;
}

// Only actual API requests consume full proxy credentials. No URL, headers or
// credentials from this function enter suggestions, watcher state, or public errors.
function rawProxy(u,env) {
  const raw=envKeys.map(k=>env[k]).find(v=>typeof v==='string'&&v.trim());
  if(!raw||bypass(u,env.no_proxy??env.NO_PROXY))return null;
  if(!bound(raw,8192))throw fail('PROXY_CONFIG_UNSUPPORTED');
  return raw.trim();
}
function requestProxy(u,env) {
  const raw=rawProxy(u,env);if(raw===null)return null;
  const m=/^(https?|socks5h?):\/\/(?:(?:[^\s/@?#\\]+)@)?(\[[a-f\d:.]+\]|[a-z\d.-]+)(?::(\d{1,5}))?\/?$/iu.exec(raw);
  if(!m || (m[3] && (+m[3]<1 || +m[3]>65535)))throw fail('PROXY_CONFIG_UNSUPPORTED');
  let p;
  try {
    p=new URL(raw);
    const user=decodeURIComponent(p.username), pass=decodeURIComponent(p.password);
    if(user.includes(':') || /[\p{Cc}]/u.test(user+pass) || user.length+pass.length>2048)throw Error();
  } catch { throw fail('PROXY_CONFIG_UNSUPPORTED'); }
  // Reject alternate numeric IPv4 spellings, rather than normalizing one into
  // a trusted credential-bearing loopback route.
  if(!m[2].startsWith('[') && m[2].toLowerCase()!==p.hostname.toLowerCase())throw fail('PROXY_CONFIG_UNSUPPORTED');
  const local=['localhost','127.0.0.1','[::1]'].includes(m[2].toLowerCase());
  if(!local && (p.username||p.password) && p.protocol!=='https:')throw fail('PROXY_AUTH_REQUIRES_TLS');
  return raw;
}

// This management-facing function reveals only canonical, unauthenticated local
// endpoints. Explicit remote and authenticated routes are never repair candidates.
export function effectiveChannelProxy(input,env=process.env) {
  const raw=rawProxy(target(input),env);if(raw===null)return null;
  const m=/^(https?|socks5h?):\/\/(localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?\/?$/iu.exec(raw.trim());
  if(!m)throw fail('PROXY_CONFIG_UNSUPPORTED');
  const scheme=m[1].toLowerCase()+':',port=m[3]?Number(m[3]):ports[scheme];
  if(port<1||port>65535)throw fail('PROXY_CONFIG_UNSUPPORTED');
  return scheme+'//'+m[2].toLowerCase()+':'+port;
}

// A typo in the port still identifies an explicitly local managed route. Report
// only an opaque marker to the retry arbiter, never the malformed input itself.
export function beforeRepairRoute(input,env=process.env) {
  const u=target(input),raw=rawProxy(u,env);
  if(raw===null)return null;
  try{return effectiveChannelProxy(u,env);}
  catch(err){
    if (/^(https?|socks5h?):\/\/(?:localhost|127\.0\.0\.1|\[::1\]):[a-z0-9_-]{1,32}\/?$/iu.test(raw))
      return '<invalid-proxy>';
    throw err;
  }
}

const redirects=new Set([301,302,303,307,308]);
const decoders=new Map([['gzip',createGunzip],['deflate',createInflate],['br',createBrotliDecompress]]);
function incomingBody(res) {
  const coding=String(res.headers['content-encoding']||'identity').toLowerCase().trim();
  let src=res;
  if(coding && coding!=='identity'){
    const make=decoders.get(coding);
    if(!make)throw fail('CHANNEL_CONTENT_ENCODING_UNSUPPORTED');
    src=make();pipeline(res,src,()=>{}); // cancel the socket when a bounded JSON reader cancels the decoder
  }
  return Readable.toWeb(src,{strategy:{highWaterMark:65536,size:b=>b.byteLength}});
}

export function createChannelApiFetch({env=process.env,ca,timeoutMs=240000}={}) {
  return async function channelFetch(input,{method='GET',headers={},body,signal:outer,redirect='error'}={}) {
    const url=target(input),proxy=requestProxy(url,env);
    if(redirect!=='error'||!['GET','POST'].includes(method)||method==='GET'&&body!=null||
       body!=null&&typeof body!=='string'&&!Buffer.isBuffer(body))throw fail('CHANNEL_REQUEST_UNSUPPORTED');
    let transformed;try{transformed=new Headers(headers);}catch{throw fail('CHANNEL_HEADER_INVALID');}
    for(const k of ['host','connection','proxy-authorization','proxy-connection','transfer-encoding','content-length','upgrade','expect'])
      if(transformed.has(k))throw fail('CHANNEL_HEADER_UNSUPPORTED');
    transformed.set('accept-encoding','identity');
    const bytes=body==null?null:Buffer.from(body);
    if(bytes)transformed.set('content-length',String(bytes.length));
    const timeout=AbortSignal.timeout(Number.isFinite(timeoutMs)?Math.max(1,Math.min(900000,Math.trunc(timeoutMs))):240000);
    const signal=outer?AbortSignal.any([outer,timeout]):timeout;
    signal.throwIfAborted();
    let route;
    try { route=await openVerifiedRoute(proxy,url,{signal,ca,explicitRequest:true}); }
    catch(err){if(outer?.aborted)throw outer.reason;throw fail(timeout.aborted?'CHANNEL_TIMEOUT':err.probeCode||'CHANNEL_TLS_FAILED');}
    // Never ask https.request to resolve/connect again. Each GET/POST uses the one verified tunnel exactly once.
    const agent=new Agent({keepAlive:false,proxyEnv:{}});
    let handed=false;
    agent.createConnection=()=>{if(handed)throw fail('CHANNEL_CONNECTION_REUSED');handed=true;return route.socket;};
    const close=()=>{agent.destroy();route.close();};
    try {
      signal.throwIfAborted();
      return await new Promise((resolve,reject)=>{
        const req=request(url,{method,headers:Object.fromEntries(transformed),agent,signal},res=>{
          try{
            if(redirects.has(res.statusCode))throw fail('CHANNEL_REDIRECT_DENIED');
            const heads=new Headers();
            for(let i=0;i<res.rawHeaders.length;i+=2)heads.append(res.rawHeaders[i],res.rawHeaders[i+1]);
            let stream=null;
            if([204,205,304].includes(res.statusCode))res.resume();
            else stream=incomingBody(res);
            // Response represents decoded bytes. Never advertise the compressed content length for a decoded stream.
            if(heads.has('content-encoding')&&heads.get('content-encoding').toLowerCase()!=='identity'){
              heads.delete('content-encoding');heads.delete('content-length');
            }
            res.once('close',close);
            resolve(new Response(stream,{status:res.statusCode,headers:heads}));
          }catch(err){res.destroy();reject(fail(err.code||'CHANNEL_RESPONSE_INVALID'));}
        });
        req.once('error',()=>reject(outer?.aborted?outer.reason:fail(timeout.aborted?'CHANNEL_TIMEOUT':'CHANNEL_REQUEST_FAILED')));
        req.end(bytes);
      });
    } catch(err){ close();if(outer?.aborted)throw outer.reason;throw fail(/^(?:CHANNEL|PROXY)_[A-Z_]+$/u.test(err?.code)?err.code:'CHANNEL_REQUEST_FAILED'); }
  };
}

export const channelApiFetch=createChannelApiFetch();
