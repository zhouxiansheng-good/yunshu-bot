// Internal source enrollment only: the request identifies a ticket and an
// original event sequence. It never supplies a path, bytes or a verdict.
import {lstatSync,realpathSync} from 'node:fs';
import {createHmac,randomBytes} from 'node:crypto';
import {isAbsolute,join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {isRootChat} from './human-choice.mjs';
import {claimRoleLease} from './role-lease.mjs';
import {freezeNarrationManuscript,visibleNarrationManuscript} from './narration-manuscript-journal.mjs';
import {issueNarrationManuscriptProposal,visibleNarrationManuscriptProposal} from './narration-manuscript-proposal.mjs';
import {narrationSampleHostRoute} from './narration-sample-host.mjs';
import {narrationEarlyStatus} from './narration-listening-observation.mjs';
import {commitShortNarrationSample,hasShortNarrationSampleState,readShortNarrationSample,recoverableShortNarrationSample,registeredShortNarrationSampleAvailability} from './narration-sample-journal.mjs';

const digest=s=>typeof s==='string'&&/^[0-9a-f]{64}$/u.test(s);
const uuid='[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const run=s=>typeof s==='string'&&new RegExp('^r-ui-'+uuid+'$','u').test(s);
const nativeID=new RegExp('^'+uuid+'$','iu');
const command=new RegExp('^云舒定稿 (r-ui-'+uuid+') ([0-9a-f]{64}) ([0-9a-f]{64}) ([0-9a-f]{64}) "([^"\\r\\n]{1,220})"$','u');
const shortCode=/^云舒定稿 ([0-9a-f]{12})$/u;
const check=(v,code)=>{if(!v)throw Object.assign(Error(code),{code});};
const canonical=p=>typeof p==='string'&&isAbsolute(p)&&realpathSync.native(p)===p&&lstatSync(p).isDirectory();
const exact=(x,k)=>x&&typeof x==='object'&&!Array.isArray(x)&&Reflect.ownKeys(x).length===k.length&&
 k.every(p=>Object.hasOwn(Object.getOwnPropertyDescriptor(x,p)??{},'value'));
const required=['local-script-narration','local-poster-narration'];
const runtimeKinds=new Set(['time-context','runtime-context','skill-catalog']);
const pathOK=s=>typeof s==='string'&&s.length<=220&&/\.txt$/iu.test(s)&&!/^auditions(?:\/|$)/iu.test(s)&&
 s.split('/').every(p=>p&&!p.startsWith('.')&&!/[ .]$|[\\:*?"<>|~\u0000-\u001f]/u.test(p)&&
 !/^(?:node_modules|credentials?|secrets?|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(p));
// Same narrow lifecycle as final-quality intake: latest completed turn, one visible
// human event from this session, no queued competing reply, no inherited text.
function boundUserCommand(s,seq){
 check(Number.isSafeInteger(s.seq)&&s.seq>0&&Array.isArray(s.surface?.nodes)&&typeof s.eventAt==='function'&&
  typeof s.isOwnSeq==='function','MANUSCRIPT_NATIVE_HISTORY_REQUIRED');
 const surface=new Set(s.surface.nodes.slice(-512));
 let ended=null,claim=null;
 for(let at=s.seq-1; at>=Math.max(0,s.seq-512); at--){
  const e=s.eventAt(at),d=e?.data;
  check(e&&e.seq===at&&s.isOwnSeq(at),'MANUSCRIPT_NATIVE_HISTORY_REQUIRED');
  if(ended===null&&e.type==='agent/inbox/spliced'&&d?.inserted?.length)check(false,'MANUSCRIPT_NEXT_TURN_QUEUED');
  if(e.type==='turn/end'){
   check(ended===null&&Number.isSafeInteger(d?.turn)&&d?.reason?.kind==='completed','MANUSCRIPT_CLOSED_TURN_REQUIRED');ended=d.turn;continue;
  }
  if(e.type==='turn/start'){
   check(ended!==null&&d?.turn===ended&&claim,'MANUSCRIPT_CLOSED_TURN_REQUIRED');
   return claim;
  }
  if(e.type!=='user/message')continue;
  check(ended!==null,'MANUSCRIPT_CLOSED_TURN_REQUIRED');
  const source=d?.source,kind=source?.kind;
  if(runtimeKinds.has(kind)){
   check(!claim,'MANUSCRIPT_AMBIGUOUS_TURN');continue;
  }
  check(!claim&&kind==='user'&&source.principal===undefined&&typeof source.rpcId==='string'&&nativeID.test(source.rpcId)&&
    typeof d.id==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/u.test(d.id)&&surface.has(at)&&(seq===undefined||at===seq)&&
    d.content?.length===1&&d.content[0]?.type==='text','MANUSCRIPT_OWNER_MESSAGE_REQUIRED');
  const text=d.content[0].text,short=typeof text==='string'&&shortCode.exec(text);
  const witness={messageSeq:at,messageId:d.id,rpcId:source.rpcId.toLowerCase()};
  if(short&&short[0]===text){claim={code:short[1],witness};continue;}
  const m=typeof text==='string'&&text.length<=500&&command.exec(text);
  check(m&&m[0]===text&&pathOK(m[5]),'MANUSCRIPT_COMMAND_INVALID');
  claim={id:m[1],revision:m[2],decisionVersion:m[3],values:{script:m[5],scriptSHA256:m[4],...witness}};
 }
 throw Object.assign(Error('MANUSCRIPT_CLOSED_TURN_REQUIRED'),{code:'MANUSCRIPT_CLOSED_TURN_REQUIRED'});
}
function tools(ctx,{requireTasks,scope,ticket,roleView,claim=claimRoleLease,clock=Date.now}){
 function observer(engine,agent,id,signal){
  const session=agent?.session;
  return ()=>{
   requireTasks();signal?.throwIfAborted();
   check(session===agent?.session&&isRootChat(session)&&agent.id===session.id&&ctx.get('agents')?.get?.(session.id)===agent,'MANUSCRIPT_ORIGINAL_SESSION_REQUIRED');
   const projectRoot=session.header.cwd;
   check(canonical(engine)&&canonical(projectRoot),'MANUSCRIPT_PROJECT_REDIRECTED');
   const root=scope(engine,session);check(canonical(root),'MANUSCRIPT_LEDGER_UNAVAILABLE');
   const t=ticket(root,id),v=roleView(t);
   check(t.id===id&&(t.projectRoot??projectRoot)===projectRoot&&v.earlyNarrationReview==='pending'&&v.phase==='blocked'&&v.stage==='execute'&&!v.evidence&&
    Array.isArray(v.plan?.channels)&&required.every(c=>v.plan.channels.includes(c)),'MANUSCRIPT_NOT_PENDING');
   const revision=t.frames.findLast(f=>f.run_id===id&&['new','revise'].includes(f.op))?.hash,decisionVersion=v.plan.decisionVersion;
   check(digest(revision)&&digest(decisionVersion),'MANUSCRIPT_STALE_PLAN');
   return {root,t,v,basis:{projectRoot,sessionId:session.id,ticketId:id,revision,decisionVersion}};
  };
 }
 return {observer,claim,clock};
}
const sameDraft=(a,b)=>a?.script===b.script&&a?.scriptSHA256===b.scriptSHA256;
function laterFrozenSource(a,p,source){
 if(!source||sameDraft(source,p))return false;
 const row=a.t.frames.findLast(f=>f.run_id===a.basis.ticketId&&f.op==='narration_manuscript_frozen'&&
   f.payload.revision===a.basis.revision&&f.payload.generation===source.generation);
 return Number.isSafeInteger(row?.payload?.messageSeq)&&row.payload.messageSeq>p.afterSeq;
}
function viewProposal(p,now,replayed){
 // A relative filename disambiguates identical basenames without exposing the host root.
 return {status:now>=p.expiresAt?'manuscript_proposal_expired':'awaiting_manuscript_confirmation',
  fileName:p.script,code:p.code,expiresAt:p.expiresAt,replayed};
}
function prepareFileObserver(ctx,basis,agent,input,live,signal){
 const control=ctx.get('yunshuControl');
 check(typeof control?.observeNarrationManuscriptFromTicket==='function','MANUSCRIPT_FILE_WITNESS_UNAVAILABLE');
 const source=Object.freeze({...basis,script:input.script,scriptSHA256:input.scriptSHA256});
 return async ()=>{
  check(live()&&ctx.get('yunshuControl')===control,'MANUSCRIPT_BINDING_CHANGED');
  const proof=await control.observeNarrationManuscriptFromTicket(agent,source,live,signal);
  check(exact(proof,['scriptSHA256'])&&proof.scriptSHA256===input.scriptSHA256,'MANUSCRIPT_WITNESS_MISMATCH');
  signal?.throwIfAborted();check(live()&&ctx.get('yunshuControl')===control,'MANUSCRIPT_BINDING_CHANGED');
 };
}
export function narrationManuscriptHostRoute(ctx,parts){
 const {observer,claim,clock}=tools(ctx,parts);
 return async function freeze(engine,agent,p,signal,assertInvocation){
  signal?.throwIfAborted();
  check(exact(p,['runId','userSeq'])&&run(p.runId)&&Number.isSafeInteger(p.userSeq)&&p.userSeq>=0,'MANUSCRIPT_RUN_AND_EVENT_ONLY');
  const {runId:id,userSeq}=p,anchor=observer(engine,agent,id,signal),control=ctx.get('yunshuControl');
  const observe=()=>{
   assertInvocation?.();
   const a=anchor(),cmd=boundUserCommand(agent.session,userSeq);
   if(cmd.code){
    const proposal=visibleNarrationManuscriptProposal(a.t.frames,a.basis);
    check(proposal?.code===cmd.code&&userSeq>proposal.afterSeq,'MANUSCRIPT_PROPOSAL_MISSING_OR_STALE');
    check(clock()<proposal.expiresAt,'MANUSCRIPT_PROPOSAL_EXPIRED');
    const source=visibleNarrationManuscript(a.t.frames,a.basis);
    check(!laterFrozenSource(a,proposal,source),'MANUSCRIPT_PROPOSAL_MISSING_OR_STALE');
    return {...a,proposal,values:{script:proposal.script,scriptSHA256:proposal.scriptSHA256,...cmd.witness}};
   }
   check(cmd.id===id,'MANUSCRIPT_WRONG_TICKET');
   check(a.basis.revision===cmd.revision&&a.basis.decisionVersion===cmd.decisionVersion,'MANUSCRIPT_STALE_PLAN');
   return {...a,values:cmd.values};
  };
  const a=observe();
  if(a.proposal){
   const present=visibleNarrationManuscript(a.t.frames,a.basis);
   if(sameDraft(present,a.values))return {binding:present,replayed:true};
  }
  check(typeof control?.observeNarrationManuscriptFromTicket==='function','MANUSCRIPT_FILE_WITNESS_UNAVAILABLE');
  const lease=claim(a.t,false);check(lease,'MANUSCRIPT_ORIGINAL_TICKET_BUSY');
  const live=()=>{try{
   if(!lease.current()||ctx.get('yunshuControl')!==control)return false;
   const b=observe();return b.root===a.root&&isDeepStrictEqual(b.basis,a.basis)&&isDeepStrictEqual(b.values,a.values)&&isDeepStrictEqual(b.proposal,a.proposal);
  }catch{return false;}};
  try{
   await prepareFileObserver(ctx,a.basis,agent,a.values,live,signal)();
   return freezeNarrationManuscript(a.root,a.basis,a.values,live);
  }finally{lease.release();}
 };
}

export function narrationManuscriptProposalHostRoute(ctx,parts){
 const {observer,claim,clock}=tools(ctx,parts);
 return async function issue(engine,agent,p,signal,beforeCommit,assertIssue){
  signal?.throwIfAborted();
  check(exact(p,['runId','script','scriptSHA256'])&&run(p.runId)&&pathOK(p.script)&&digest(p.scriptSHA256),'MANUSCRIPT_PROPOSAL_INVALID');
  const observe=observer(engine,agent,p.runId,signal),a=observe(),session=agent.session,
    input={script:p.script,scriptSHA256:p.scriptSHA256,afterSeq:session.seq-1};
  check(Number.isSafeInteger(session.seq)&&input.afterSeq>=0,'MANUSCRIPT_NATIVE_HISTORY_REQUIRED');
  const frozen=visibleNarrationManuscript(a.t.frames,a.basis);
  if(sameDraft(frozen,input))return {status:'already_frozen',fileName:input.script,replayed:true};
  const prior=visibleNarrationManuscriptProposal(a.t.frames,a.basis);
  if(sameDraft(prior,input))return laterFrozenSource(a,prior,frozen)?
   {status:'manuscript_proposal_superseded',fileName:input.script,replayed:true}:viewProposal(prior,clock(),true);
  const control=ctx.get('yunshuControl');
  check(typeof control?.observeNarrationManuscriptFromTicket==='function','MANUSCRIPT_FILE_WITNESS_UNAVAILABLE');
  const lease=claim(a.t,false);check(lease,'MANUSCRIPT_ORIGINAL_TICKET_BUSY');
  const live=()=>{try{
   assertIssue?.();
   if(!lease.current()||ctx.get('yunshuControl')!==control||session.seq-1!==input.afterSeq)return false;
   const b=observe();return b.root===a.root&&isDeepStrictEqual(b.basis,a.basis);
  }catch{return false;}};
  try{
   await prepareFileObserver(ctx,a.basis,agent,input,live,signal)();
   if(beforeCommit){await beforeCommit();check(live(),'MANUSCRIPT_BINDING_CHANGED');}
   const now=clock(),receipt=issueNarrationManuscriptProposal(a.root,a.basis,input,live,{now});
   return viewProposal(receipt.proposal,now,receipt.replayed);
  }finally{lease.release();}
 };
}

// Read-only presentation seam so reloading a card never issues a new proposal or reads a file.
export function narrationManuscriptProposalViewHostRoute(ctx,parts){
 const {observer,clock}=tools(ctx,parts);
 return async function view(engine,agent,p,signal){
  signal?.throwIfAborted();
  check(exact(p,['runId'])&&run(p.runId),'MANUSCRIPT_PROPOSAL_RUN_ONLY');
  const a=observer(engine,agent,p.runId,signal)();
  const source=visibleNarrationManuscript(a.t.frames,a.basis);
  const proposal=visibleNarrationManuscriptProposal(a.t.frames,a.basis);
  if(source&&(!proposal||sameDraft(source,proposal)))
   return {status:'already_frozen',fileName:source.script};
  if(!proposal)return {status:'no_manuscript_proposal'};
  if(laterFrozenSource(a,proposal,source))
   return {status:'manuscript_proposal_superseded',fileName:proposal.script};
  const shown=viewProposal(proposal,clock(),true);
  if(shown.status!=='awaiting_manuscript_confirmation')delete shown.code;
  return shown;
 };
}

// Gateway receipt actions never accept a path, run or reconstructed native event.
const sampleAction='generate-manuscript-short-sample',recoverAction='reconcile-manuscript-short-sample',listenAction='read-manuscript-short-sample';
const receiptActions=new Set(['locate-manuscript-receipt','reconcile-manuscript-receipt',sampleAction,recoverAction,listenAction]);
const noReceiptEvent=new Set(['MANUSCRIPT_NATIVE_HISTORY_REQUIRED','MANUSCRIPT_OWNER_MESSAGE_REQUIRED','MANUSCRIPT_COMMAND_INVALID',
 'MANUSCRIPT_CLOSED_TURN_REQUIRED','MANUSCRIPT_AMBIGUOUS_TURN','MANUSCRIPT_NEXT_TURN_QUEUED']);
export function narrationManuscriptReceiptRoute(ctx,parts){
 const {observer,clock,claim}=tools(ctx,parts);
 const freeze=narrationManuscriptHostRoute(ctx,parts),secret=randomBytes(32);
 const sample=narrationSampleHostRoute(ctx,{...parts,lookupSource:visibleNarrationManuscript});
 function accepted(a,proposal,source,witness){
  if(!sameDraft(source,proposal))return false;
  const row=a.t.frames.findLast(f=>f.run_id===a.basis.ticketId&&f.op==='narration_manuscript_frozen'&&
   f.payload.revision===a.basis.revision&&f.payload.generation===source.generation)?.payload;
  return row&&Object.keys(witness).every(k=>row[k]===witness[k]);
 }
 const playback=(source,r,token)=>({sessionId:source.sessionId,ticketId:source.ticketId,revision:token(listenAction,r),
  artifactId:r.intentId,sha256:r.assetSHA256,mime:'audio/wav'});
 const unknown=()=>({status:'short_sample_outcome_unknown'});
 function sampleView(a,registered,token,agent,allowUnavailable=false){
  const sample=registeredShortNarrationSampleAvailability(a.t.frames,registered,{allowUnavailable});
  if(sample){
   if(!sample.available)return unknown(); // The original production is on the ledger: never offer another render.
   const r=sample.record;
   return {status:'awaiting_independent_listening',durationMs:Math.max(1,Math.round(1000*r.samples/r.sampleRate)),
    playback:playback(registered,r,token),listening:narrationEarlyStatus(ctx,a.t,a.v,agent)??'listening_unverified'};
  }
  let occupied;
  try{occupied=hasShortNarrationSampleState(registered);}
  catch(e){if(e?.code==='NARRATION_SAMPLE_RECONCILE')return unknown();throw e;}
  if(occupied)return recoverableShortNarrationSample(registered)?
   {status:'short_sample_can_reconcile',bindingId:token(recoverAction)}:unknown();
  if(typeof ctx.get('yunshuControl')?.renderNarrationShortFromTicket!=='function')
   return {status:'awaiting_local_sample_renderer'};
  return {status:'can_generate',bindingId:token(sampleAction)};
 }
 return async function receipt(engine,agent,p,signal,call){
  const action=call?.action,session=agent?.session,recovering=action===recoverAction,reading=action===listenAction;
  const bound=action===sampleAction||recovering||reading;
  const payload=q=>exact(q,bound?['code','bindingId']:['code'])&&typeof q.code==='string'&&
   /^[a-f0-9]{12}$/u.test(q.code)&&(!bound||(typeof q.bindingId==='string'&&/^[a-f0-9]{32}$/u.test(q.bindingId)));
  const code=payload(p)?p.code:null,requested=bound&&code?p.bindingId:null;
  const authority=()=>{
   parts.requireTasks();signal?.throwIfAborted();
   const inv=call?.ctx?.invocation,r=inv?.request,w=r?.args;
   check(receiptActions.has(action)&&signal&&inv?.signal===signal&&inv?.peer?.principal?.kind==='owner'&&
    inv.service==='yunshuUnited'&&r?.namespace==='yunshuUnited'&&r?.method==='request'&&w?.action===action&&
    isRootChat(session)&&agent.session===session&&agent.id===session.id&&w.agentId===session.id&&ctx.get('agents')?.get?.(session.id)===agent&&
    code&&payload(p)&&payload(w.payload)&&w.payload.code===code&&p.code===code&&
    (!bound||p.bindingId===requested&&w.payload.bindingId===requested),'MANUSCRIPT_RECEIPT_OWNER_REQUIRED');
  };
  authority();
  let cmd;
  try{cmd=boundUserCommand(session);}
  catch(e){if(noReceiptEvent.has(e?.code))return null;throw e;}
  if(cmd.code!==code)return null;
  check(canonical(engine)&&canonical(session.header.cwd),'MANUSCRIPT_PROJECT_REDIRECTED');
  const root=parts.scope(engine,session);
  if(!lstatSync(root,{throwIfNoEntry:false}))return null;
  check(canonical(root),'MANUSCRIPT_LEDGER_UNAVAILABLE');
  const ledger=parts.readLedger(root);check(Array.isArray(ledger?.frames),'MANUSCRIPT_LEDGER_UNAVAILABLE');
  const hits=ledger.frames.filter(f=>f.op==='narration_manuscript_proposed'&&f.payload?.code===code);
  if(!hits.length)return null;
  check(hits.length===1&&run(hits[0].run_id),'MANUSCRIPT_RECEIPT_INCONSISTENT');
  const id=hits[0].run_id,anchor=observer(engine,agent,id,signal);
  const a=anchor(),proposal=visibleNarrationManuscriptProposal(a.t.frames,a.basis);
  if(proposal?.code!==code||cmd.witness.messageSeq<=proposal.afterSeq)return null;
  const registered=visibleNarrationManuscript(a.t.frames,a.basis),base={runId:id,code,fileName:proposal.script};
  const frozenView={...base,status:'already_frozen'};
  const tokenFor=source=>(purpose,r)=>createHmac('sha256',secret)
   .update(JSON.stringify([purpose,source,code,cmd.witness,r?[r.intentId,r.assetSHA256,r.bytes]:null])).digest('hex').slice(0,32);
  const lookup=(own,source)=>accepted(own,proposal,source,cmd.witness)?
   {...frozenView,sample:sampleView(own,source,tokenFor(source),agent,action==='locate-manuscript-receipt')}:frozenView;
  authority();
  if(sameDraft(registered,proposal)){
   if(!bound)return lookup(a,registered);
   const token=tokenFor(registered);
   check(accepted(a,proposal,registered,cmd.witness)&&(reading||token(action)===requested),'SHORT_SAMPLE_RECEIPT_CHANGED');
   const current=()=>{
    authority();
    const b=anchor(),now=boundUserCommand(session,cmd.witness.messageSeq);
    const draft=visibleNarrationManuscriptProposal(b.t.frames,b.basis),source=visibleNarrationManuscript(b.t.frames,b.basis);
    check(b.root===a.root&&now.code===code&&isDeepStrictEqual(now.witness,cmd.witness)&&isDeepStrictEqual(draft,proposal)&&
     isDeepStrictEqual(source,registered)&&accepted(b,draft,source,cmd.witness),'SHORT_SAMPLE_RECEIPT_CHANGED');
    return b;
   };
   if(reading){
    // Resolve the committed record before opening a file; the opaque token also pins its audio digest.
    const out=readShortNarrationSample(a.t.frames,registered,r=>{
     authority();check(token(listenAction,r)===requested,'SHORT_SAMPLE_RECEIPT_CHANGED');
    });
    check(out&&current().t.frames.at(-1)?.hash===a.t.frames.at(-1)?.hash,'SHORT_SAMPLE_RECEIPT_CHANGED');
    return {...playback(registered,out.record,token),byteLength:out.wav.length,base64:out.wav.toString('base64')};
   }
   const before=sampleView(a,registered,token,agent);
   if(recovering){
    if(before.status==='awaiting_independent_listening')return {...frozenView,sample:before};
    if(before.status!=='short_sample_can_reconcile')return {...frozenView,sample:unknown()};
    const lease=claim(a.t,false);
    if(!lease)return {...frozenView,sample:unknown()};
    const live=()=>{
     if(!lease.current())return false;
     current();return true;
    };
    try{
     check(live(),'SHORT_SAMPLE_RECEIPT_CHANGED');
     // No fallback to production: a lost or incomplete proof stays unknown.
     const proof=recoverableShortNarrationSample(registered);
     if(!proof)return {...frozenView,sample:unknown()};
     commitShortNarrationSample(a.root,registered,{...proof,replayed:true,recoveredReceipt:true},live);
     return lookup(current(),registered);
    }finally{lease.release();}
   }
   if(before.status!=='can_generate')return {...frozenView,sample:before};
   const result=await sample(engine,agent,{runId:id},signal,()=>{current();});
   const latest=current();
   if(result.status==='short_sample_in_flight')return {...frozenView,sample:unknown()};
   return lookup(latest,registered);
  }
  if(laterFrozenSource(a,proposal,registered))return {...base,status:'manuscript_proposal_superseded'};
  if(clock()>=proposal.expiresAt)return {...base,status:'manuscript_proposal_expired'};
  if(bound)return null;
  if(action==='locate-manuscript-receipt')return {...base,status:'awaiting_manuscript_confirmation'};
  await freeze(engine,agent,{runId:id,userSeq:cmd.witness.messageSeq},signal,authority);
  authority();
  const after=anchor();
  return lookup(after,visibleNarrationManuscript(after.t.frames,after.basis));
 };
}

// Internal selection is an exact receipt reference, never a guessed draft filename.
// The UI/feature that calls it must supply an explicit ticket selection.
export function narrationWitnessProposalHostRoute(ctx,parts){
 const {observer}=tools(ctx,parts),issue=narrationManuscriptProposalHostRoute(ctx,parts);
 return async function select(engine,agent,p,signal,assertSelection){
  signal?.throwIfAborted();
  check(exact(p,['runId','turn','readSeq'])&&run(p.runId)&&Number.isSafeInteger(p.turn)&&p.turn>=0&&
   Number.isSafeInteger(p.readSeq)&&p.readSeq>=0,'MANUSCRIPT_WITNESS_SELECTION_INVALID');
  const observe=observer(engine,agent,p.runId,signal),a=observe(),service=ctx.get('yunshuManuscriptReadWitness');
  check(typeof service?.resolve==='function','MANUSCRIPT_FILE_WITNESS_UNAVAILABLE');
  const ref=Object.freeze({turn:p.turn,readSeq:p.readSeq});
  const take=async()=>{
   signal?.throwIfAborted();assertSelection?.();
   const b=observe();check(ctx.get('yunshuManuscriptReadWitness')===service&&b.root===a.root&&isDeepStrictEqual(a.basis,b.basis),'MANUSCRIPT_BINDING_CHANGED');
   const source=await service.resolve(agent,ref,signal);
   signal?.throwIfAborted();
   assertSelection?.();
   check(ctx.get('yunshuManuscriptReadWitness')===service&&isDeepStrictEqual(observe().basis,a.basis),'MANUSCRIPT_BINDING_CHANGED');
   check(exact(source,['script','scriptSHA256'])&&pathOK(source.script)&&digest(source.scriptSHA256),'MANUSCRIPT_FILE_WITNESS_UNAVAILABLE');
   assertSelection?.(source);
   return Object.freeze({...source});
  };
  const source=await take();
  return issue(engine,agent,{runId:p.runId,...source},signal,async()=>{
   check(isDeepStrictEqual(await take(),source),'MANUSCRIPT_WITNESS_MISMATCH');
  },assertSelection);
 };
}

// One explicit selection from an already observed native read in the original conversation.
export function narrationManuscriptSourceRoute(ctx,parts){
 const {clock}=tools(ctx,parts),select=narrationWitnessProposalHostRoute(ctx,parts),secret=randomBytes(32);
 const inspect='inspect-manuscript-source',commit='select-manuscript-source',baseKeys=['turn','readSeq'];
 const withTicket=[...baseKeys,'runId','selectionId'];
 const natural=x=>Number.isSafeInteger(x)&&x>=0;
 return async function sourceRoute(engine,agent,p,signal,call){
  const action=call?.action,session=agent?.session,selecting=action===commit;
  const fields=selecting?withTicket:baseKeys;
  const valid=q=>exact(q,fields)&&natural(q.turn)&&natural(q.readSeq)&&
    (!selecting||run(q.runId)&&(typeof q.selectionId==='string'&&/^[0-9a-f]{32}$/u.test(q.selectionId)));
  const requested=valid(p)?Object.fromEntries(fields.map(k=>[k,p[k]])):null;
  const authority=()=>{
   parts.requireTasks();signal?.throwIfAborted();
   const inv=call?.ctx?.invocation,r=inv?.request,w=r?.args;
   check((action===inspect||selecting)&&signal&&inv?.signal===signal&&inv?.peer?.principal?.kind==='owner'&&
     inv.service==='yunshuUnited'&&r?.namespace==='yunshuUnited'&&r?.method==='request'&&w?.action===action&&
     isRootChat(session)&&agent.session===session&&agent.id===session.id&&w.agentId===session.id&&
     ctx.get('agents')?.get?.(session.id)===agent&&requested&&valid(w.payload)&&fields.every(k=>requested[k]===w.payload[k]),
     'MANUSCRIPT_SOURCE_OWNER_REQUIRED');
  };
  authority();
  const {turn,readSeq}=requested,ref={turn,readSeq},projectRoot=session.header.cwd;
  check(canonical(engine)&&canonical(projectRoot),'MANUSCRIPT_PROJECT_REDIRECTED');
  const root=parts.scope(engine,session);
  const oneTicket=()=>{
   authority();
   check(session.header.cwd===projectRoot&&canonical(projectRoot),'MANUSCRIPT_PROJECT_REDIRECTED');
   if(!lstatSync(root,{throwIfNoEntry:false}))return null;
   check(canonical(root),'MANUSCRIPT_LEDGER_UNAVAILABLE');
   const ledger=parts.readLedger(root);check(Array.isArray(ledger?.frames),'MANUSCRIPT_LEDGER_UNAVAILABLE');
   const ids=new Set();
   for(const f of ledger.frames){
    if(f.op!=='new'||f.payload?.panel?.workflow!==parts.workflow||(f.payload.panel.projectRoot??projectRoot)!==projectRoot)continue;
    check(run(f.run_id),'MANUSCRIPT_RECEIPT_INCONSISTENT');ids.add(f.run_id);
    if(ids.size>64)return null; // Outside this bounded listing, uniqueness is unknown, not the latest row.
   }
   const eligible=[];
   for(const id of ids){
    // A committed same-scope ticket without its projection may still be eligible.
    if(!lstatSync(join(root,'runs',id),{throwIfNoEntry:false}))return null;
    check(canonical(join(root,'runs',id)),'MANUSCRIPT_TICKET_REDIRECTED');
    const t=parts.ticket(root,id,ledger),v=parts.roleView(t);
    if(t.id!==id||(t.projectRoot??projectRoot)!==projectRoot||v.phase!=='blocked'||v.stage!=='execute'||
       v.earlyNarrationReview!=='pending'||v.evidence||!Array.isArray(v.plan?.channels)||!required.every(c=>v.plan.channels.includes(c)))continue;
    const revision=t.frames.findLast(f=>f.run_id===id&&['new','revise'].includes(f.op))?.hash,decisionVersion=v.plan.decisionVersion;
    if(!digest(revision)||!digest(decisionVersion))continue;
    eligible.push({t,basis:{projectRoot,sessionId:session.id,ticketId:id,revision,decisionVersion}});
    if(eligible.length>1)return null;
   }
   return eligible[0]??null;
  };
  const a=oneTicket(),service=ctx.get('yunshuManuscriptReadWitness');
  if(!a||typeof service?.peek!=='function')return null;
  const draft=await service.peek(agent,ref,signal);authority();
  if(draft==null)return null;
  check(exact(draft,['script','scriptSHA256'])&&pathOK(draft.script)&&digest(draft.scriptSHA256),'MANUSCRIPT_WITNESS_MISMATCH');
  const current=()=>{
   check(ctx.get('yunshuManuscriptReadWitness')===service,'MANUSCRIPT_BINDING_CHANGED');
   const b=oneTicket();check(b&&isDeepStrictEqual(a.basis,b.basis),'MANUSCRIPT_TICKET_SELECTION_CHANGED');return b;
  };
  const b=current(),id=b.basis.ticketId,proposal=visibleNarrationManuscriptProposal(b.t.frames,b.basis),
    frozen=visibleNarrationManuscript(b.t.frames,b.basis),rooted={runId:id,fileName:draft.script};
  const selectionId=createHmac('sha256',secret).update(JSON.stringify([b.basis,turn,readSeq,draft.script,draft.scriptSHA256])).digest('hex').slice(0,32);
  if(selecting)check(requested.runId===id&&requested.selectionId===selectionId,'MANUSCRIPT_TICKET_SELECTION_CHANGED');
  if(sameDraft(frozen,draft))return {...rooted,status:'already_frozen'};
  if(sameDraft(proposal,draft)){
   if(laterFrozenSource(b,proposal,frozen))return {...rooted,status:'manuscript_proposal_superseded'};
   const shown=viewProposal(proposal,clock(),true);
   return shown.status==='awaiting_manuscript_confirmation'?
    {...rooted,status:shown.status,code:shown.code,expiresAt:shown.expiresAt}:{...rooted,status:shown.status};
  }
  if(!selecting)return {...rooted,status:'selectable',selectionId};
  const fence=source=>{
   current();
   if(source)check(sameDraft(source,draft),'MANUSCRIPT_WITNESS_MISMATCH');
  };
  const shown=await select(engine,agent,{runId:id,...ref},signal,fence);
  authority();
  return {...rooted,status:shown.status,...(shown.status==='awaiting_manuscript_confirmation'?{code:shown.code,expiresAt:shown.expiresAt}:{})};
 };
}
