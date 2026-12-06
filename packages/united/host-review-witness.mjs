// Host-only bridge. There is deliberately no CLI verb to mint a review from JSON.
import {openSync,closeSync,unlinkSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {LedgerV2} from './task-engine/bin/ledger-v2.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex'),sha=x=>typeof x==='string'&&/^[a-f0-9]{64}$/u.test(x);
const id=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(x);
const fail=()=>{throw Object.assign(Error('本次宿主审核见证缺失、待对账或版本已变；没有补签或再次调用成员。'),{code:'HOST_REVIEW_RECONCILE',retryable:false});};
const check=x=>{if(!x)fail();};
const intent='host_review_started',result='host_review_result';
const last=(fs,op,k,v)=>fs.findLast(f=>f.op===op&&f.payload[k]===v);
function basis(fs){
 const rev=fs.findLast(f=>f.op==='new'||f.op==='revise'),bd=last(fs,'dispatch','part','builder'),b=last(fs,'recv','from','builder'),d=last(fs,'dispatch','part','guardian');
 if(!rev||!bd||!b||!d||!(rev.seq<bd.seq&&bd.seq<b.seq&&b.seq<d.seq)||bd.payload.execution_mode!=='manual'||d.payload.execution_mode!=='manual'||
  b.payload.kind!=='finding'||b.payload.provenance?.mode!=='manual'||b.payload.parent_id!==bd.payload.message_id||!sha(b.payload.envelope_sha256)||
  ![rev,bd,b,d].every(f=>sha(f.hash))||!Array.isArray(d.payload.artifact_evidence)||!d.payload.artifact_evidence.length||
  !d.payload.artifact_evidence.every(e=>e.from_message===b.payload.message_id))return null;
 return {rev,b,bd,d,key:{revision:rev.hash,builderFrame:b.hash,dispatchFrame:d.hash}};
}
function records(fs,k){
 const matching=fs.filter(f=>(f.op===intent||f.op===result)&&equal(f.payload.key,k.key));
 const [i,r]=matching;
 check(matching.length<=2&&(!i||i.op===intent&&i.seq>k.d.seq)&&(!r||r.op===result&&r.seq>i.seq&&r.payload.intent===i.hash));
 return {i,r};
}
function lock(root,fn){
 const file=join(root,'.united.lock');let fd;
 try{fd=openSync(file,'wx');}catch(e){if(e.code==='EEXIST')fail();throw e;}
 try{return fn(new LedgerV2(join(root,'ledger-v2.ndjson')));}finally{try{closeSync(fd);}finally{unlinkSync(file);}}
}
const route=r=>r&&id(r.workerId)&&id(r.connectionStamp)&&id(r.provider)&&['codex','claude'].includes(r.adapter);
const only=(x,keys)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).every(k=>keys.includes(k));
const routeKeys=['workerId','connectionStamp','provider','adapter'];
const source=(s,t)=>only(s,[...routeKeys,'schema','ticketId','runId','sessionId'])&&route(s)&&s.schema==='host-native-source/v1'&&s.ticketId===t&&id(s.runId)&&id(s.sessionId);
const sameRoute=(a,b)=>route(a)&&route(b)&&['workerId','connectionStamp','provider','adapter'].every(k=>a[k]===b[k]);
function reviewed(t,i,r){
 const a=i?.payload.author,b=r?.nativeSource;
 return only(r,['provider','adapter','workerId','workerName','runId','sessionId','binding','nativeSource','roleContextRev','decisionVersion','sharedRules','reviewSopSHA256','reviewInputBinding','decision','summary','issues'])&&
  (!r.sharedRules||only(r.sharedRules,['schema','source','section','instanceId','version','digest']))&&source(a,t)&&source(b,t)&&sameRoute(i.payload.reviewer,b)&&sameRoute({...r,connectionStamp:b.connectionStamp},b)&&
  b.runId===r.runId&&b.sessionId===r.sessionId&&r.runId!==a.runId&&r.sessionId!==a.sessionId&&
  a.workerId!==b.workerId&&a.adapter!==b.adapter&&a.connectionStamp!==b.connectionStamp&&
  r.binding===i.payload.binding&&sha(r.binding)&&r.reviewSopSHA256===i.payload.sop&&
  r.reviewInputBinding===hash(JSON.stringify({schema:'review-input-v1',delivery:r.binding,reviewSopSHA256:i.payload.sop}))&&
  typeof r.summary==='string'&&r.summary.trim()&&r.summary.length<=4000&&Array.isArray(r.issues)&&r.issues.length<=20&&
  r.issues.every(x=>typeof x==='string'&&x.length<=600)&&
  (r.decision==='approved'?r.issues.length===0:r.decision==='changes_requested'&&r.issues.length>0);
}
export async function withHostedReview(root,input,current,invoke){
 const t=input.id,e=input.evidence,author=e?.nativeSource;check(source(author,t)&&e.workerId===author.workerId&&e.runId===author.runId&&e.sessionId===author.sessionId);
 const {digest,...body}=e;check(hash(JSON.stringify(body))===digest);
 const proofHash=hash(JSON.stringify(e,null,2)+'\n'),sop=input.reviewSopSHA256;check(sha(sop));
 function tx(fn){return lock(root,db=>{
  check(current());const fs=db.framesOf(t),k=basis(fs);check(k&&k.d.payload.review_sop?.sha256===sop);
  const paths=['codex-delivery.json','codex-delivery-'+hash(k.bd.payload.message_id)+'.json'].map(n=>join(root,'runs',t,'artifacts',n));
  check(k.b.payload.evidence?.some(p=>paths.includes(p.uri)&&p.sha256===proofHash));
  const {i,r}=records(fs,k);if(i)check(equal(i.payload.author,author)&&i.payload.binding===digest&&i.payload.sop===sop);
  if(r)check(reviewed(t,i,r.payload.review));
  const ack=last(fs,'recv','from','guardian');check(!ack||ack.seq<k.d.seq||r&&ack.payload.host_review_witness===r.hash);
  return fn({k,i,r,commit:(op,payload)=>db.commit({runId:t,opId:op+'/'+t+'/'+k.d.hash,op,payload:{key:k.key,...payload},at:new Date().toISOString()}).frame});
 });}
 const original=tx(({k,i,r})=>{if(r)return {review:r.payload.review};check(!i);return {dispatch:k.d.hash};});
 if(original.review)return original.review;
 let started;
 const live=await invoke({...input,beforeCreativeNativeReview:reviewer=>tx(({k,i,commit})=>{
  check(!i&&!started&&original.dispatch===k.d.hash&&only(reviewer,routeKeys)&&route(reviewer)&&author.workerId!==reviewer.workerId&&author.adapter!==reviewer.adapter&&author.connectionStamp!==reviewer.connectionStamp);
  started=commit(intent,{author,reviewer,binding:digest,sop}).hash;
 })});
 return tx(({i,r,commit})=>{
  check(started&&i?.hash===started&&!r&&reviewed(t,i,live)&&Buffer.byteLength(JSON.stringify(live))<=49152);
  return commit(result,{intent:started,review:live}).payload.review;
 });
}

