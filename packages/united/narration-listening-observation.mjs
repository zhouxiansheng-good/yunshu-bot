// Host-only proof of the input and origin of one bounded early listening observation.
// Not a remote action, authorization, scheduler hook or final approval.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { visibleNarrationManuscript } from './narration-manuscript-journal.mjs';
import { readShortNarrationSample, shortNarrationSampleRecord } from './narration-sample-journal.mjs';
import { LedgerV2 } from './task-engine/bin/ledger-v2.mjs';
import { isRootChat } from './human-choice.mjs';
import { narrationListenerAdmissionStamp } from './narration-listening-admission.mjs';

const capability='independent-narration-listening/v1';
const checks=['wordContinuity','unexpectedSound'];
const routeKeys=['workerId','connectionStamp'];
const id=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u.test(x);
const exact=(x,keys)=>x&&Object.getPrototypeOf(x)===Object.prototype&&Reflect.ownKeys(x).length===keys.length&&
 keys.every(k=>Object.hasOwn(Object.getOwnPropertyDescriptor(x,k)??{},'value'));
const route=x=>exact(x,routeKeys)&&routeKeys.every(k=>id(x[k]));
const need=(ok,code)=>{if(!ok)throw Object.assign(Error(code),{code});};
const sha=x=>createHash('sha256').update(x).digest('hex');

export const observeNarrationListening=request=>collect(request,null);
async function collect({current,resolveListener,reviewerId,signal},journal){
 need(typeof current==='function'&&typeof resolveListener==='function'&&id(reviewerId),'LISTENING_HOST_REQUIRED');
 const enrolled=resolveListener(reviewerId),admission=narrationListenerAdmissionStamp(enrolled);
 const scopeKeys=['projectRoot','sessionId','ticketId'];
 const fields=[...routeKeys,'capability','qualification','transport','scope','listen'];
 need(admission&&exact(enrolled,fields)&&enrolled.workerId===reviewerId&&id(enrolled.connectionStamp)&&
  enrolled.capability===capability&&enrolled.qualification==='qualified_pcm_listener'&&enrolled.transport==='local_pcm'&&
  typeof enrolled.listen==='function'&&exact(enrolled.scope,scopeKeys),'LISTENING_NOT_ENROLLED');
 const listener={...enrolled,scope:{...enrolled.scope}};
 function state(){
  signal?.throwIfAborted();
  const live=resolveListener(reviewerId);
  need(narrationListenerAdmissionStamp(live)===admission&&same(live,listener),'LISTENING_ENROLLMENT_CHANGED');
  const a=current();
  need(a&&Array.isArray(a.frames)&&route(a.producer)&&a.basis&&
   scopeKeys.every(k=>listener.scope[k]===a.basis[k]),
   'LISTENING_SCOPE_CHANGED');
  need(routeKeys.every(k=>a.producer[k]!==listener[k]),'LISTENING_NOT_INDEPENDENT');
  const binding=visibleNarrationManuscript(a.frames,a.basis);
  if(journal)need(hex(a.rulesSHA256),'LISTENING_RULES_UNPROVEN');
  return {frames:a.frames,binding,producer:{...a.producer},rulesSHA256:a.rulesSHA256};
 }
 const start=state();
 if(!start.binding)return null;
 const expected=shortNarrationSampleRecord(start.frames,start.binding);
 if(!expected)return null;
 const ask={visitId:randomUUID(),ticketId:start.binding.ticketId,revision:start.binding.revision,generation:start.binding.generation};
 const anchor=()=>{
  const now=state();
  need(same(start.binding,now.binding)&&same(start.producer,now.producer)&&start.rulesSHA256===now.rulesSHA256,'LISTENING_BINDING_CHANGED');
  return now;
 };
 const gate=journal?.(start,expected,listener,ask,anchor,admission);
 if(gate&&!gate.finish)return gate;
 if(gate)inFlight.add(gate.intent);
 try {
  let read=false,ended=false,wave;
  const takeWave=()=>{
   need(!ended&&!read,'LISTENING_READ_ONCE');
   const now=anchor();
   const output=readShortNarrationSample(now.frames,now.binding,r=>{need(same(r,expected),'LISTENING_SAMPLE_CHANGED');});
   need(output,'LISTENING_SAMPLE_NOT_COMMITTED');
   wave=output.wav;read=true;
   return Object.freeze({visitId:ask.visitId,assetSHA256:expected.assetSHA256,wav:wave});
  };
  let answer,stop;
  try{
   const work=Promise.resolve().then(()=>{
    const now=anchor();
    need(same(shortNarrationSampleRecord(now.frames,now.binding),expected),'LISTENING_SAMPLE_CHANGED');
    return listener.listen(Object.freeze(ask),takeWave,signal);
   });
   if(signal){
    const aborted=new Promise((_,reject)=>{
     stop=()=>reject(signal.reason);signal.addEventListener('abort',stop,{once:true});
     if(signal.aborted)stop();
    });
    answer=await Promise.race([work,aborted]);
   }else answer=await work;
  }finally{ended=true;if(stop)signal.removeEventListener('abort',stop);}
  need(read,'LISTENING_NO_PCM_READ');
  const now=anchor(),record=expected;
  const actual=readShortNarrationSample(now.frames,now.binding,r=>{need(same(r,record),'LISTENING_SAMPLE_CHANGED');});
  need(actual&&sha(wave)===record.assetSHA256,'LISTENING_SAMPLE_CHANGED');
  need(exact(answer,['visitId','assetSHA256','checks','findings'])&&answer.visitId===ask.visitId&&
   answer.assetSHA256===record.assetSHA256&&exact(answer.checks,checks)&&
   checks.every(k=>['pass','fail'].includes(answer.checks[k]))&&Array.isArray(answer.findings)&&answer.findings.length<=8,
   'LISTENING_OBSERVATION_INVALID');
  requireFindings(answer.checks,answer.findings,record);
  const result={kind:'local_listening_observation',dispatchAuthorized:false,finalApproval:false,
   ticketId:ask.ticketId,revision:ask.revision,generation:ask.generation,assetSHA256:record.assetSHA256,
   workerId:listener.workerId,checks:{...answer.checks},findings:answer.findings.map(f=>({...f}))};
  return gate?gate.finish(result):result;
 }finally{if(gate)inFlight.delete(gate.intent);}
}

