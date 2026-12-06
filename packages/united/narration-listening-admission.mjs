// In-process admission, not a manifest loader, RPC, or source of project grants.
// Only the trusted host may choose lookupGrant; no grant source is installed here.
import { createHash } from 'node:crypto';
import { isAbsolute, normalize } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';

const brand=new WeakMap();
const kind='independent-narration-listening/v1',purpose='early_narration_sample';
const scopeKeys=['projectRoot','sessionId','ticketId'];
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/u.test(x);
const id=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u.test(x);
const exact=(x,keys)=>x&&Object.getPrototypeOf(x)===Object.prototype&&Reflect.ownKeys(x).length===keys.length&&
 keys.every(k=>Object.hasOwn(Object.getOwnPropertyDescriptor(x,k)??{},'value'));
const digest=b=>createHash('sha256').update(b).digest('hex');
const need=(ok,code)=>{if(!ok)throw Object.assign(Error(code),{code});};
const validScope=s=>exact(s,scopeKeys)&&typeof s.projectRoot==='string'&&isAbsolute(s.projectRoot)&&
 normalize(s.projectRoot)===s.projectRoot&&id(s.sessionId)&&typeof s.ticketId==='string'&&
 /^r-ui-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(s.ticketId);
const identity=['workerId','connectionStamp','buildSHA256'];
const candidateOK=x=>id(x.workerId)&&id(x.connectionStamp)&&hex(x.buildSHA256);
const types=['interruption','background','clean'];
function verifyReport(report,adapter,grant){
 need(exact(report,['schema','locale','candidate','evaluatorId','blindPackSHA256','firstResponsesSHA256','rows'])&&
  report.schema==='narration-blind-first-response/v1'&&report.locale==='zh-CN'&&
  exact(report.candidate,identity)&&identity.every(k=>report.candidate[k]===adapter[k])&&
  report.evaluatorId===grant.evaluatorId&&id(report.evaluatorId)&&report.evaluatorId!==adapter.workerId&&
  hex(report.blindPackSHA256)&&hex(report.firstResponsesSHA256)&&
  Array.isArray(report.rows)&&report.rows.length===6,'LISTENER_BLIND_REPORT_INVALID');
 const counts={interruption:0,background:0,clean:0},clips=new Set(),responses=new Set();
 for(const row of report.rows){
  need(exact(row,['clipSHA256','inputSHA256','responseSHA256','attempt','expected','reported','localized'])&&
   hex(row.clipSHA256)&&row.clipSHA256===row.inputSHA256&&hex(row.responseSHA256)&&row.attempt===1&&
   !clips.has(row.clipSHA256)&&!responses.has(row.responseSHA256)&&types.includes(row.expected),
   'LISTENER_BLIND_REPORT_INVALID');
  clips.add(row.clipSHA256);responses.add(row.responseSHA256);counts[row.expected]++;
  need(row.expected===row.reported&&row.localized===(row.expected==='clean'?null:true),'LISTENER_BLIND_FAILED');
 }
 need(types.every(k=>counts[k]===2),'LISTENER_BLIND_CONTROLS_REQUIRED');
}

/** The host grant pins the independently adjudicated report, adapter, exact scope and expiry.
 * The returned resolver rechecks the live grant. A cloned or serialized listener is never admitted.
 */
export function admitNarrationListener({lookupGrant,adapter,reportBytes,now=Date.now}){
 need(typeof lookupGrant==='function'&&typeof now==='function','LISTENER_GRANT_SOURCE_REQUIRED');
 need(exact(adapter,[...identity,'scope','transport','listen'])&&candidateOK(adapter)&&validScope(adapter.scope)&&
  adapter.transport==='local_pcm'&&typeof adapter.listen==='function','LISTENER_ADAPTER_INVALID');
 const route=Object.freeze({...adapter,scope:Object.freeze({...adapter.scope})});
 need(Buffer.isBuffer(reportBytes)&&reportBytes.length>0&&reportBytes.length<=64*1024,'LISTENER_BLIND_REPORT_INVALID');
 const pin=digest(reportBytes);
 function grantAt(){
  const grant=lookupGrant(route.workerId),t=now();
  need(exact(grant,[...identity,'scope','purpose','reportSHA256','evaluatorId','expiresAt'])&&candidateOK(grant)&&
   identity.every(k=>route[k]===grant[k])&&same(route.scope,grant.scope)&&grant.purpose===purpose&&
   grant.reportSHA256===pin&&id(grant.evaluatorId)&&Number.isSafeInteger(grant.expiresAt)&&
   Number.isSafeInteger(t)&&t>=0&&grant.expiresAt>t,'LISTENER_GRANT_MISSING_OR_STALE');
  return grant;
 }
 const grant=grantAt();
 let report;
 try{report=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(reportBytes));}
 catch{throw Object.assign(Error('LISTENER_BLIND_REPORT_INVALID'),{code:'LISTENER_BLIND_REPORT_INVALID'});}
 verifyReport(report,route,grant);
 const fingerprint=x=>digest(JSON.stringify([...identity.map(k=>x[k]),...scopeKeys.map(k=>x.scope[k]),
  x.purpose,x.reportSHA256,x.evaluatorId,x.expiresAt]));
 const stamp=fingerprint(grant);
 const enrolled=Object.freeze({workerId:route.workerId,connectionStamp:route.connectionStamp,scope:route.scope,
  capability:kind,qualification:'qualified_pcm_listener',transport:'local_pcm',listen:route.listen});
 const liveStamp=()=>{
  try{return fingerprint(grantAt())===stamp?stamp:null;}
  catch(e){if(e?.code==='LISTENER_GRANT_MISSING_OR_STALE')return null;throw e;}
 };
 brand.set(enrolled,liveStamp);
 return id=>id===route.workerId&&liveStamp()?enrolled:null;
}

export const narrationListenerAdmissionStamp=listener=>brand.get(listener)?.()??null;