// Called under the CLI submit lock, before the recv frame exists. Only an identical
// original return may acquire this marker. A raw envelope can't supply the marker.
export function matchingHostWitness(fs,env){
 if(env.from!=='guardian'||!fs.some(f=>f.op===intent))return null;
 const k=basis(fs);if(!k||env.parent_id!==k.d.payload.message_id)return null;
 const {i,r}=records(fs,k);if(!i)return null;check(r);const q=r.payload.review;
 const evidence=k.d.payload.artifact_evidence.map(({uri,sha256})=>({uri,sha256}));
 check(reviewed(env.run_id,i,q)&&env.id==='m-main-'+hash(env.parent_id+'guardian').slice(0,20)&&
  env.kind===(q.decision==='approved'?'ack':'decline')&&env.statement===q.summary&&!env.claim&&equal(env.evidence,evidence)&&
  equal(env.origin,{kind:q.provider,runId:q.runId,sessionId:q.sessionId,digest:q.binding,issues:q.issues,reviewSopSHA256:q.reviewSopSHA256}));
 return r.hash;
}
export function requireWitnessedReview(fs,flow){
 const k=basis(fs);check(k);const {i,r}=records(fs,k);
 check(r&&reviewed(r.run_id,i,r.payload.review)&&equal(r.payload.review,flow.review)&&
  i.payload.binding===flow.evidence.digest&&equal(i.payload.author,flow.evidence.nativeSource));
}
export function manualApprovalBound(frames,reviewId,binding,before=Infinity,cached=null){
 const start=frames.findLastIndex(f=>f.op==='new'||f.op==='revise'),fs=frames.slice(start);
 const manual=fs.some(f=>f.op==='dispatch'&&['builder','guardian'].includes(f.payload.part)&&[undefined,'manual'].includes(f.payload.execution_mode)||
   f.op==='recv'&&f.payload.provenance?.mode==='manual');
 if(!manual)return true;
 try{
  const k=basis(fs);if(!k)return false;const {i,r}=records(fs,k),g=last(fs,'recv','from','guardian'),q=r?.payload.review;
  return !!(r&&g&&r.seq<g.seq&&g.seq<before&&g.payload.kind==='ack'&&g.payload.parent_id===k.d.payload.message_id&&
   g.payload.provenance?.mode==='manual'&&sha(g.payload.envelope_sha256)&&g.payload.host_review_witness===r.hash&&
   q?.decision==='approved'&&(!cached?.decision||equal(cached,q))&&q.runId===reviewId&&q.binding===binding&&reviewed(g.run_id,i,q));
 }catch{return false;}
}