function requireFindings(values,findings,record){
 need(exact(values,checks)&&checks.every(k=>['pass','fail'].includes(values[k]))&&Array.isArray(findings)&&findings.length<=8,
  'LISTENING_OBSERVATION_INVALID');
 const failed=checks.filter(k=>values[k]==='fail'), seen=new Set();
 for(const f of findings){
  need(exact(f,['check','startMs','detail'])&&failed.includes(f.check)&&Number.isSafeInteger(f.startMs)&&f.startMs>=0&&
   f.startMs*record.sampleRate<record.samples*1000&&typeof f.detail==='string'&&f.detail.trim()&&f.detail.length<=300,
   'LISTENING_OBSERVATION_INVALID');
  seen.add(f.check);
 }
 need(failed.every(k=>seen.has(k)),'LISTENING_OBSERVATION_INVALID');
}

const hex=x=>typeof x==='string'&&/^[0-9a-f]{64}$/u.test(x);
const visit=x=>typeof x==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(x);
const intentOp='narration_listening_started',resultOp='narration_listening_observed';
const inFlight=new Set();
const status=(state,observation)=>({status:state,dispatchAuthorized:false,finalApproval:false,...(observation?{observation}:{})});
// Open the already enrolled session ledger only. The two short transactions
// never hold the ledger lock across a listener call or create a missing ledger.
function ledgerAt(root,basis,readOnly){
 need(typeof root==='string'&&isAbsolute(root)&&basename(dirname(root))==='sessions'&&
  basename(root)===sha(basis.projectRoot+'\0'+basis.sessionId)&&realpathSync.native(root)===root&&lstatSync(root).isDirectory(),
  'LISTENING_LEDGER_SCOPE');
 const db=join(root,'ledger-v2.ndjson'),s=lstatSync(db,{bigint:true});
 need(s.isFile()&&!s.isSymbolicLink()&&s.nlink===1n&&s.size>0n&&realpathSync.native(db)===db,'LISTENING_LEDGER_SCOPE');
 return new LedgerV2(db,{readOnly});
}
function transaction(root,basis,run){
 ledgerAt(root,basis,true);
 const lock=join(root,'.united.lock');
 let fd;
 try{fd=openSync(lock,'wx',0o600);}
 catch(e){if(e?.code==='EEXIST')return status('observation_ledger_busy');throw e;}
 try{return run(ledgerAt(root,basis,false));}
 finally{
  try{
   const own=fstatSync(fd,{bigint:true}),seen=lstatSync(lock,{bigint:true});
   need(own.dev===seen.dev&&own.ino===seen.ino,'LISTENING_LEDGER_LOCK_CHANGED');
  }finally{closeSync(fd);}
  unlinkSync(lock);
 }
}
function verifiedResult(x,record,listener){
 need(exact(x,['kind','dispatchAuthorized','finalApproval','ticketId','revision','generation','assetSHA256','workerId','checks','findings'])&&
  x.kind==='local_listening_observation'&&x.dispatchAuthorized===false&&x.finalApproval===false&&x.ticketId===record.ticketId&&
  x.revision===record.revision&&x.generation===record.generation&&x.assetSHA256===record.assetSHA256&&x.workerId===listener.workerId,
  'LISTENING_JOURNAL_MISMATCH');
 requireFindings(x.checks,x.findings,record);
 return x;
}
function observationEntry(frames,b,record){
 const run=b.ticketId,suffix=[run,b.revision,b.generation].join('/'),intentId=intentOp+'/'+suffix,resultId=resultOp+'/'+suffix;
 const intents=frames.filter(f=>f.op_id===intentId),[i]=intents;
 const results=frames.filter(f=>f.op_id===resultId||(i&&f.op===resultOp&&f.payload?.intent===i.hash)),[r]=results;
 const s=frames.find(f=>f.run_id===run&&f.op==='narration_short_sample_produced'&&f.payload?.record?.intentId===record.intentId);
 const fields=['revision','generation','sourceSHA256','decisionVersion','assetSHA256','assetIntentId','rulesSHA256'];
 need(s&&intents.length<=1&&results.length<=1&&(!i||i.run_id===run&&i.op===intentOp&&i.seq>s.seq&&
  exact(i.payload,['key','producer','reviewer','visitId'])&&visit(i.payload.visitId)&&route(i.payload.producer)&&route(i.payload.reviewer)&&
  routeKeys.every(k=>i.payload.producer[k]!==i.payload.reviewer[k])&&
  (exact(i.payload.key,fields)||exact(i.payload.key,[...fields,'admissionSHA256'])&&hex(i.payload.key.admissionSHA256))&&
  i.payload.key.revision===b.revision&&i.payload.key.generation===b.generation&&
  ['assetSHA256','sourceSHA256','decisionVersion','rulesSHA256'].every(k=>hex(i.payload.key[k]))&&visit(i.payload.key.assetIntentId))&&
  (!r||i&&r.op_id===resultId&&r.op===resultOp&&r.run_id===run&&r.seq>i.seq&&
   exact(r.payload,['intent','observation'])&&r.payload.intent===i.hash),'LISTENING_JOURNAL_MISMATCH');
 return {intent:i,result:r};
}

