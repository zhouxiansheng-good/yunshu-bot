// Internal host route, not a tool or remote action. A plan, read-back of PCM,
// or caller assertion cannot establish a frozen manuscript or a listening result.
import {lstatSync,realpathSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {isRootChat} from './human-choice.mjs';
import {claimRoleLease} from './role-lease.mjs';
import {commitShortNarrationSample,visibleShortNarrationSample} from './narration-sample-journal.mjs';

const digest=s=>typeof s==='string'&&/^[0-9a-f]{64}$/u.test(s);
const run=s=>typeof s==='string'&&/^r-ui-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(s);
const check=(v,code)=>{if(!v)throw Object.assign(Error(code),{code});};
const canonical=p=>typeof p==='string'&&isAbsolute(p)&&realpathSync.native(p)===p&&lstatSync(p).isDirectory();
const fields=['projectRoot','sessionId','ticketId','revision','decisionVersion','generation','script','scriptSHA256'];
const exact=(x,k)=>x&&typeof x==='object'&&!Array.isArray(x)&&Reflect.ownKeys(x).length===k.length&&k.every(p=>Object.hasOwn(x,p));
const required=['local-script-narration','local-poster-narration'];
export function narrationSampleHostRoute(ctx,{requireTasks,scope,ticket,roleView,claim=claimRoleLease,lookupSource}){
 return async function shortSample(engine,agent,p,signal,assertCurrent){
  signal?.throwIfAborted();check(exact(p,['runId'])&&run(p.runId),'SHORT_SAMPLE_RUN_ONLY');
  check(assertCurrent===undefined||typeof assertCurrent==='function','SHORT_SAMPLE_INVALID_AUTHORITY_GUARD');
  // Host callback, never wire data. A Promise cannot grant authority at a synchronous journal boundary.
  const authority=()=>{
   if(assertCurrent===undefined)return;
   const answer=assertCurrent();
   if(answer instanceof Promise)Promise.prototype.then.call(answer,undefined,()=>{});
   check(answer===undefined||answer===true,'SHORT_SAMPLE_CONFIRMATION_CHANGED');
  };
  const id=p.runId,session=agent?.session;
  const observe=()=>{
   requireTasks();signal?.throwIfAborted();authority();
   check(agent?.session===session&&isRootChat(session)&&agent.id===session.id&&ctx.get('agents')?.get?.(session.id)===agent,'SHORT_SAMPLE_ORIGINAL_SESSION_REQUIRED');
   const projectRoot=session.header.cwd;
   check(canonical(engine)&&canonical(projectRoot),'SHORT_SAMPLE_REDIRECTED_PROJECT');
   const root=scope(engine,session);
   check(canonical(root),'SHORT_SAMPLE_LEDGER_UNAVAILABLE');
   const t=ticket(root,id),v=roleView(t);
   check(t.id===id&&(t.projectRoot??projectRoot)===projectRoot&&v.phase==='blocked'&&v.stage==='execute'&&v.earlyNarrationReview==='pending'&&!v.evidence&&
     v.plan&&Array.isArray(v.plan.channels)&&required.every(c=>v.plan.channels.includes(c)),'SHORT_SAMPLE_NOT_PENDING');
   const frame=t.frames.findLast(f=>f.run_id===id&&['new','revise'].includes(f.op));
   check(digest(frame?.hash),'SHORT_SAMPLE_REVISION_UNAVAILABLE');
   return {root,t,basis:Object.freeze({projectRoot,sessionId:session.id,ticketId:id,revision:frame.hash,decisionVersion:v.plan.decisionVersion??null})};
  };
  const registry=typeof lookupSource==='function'?null:ctx.get('yunshuNarrationSourceBinding');
  const enrolled=anchor=>{
   if(!digest(anchor.basis.decisionVersion))return null;
   if(!lookupSource){
    if(typeof registry?.lookup!=='function')return null;
    check(ctx.get('yunshuNarrationSourceBinding')===registry,'SHORT_SAMPLE_AUTHORITY_CHANGED');
   }
   const x=lookupSource?lookupSource(anchor.t.frames,anchor.basis):registry.lookup(anchor.basis);
   if(x==null)return null;
   check(exact(x,fields)&&Object.keys(anchor.basis).every(k=>x[k]===anchor.basis[k])&&typeof x.script==='string'&&
     digest(x.scriptSHA256)&&Number.isSafeInteger(x.generation)&&x.generation>0,'SHORT_SAMPLE_SOURCE_BINDING_MISMATCH');
   return Object.freeze(Object.fromEntries(fields.map(k=>[k,x[k]])));
  };
  const a=observe(),binding=enrolled(a);
  if(!binding)return {runId:id,revision:a.basis.revision,status:'awaiting_frozen_manuscript'};
  const finished=visibleShortNarrationSample(a.t.frames,binding);
  if(finished)return {...finished,replayed:true};
  const control=ctx.get('yunshuControl');
  if(typeof control?.renderNarrationShortFromTicket!=='function')
   return {runId:id,revision:binding.revision,status:'awaiting_local_sample_renderer'};
  const lease=claim(a.t,false);
  if(!lease)return {runId:id,revision:binding.revision,status:'short_sample_in_flight'};
  const live=()=>{
   try{
    if(!lease.current()||ctx.get('yunshuControl')!==control)return false;
    const next=observe();
    return next.root===a.root&&isDeepStrictEqual(binding,enrolled(next));
   }catch{return false;}
  };
  try{
   check(live(),'SHORT_SAMPLE_CHANGED_BEFORE_RENDER');
   const proof=await control.renderNarrationShortFromTicket(agent,binding,live,signal);
   signal?.throwIfAborted();
   check(live(),'SHORT_SAMPLE_CHANGED_AFTER_RENDER');
   return {...commitShortNarrationSample(a.root,binding,proof,live),replayed:proof.replayed===true};
  }finally{lease.release();}
 };
}
