// Host-side route eligibility only. A distinct registered route is neither an independent
// listening conclusion nor permission to change price, adapter or recipient.
import {createHash} from 'node:crypto';
import {PROVIDER_REGISTRY,workerAdapter} from '../system/worker-profiles.mjs';
const named=x=>typeof x==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/u.test(x);
const fields=['workerId','connectionStamp','provider','adapter'];
const same=(a,b)=>!!a&&!!b&&fields.every(k=>a[k]===b[k]);
const hold=()=>{throw Object.assign(Error('此版缺少可核实的独立审核成员或原生运行依据，保留原交付，不切换备用。'),
 {code:'CREATIVE_REVIEW_IDENTITY_UNVERIFIED',retryable:false});};
function fromRow(row){
 if(!row||row.enabled===false||!named(row.id)||!named(row.stamp)||!Object.hasOwn(PROVIDER_REGISTRY,row.provider))return null;
 return {workerId:row.id,connectionStamp:row.stamp,provider:row.provider,adapter:workerAdapter(row)};
}
function registered(co,route){
 let rows;try{rows=co.directory?.config?.()?.workers;}catch{return false;} // No current binding can be asserted.
 if(!route||!Array.isArray(rows))return false;
 const matches=rows.filter(row=>row?.id===route.workerId);
 return matches.length===1&&same(fromRow(matches[0]),route);
}
function selectedRoute(co,s){
 const r=fromRow(s?.worker);
 return r&&s.workerId===r.workerId&&s.provider===r.provider&&s.adapter===r.adapter&&registered(co,r)?r:null;
}
// Called inside withWorker; an advertised member may differ from the runtime binding
// (e.g. a loopback coordinator). Never upgrade that discrepancy into a named receipt.
export function boundCreativeRoute(co,s){
 const r=selectedRoute(co,s);
 return r&&same(r,fromRow(co.routeFor?.(r.adapter)))?r:null;
}
export function nativeSource(ticketId,route,runId,sessionId){
 return route&&named(ticketId)&&named(runId)&&named(sessionId)?
  {schema:'host-native-source/v1',ticketId,...route,runId,sessionId}:null;
}
export function creativeReviewRoute(co,t,s,primary){
 const e=t.evidence,p=e?.nativeSource,r=selectedRoute(co,s);
 if(!e||!p||!r||s.workerId!==primary||e.channels||p.schema!=='host-native-source/v1'||
   p.ticketId!==t.id||!named(p.runId)||!named(p.sessionId)||p.runId!==e.runId||p.sessionId!==e.sessionId||
   p.workerId!==e.workerId||p.provider!==e.provider||p.adapter!==e.adapter||!registered(co,p)||
   p.workerId===r.workerId||p.adapter===r.adapter||p.connectionStamp===r.connectionStamp)hold();
 const {digest,...body}=e;
 if(createHash('sha256').update(JSON.stringify(body)).digest('hex')!==digest)hold();
 return r;
}
export function checkCreativeBinding(expected,bound){if(!same(expected,bound))hold();}
export function checkCreativeRun(writer,review){
 if(!named(review?.runId)||!named(review?.sessionId)||writer.runId===review.runId||writer.sessionId===review.sessionId)hold();
}