/** Non-authorizing status for the existing owner chat and task board. Never opens PCM or contacts a reviewer. */
export function narrationEarlyStatus(ctx,t,view,agent){
 const session=agent?.session,plan=view?.plan;
 if(!isRootChat(session)||ctx.get('agents')?.get?.(session.id)!==agent||agent.id!==session.id||
  view.phase!=='blocked'||view.stage!=='execute'||view.earlyNarrationReview!=='pending'||view.evidence||
  (t.projectRoot??session.header.cwd)!==session.header.cwd||!hex(plan?.decisionVersion))return null;
 const revision=t.frames.findLast(f=>f.run_id===t.id&&(f.op==='new'||f.op==='revise'))?.hash;
 if(!hex(revision))return 'listening_unverified';
 let b,record,entry;
 try{
  b=visibleNarrationManuscript(t.frames,{projectRoot:session.header.cwd,sessionId:session.id,ticketId:t.id,revision,decisionVersion:plan.decisionVersion});
  if(!b)return 'no_short_sample';
  record=shortNarrationSampleRecord(t.frames,b);
  if(!record)return 'no_short_sample';
  entry=observationEntry(t.frames,b,record);
 }catch(e){
  if(['NARRATION_MANUSCRIPT_RECONCILE','NARRATION_SAMPLE_RECONCILE','LISTENING_JOURNAL_MISMATCH'].includes(e?.code))return 'listening_unverified';
  throw e;
 }
 const {intent:i,result:r}=entry;
 if(!i)return 'awaiting_trusted_listener';
 const k=i.payload.key;
 if(!hex(k.admissionSHA256)||k.assetSHA256!==record.assetSHA256||k.assetIntentId!==record.intentId||
  k.sourceSHA256!==b.scriptSHA256||k.decisionVersion!==b.decisionVersion)return 'listening_unverified';
 // The installed task worker knows which project inputs were actually adopted.
 // A frozen plan or fabricated client field is not evidence its rules are still current.
 const rules=plan.sharedRules==null?sha('no-shared-rules/v1'):plan.sharedRules.digest;
 if(plan.roleContextRev!==1||!hex(rules)||rules!==k.rulesSHA256)return 'listening_unverified';
 // Resolve admission metadata only. Do not invoke the adapter or reuse an old
 // digest as evidence the same host grant is still valid.
 const scope=Object.freeze({projectRoot:b.projectRoot,sessionId:b.sessionId,ticketId:b.ticketId});
 const reviewer=i.payload.reviewer;
 const admitted=ctx.get('yunshuNarrationListenerAdmission')?.resolveListener?.(reviewer.workerId,scope);
 if(narrationListenerAdmissionStamp(admitted)!==k.admissionSHA256||
    !routeKeys.every(key=>admitted[key]===reviewer[key])||!same(admitted.scope,scope))
  return 'listening_unverified';
 try{
  if(ctx.get('yunshuControl')?.taskWorkers?.assertCurrentContext?.(agent,b.projectRoot,plan)!==true)return 'listening_unverified';
 }catch(e){if(e?.code==='ROLE_CONTEXT_STALE')return 'listening_unverified';throw e;}
 if(!r)return inFlight.has(i.hash)?'listening_in_progress':'listening_outcome_unknown';
 try{
  const value=verifiedResult(r.payload.observation,record,i.payload.reviewer);
  return checks.every(k=>value.checks[k]==='pass')?'listening_positive':'listening_negative';
 }catch(e){if(e?.code==='LISTENING_OBSERVATION_INVALID'||e?.code==='LISTENING_JOURNAL_MISMATCH')return 'listening_unverified';throw e;}
}

/** Host-only. Neither this replay nor a positive persisted observation authorizes any production. */
export function journalNarrationListening({root,current,...request},{readOnly=false}={}){
 need(typeof current==='function'&&(readOnly===true||readOnly===false),'LISTENING_HOST_REQUIRED');
 const own=()=>{
  const t=current();
  need(t?.basis,'LISTENING_HOST_REQUIRED');
  const db=ledgerAt(root,t.basis,true);
  return {...t,frames:db.framesOf(t.basis.ticketId)};
 };
 return collect({...request,current:own},(start,record,listener,ask,anchor,admissionSHA256)=>{
  const b=start.binding, run=b.ticketId, suffix=[run,b.revision,b.generation].join('/');
  const key={revision:b.revision,generation:b.generation,sourceSHA256:b.scriptSHA256,decisionVersion:b.decisionVersion,
   assetSHA256:record.assetSHA256,assetIntentId:record.intentId,rulesSHA256:start.rulesSHA256,admissionSHA256};
  const reviewer={workerId:listener.workerId,connectionStamp:listener.connectionStamp},producer=start.producer;
  function basisUnderLock(db){
   anchor(); // Recheck live enrollment, adoption, rule version and original scope.
   const frames=db.framesOf(run);
   const {projectRoot,sessionId,ticketId,revision,decisionVersion}=b;
   need(same(visibleNarrationManuscript(frames,{projectRoot,sessionId,ticketId,revision,decisionVersion}),b),'LISTENING_BINDING_CHANGED');
   const wav=readShortNarrationSample(frames,b,item=>{need(same(item,record),'LISTENING_SAMPLE_CHANGED');});
   need(wav,'LISTENING_SAMPLE_CHANGED');
   return frames;
  }
  function persisted(db){
   basisUnderLock(db);
   const {intent:i,result:r}=observationEntry(db.frames,b,record);
   if(!i)return {none:true};
   if(!same(i.payload.key,key)||!same(i.payload.producer,producer)||!same(i.payload.reviewer,reviewer))
    return {reply:status('observation_context_changed')};
   if(!r)return {pending:i,reply:status('observation_outcome_unknown')};
   return {reply:status('observation_recorded',verifiedResult(r.payload.observation,record,reviewer))};
  }
  if(readOnly){
   const found=persisted(ledgerAt(root,b,true));
   return found.reply??status('observation_not_started');
  }
  const claimed=transaction(root,b,db=>{
   const prev=persisted(db);
   if(!prev.none)return prev.reply;
   const frame=db.commit({runId:run,opId:intentOp+'/'+suffix,op:intentOp,
    payload:{key,producer,reviewer,visitId:ask.visitId},at:new Date().toISOString()}).frame;
   return {intent:frame.hash};
  });
  if(!claimed.intent)return claimed;
  return {intent:claimed.intent,finish:observation=>{
  const saved=transaction(root,b,db=>{
   const prev=persisted(db);
   need(prev.pending?.hash===claimed.intent&&prev.pending.payload.visitId===ask.visitId,'LISTENING_JOURNAL_MISMATCH');
   verifiedResult(observation,record,reviewer);
   db.commit({runId:run,opId:resultOp+'/'+suffix,op:resultOp,payload:{intent:claimed.intent,observation},at:new Date().toISOString()});
   return status('observation_recorded',observation);
  });
  // The claim is already durable. Contention here never means the listener was not invoked.
  return saved.status==='observation_ledger_busy'?status('observation_outcome_unknown'):saved;
 }};
 });
}
