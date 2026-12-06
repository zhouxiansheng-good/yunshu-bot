import {rereadPlanningSource} from './bot-planning-reference.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {claimRoleLease,roleLeaseState} from './role-lease.mjs';
import { hashFile } from './task-engine/bin/verdict-evidence.mjs';
import {canonical,unitedCommandHeld} from './task-engine/bin/ledger-v2.mjs';
import {reviewSopFor} from './task-engine/bin/receipt-generation.mjs';
import { taskWorkspace } from './project-root.mjs';
import { sameRulesBinding } from './community-rules.mjs';
import { followPredecessorChanged } from './goal-admission.mjs';
import { finalOwnerGate,requiresFinalOwner,ownerCloseoutKey } from './creative-final-policy.mjs';
import { narrationCandidateView } from './narration-revision.mjs';
export { narrationCandidateView } from './narration-revision.mjs';
export { finalOwnerGate } from './creative-final-policy.mjs';

export const roleVersion = 'claude-codex-claude-v1';
const stages = {plan:'planning', execute:'executing', review:'reviewing'};
const pending = Object.values(stages);
const active = new Map();
const need = (ok,message)=>{ if (!ok) throw Error(message); };
const json = path=>JSON.parse(readFileSync(path,'utf8'));
const read = (path,fallback)=>existsSync(path)?json(path):fallback;
const now = ()=>new Date().toISOString();
const hash = value=>createHash('sha256').update(value).digest('hex');
const flowPath = t=>join(t.dir,'role-flow.json');
const pausePath = t=>join(t.dir,'paused-by-owner.json');
const reportCode = t=>'YS-'+t.id.slice(-8).toUpperCase()+'-'+t.review.binding.slice(0,6).toUpperCase();
const sameOrAbsentRules = (left, right) => (!left && !right) || sameRulesBinding(left, right);

function save(t,flow) {
  const file=flowPath(t),temp=file+'.'+randomUUID()+'.tmp';
  writeFileSync(temp,JSON.stringify({...flow,updatedAt:now()}),{flag:'wx'});
  renameSync(temp,file);
  return flow;
}
function state(t) {
  return read(flowPath(t),{id:t.id,phase:'ready',parentId:t.goal.panel.parentId||null});
}
function locked(t) {
  return active.has(t.dir)||['live','unknown'].includes(roleLeaseState(t));
}
export function pauseTicket(t,reason='用户已停止此工单。') {
  try { writeFileSync(pausePath(t),JSON.stringify({runId:t.id,reason,at:now()}),{flag:'wx'}); }
  catch(e) { if (e.code!=='EEXIST') throw e; }
  active.get(t.dir)?.abort(Error(reason));
  return {id:t.id,phase:'paused',reason};
}
export function ticketPaused(t) { return existsSync(pausePath(t)); }

// Import one settled file receipt under the original role lease. This path
// does not dispatch either the writer or the independent reviewer.
export function recordWriterHandoffReadback(t,lease,cwd,receipt,currentOriginal) {
  const flow=state(t),handoff=receipt?.writerHandoff;
  if(!lease.current()||ticketPaused(t)||!receipt||!handoff||flow.id!==t.id||
    !currentOriginal()||flow.evidence&&flow.evidence.digest!==receipt.digest)return false;
  if(flow.evidence)return flow.evidence.writerHandoff?{unchanged:true}:false;
  if(!needsWriterReadback(flow)||flow.review||!['executing','blocked','interrupted'].includes(flow.phase))return false;
  checkDelivery(cwd,receipt);
  if(!sameOrAbsentRules(flow.plan?.sharedRules,receipt.sharedRules)||
    flow.plan?.roleContextRev===1&&(receipt.roleContextRev!==1||receipt.decisionVersion!==flow.plan.decisionVersion))return false;
  requireCompleteDelivery({...flow,evidence:receipt});
  if(!currentOriginal()||!lease.current()||ticketPaused(t))return false;
  save(t,{...flow,evidence:receipt,phase:'blocked',stage:'review',retryable:true,
    reason:'原写入回执已核对，等待独立审核。'});
  return {unchanged:false};
}

// Rebuild only the missing writer projection from a goal-owned execution
// receipt. The receipt has already been bound to the old operation by the
// native goal driver; this function checks the bytes and plan scope again,
// then leaves the existing review path to dispatch the guardian once.
export function recordNativeExecutionReadback(t,cwd,receipt) {
  const flow=state(t);
  if(!receipt||flow.id!==t.id||flow.review||!needsWriterReadback(flow))return false;
  need(Array.isArray(receipt.files)&&receipt.files.length>0,'原生执行回执缺少文件范围。');
  const planned=flow.plan?.files??[];
  need(receipt.files.length===planned.length&&receipt.files.every(file=>planned.includes(file.path))&&
    new Set(receipt.files.map(file=>file.path)).size===receipt.files.length,'原生执行回执超出原规划文件范围。');
  const body={adapter:receipt.provider,provider:receipt.provider,runId:receipt.runId,sessionId:receipt.sessionId,
    text:'原生执行回执已核对。',files:receipt.files.map(file=>({path:file.path,uri:resolve(cwd,file.path),sha256:file.sha256})),
    executionReceiptDigest:receipt.receiptDigest};
  const evidence={...body,digest:hash(JSON.stringify(body))};
  checkDelivery(cwd,evidence);
  requireCompleteDelivery({...flow,evidence});
  save(t,{...flow,evidence,phase:'blocked',stage:'review',retryable:true,reason:'原生执行回执已核对，等待独立审核。'});
  return {unchanged:false,evidence};
}

// Register only an invocation already holding this ticket's role lease. The
// existing pause action can then abort the native call before releasing it.
export function trackRoleInvocation(t,lease,signal) {
  if(!lease.current()||active.has(t.dir))return null;
  const controller=new AbortController();
  active.set(t.dir,controller);
  const onAbort=()=>controller.abort(signal.reason);
  signal?.addEventListener('abort',onAbort,{once:true});
  if(signal?.aborted)onAbort();
  const watch=setInterval(()=>{
    if(!lease.current())controller.abort(Error('工单写权已变化，停止旧调用。'));
    else if(ticketPaused(t))controller.abort();
  },800);
  watch.unref?.();
  return {controller,end(){
    clearInterval(watch);
    signal?.removeEventListener('abort',onAbort);
    if(active.get(t.dir)===controller)active.delete(t.dir);
  }};
}

function existingDeliveryPath(base,name) {
  const path=resolve(base,name),rel=relative(base,path);
  need(rel && !isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+sep),'交付路径越出工作区。');
  let node=base;
  for (const component of rel.split(sep)) {
    node=join(node,component);
    const stat=lstatSync(node,{throwIfNoEntry:false});
    need(stat && !stat.isSymbolicLink(),'交付路径已移走或变为链接：'+name);
  }
  return path;
}
function absentDeliveryPath(base,name) {
  const path=resolve(base,name),rel=relative(base,path);
  need(rel && !isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+sep),'目录重命名回执越出工作区。');
  let node=base;
  for(const component of rel.split(sep)) {
    node=join(node,component);
    const stat=lstatSync(node,{throwIfNoEntry:false});
    if(!stat) return true;
    need(!stat.isSymbolicLink() && node!==path,'目录重命名源路径已变为链接。');
  }
  return false;
}
function checkDeliveryEnvelope(evidence) {
  need(['claude','codex'].includes(evidence?.adapter??evidence?.provider),'缺少执行回执。');
  const {digest,...receipt}=evidence;
  need(hash(JSON.stringify(receipt))===digest,'执行回执已变化。');
}
function checkDelivery(cwd,evidence,{includeChannelInputs=false}={}) {
  checkDeliveryEnvelope(evidence);
  const base=realpathSync(cwd);
  for (const file of evidence.files) {
    const path=existingDeliveryPath(base,file.path);
    need(hashFile(path)===file.sha256,'交付文件已变化：'+file.path);
  }
  for (const name of evidence.createdDirs??[]) {
    need(lstatSync(existingDeliveryPath(base,name)).isDirectory(),'新建目录已变化：'+name);
  }
  for (const entry of evidence.renamedDirs??[]) {
    need(entry && typeof entry.from==='string' && typeof entry.to==='string' && entry.sourceAbsentAfter===true && entry.targetPresentAfter===true,
      '目录重命名回执不完整。');
    need(absentDeliveryPath(base,entry.from),'目录重命名源路径仍存在：'+entry.from);
    need(lstatSync(existingDeliveryPath(base,entry.to)).isDirectory(),'目录重命名目标已变化：'+entry.to);
  }
  for (const entry of [...(evidence.removed??[]),...(evidence.removedDirs??[])]) {
    const path=resolve(base,entry.path),rel=relative(base,path);
    need(rel && !isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+sep),'删除回执越出工作区。');
    let node=base;
    for (const component of rel.split(sep)) {
      node=join(node,component);
      const stat=lstatSync(node,{throwIfNoEntry:false});
      if(!stat)break;
      need(!stat.isSymbolicLink() && node!==path,'删除回执已变化：'+entry.path);
    }
  }
  if (includeChannelInputs) {
    const hashes=new Map();
    for (const channel of evidence.channels?.receipts??[]) for (const artifact of channel.artifacts)
      for (const input of artifact.inputs??[]) {
        if(!hashes.has(input.path))hashes.set(input.path,hashFile(existingDeliveryPath(base,input.path)));
        need(hashes.get(input.path)===input.sha256,'上游素材版本不符，请核对原单：'+input.path);
      }
  }
}
function requireCompleteDelivery(flow) {
  const {evidence,plan}=flow;
  need(!evidence.interrupted,'执行中断，需核对原工单后完成交付。');
  need(!evidence.missing?.length && !evidence.remaining?.length && !evidence.incomplete?.length,
    '执行回执仍有缺项，请 Claude 对照缺项给出整改意见。');
  need((plan?.files??[]).every(path=>evidence.files.some(file=>file.path===path)) &&
    (plan?.removeFiles??[]).every(path=>evidence.removed?.some(file=>file.path===path)) &&
    (plan?.removeEmptyDirs??[]).every(path=>evidence.removedDirs?.some(dir=>dir.path===path && dir.absentAfter)) &&
    (plan?.directoryCreates??[]).every(path=>evidence.createdDirs?.includes(path)) &&
    (plan?.directoryRenames??[]).every(row=>evidence.renamedDirs?.some(entry=>entry.from===row.from && entry.to===row.to && entry.sourceAbsentAfter===true && entry.targetPresentAfter===true)),
    '规划中的交付或目录操作缺少对应回执。');
  need(!plan?.requiresCommands || evidence.commands?.some(command=>Number.isSafeInteger(command.exitCode)),
    '规划要求实际运行检查，执行回执中缺少命令退出码。');
  need((plan?.checks??[]).every((check,index)=>{
    const result=evidence.checks?.[index];
    return result?.label===check.label && result.status==='passed' && result.exitCode===(check.expectedExitCode??0);
  }),'逐项命令回执尚未满足规划。');
}
function emptyExecution(plan,evidence) {
  const files=plan.files??[],removals=plan.removeFiles??[],checks=plan.checks??[],directoryCreates=plan.directoryCreates??[],directoryRenames=plan.directoryRenames??[];
  if (!files.length && !removals.length && !plan.removeEmptyDirs?.length && !directoryCreates.length && !directoryRenames.length && !plan.requiresCommands && !checks.length) return false;
  if (evidence.files.some(file=>files.includes(file.path)) ||
      evidence.removed?.some(file=>removals.includes(file.path)) || evidence.removedDirs?.length || evidence.createdDirs?.length || evidence.renamedDirs?.length) return false;
  return !evidence.commands?.length && !evidence.checks?.some(row=>['passed','failed','exit_unknown'].includes(row.status));
}
// Scope is the built-in end-to-end narrated clip plan, not a free-text guess or
// every tool named "audio". Existing completed executions are handled downstream.
const fullNarrationChannels=['local-script-narration','local-poster-narration'];
function holdsForNarrationSample(plan) {
  return Array.isArray(plan?.channels) && fullNarrationChannels.every(id=>plan.channels.includes(id));
}
const waitingFinal='awaiting_final_owner', rejectedFinal='final_owner_rejected';
const contractFrame=t=>t.frames?.findLast(f=>f.run_id===t.id && (f.op==='new'||f.op==='revise'));
const audioReason=a=>a.status==='invalid_binding'?'本版旁白登记不完整，请核对原单。':
  '第 '+a.generation+' 版旁白已登记，尚无可核实的独立听审结论。';
const currentFinalReview=(t,flow,gate)=>!gate || (flow.reviewRevision?
  flow.reviewRevision===gate.revision:contractFrame(t)?.op!=='revise');
const unverifiedReview='当前版本缺少独立原生审核回执，应先核对审核身份，无需本人重复确认。';
const staleFinal='原工单已修订，旧交付与审核仅保留为历史记录。';
// A reviewed flow belongs to the contract at review time, not the current card.
const supersededReview=(flow,revision)=>Boolean(flow.review&&revision?.op==='revise'&&flow.reviewRevision!==revision.hash);
const finalPhases=new Set(['approved','reported',waitingFinal,rejectedFinal]);
const finalPhase=gate=>gate?.status==='rejected'?rejectedFinal:gate?.status==='waiting'?waitingFinal:'approved';
// The built-in CLI rebuild stamps a matching source frame. At this cut the
// closed role can be read from the journal without fabricating a role-flow write.
function rebuiltGoalCloseout(t,flow,gate){
  if(flow.phase!==waitingFinal||gate?.status!=='accepted'||!t.goal.panel?.draftOrigin||
     t.goal.panel.parentId||t.goal.panel.followRoot||t.state.status!=='done')return false;
  const frame=t.frames.at(-1),v=frame?.payload,w=v?.goalCloseout;
  if(frame?.op!=='verdict'||v.status!=='done'||!w||t.state.source_seq!==frame.seq||t.state.source_hash!==frame.hash)return false;
  const request=t.frames.findLast(f=>f.op==='creative_final_request');
  const answer=t.frames.find(f=>f.hash===w.answerHash&&f.op==='creative_final_answer'&&f.payload.requestId===request?.payload.id);
  const builder=t.frames.find(f=>f.hash===w.builderHash&&f.op==='recv'&&f.payload.from==='builder'&&f.payload.message_id===v.builder_receipt);
  const guardian=t.frames.find(f=>f.hash===w.guardianHash&&f.op==='recv'&&f.payload.from==='guardian'&&f.payload.message_id===v.guardian_receipt);
  return Boolean(request&&ownerCloseoutKey({...request.payload,requestId:request.payload.id})===w.strategyKey&&
    request.payload.binding===gate.binding&&request.payload.revision===gate.revision&&request.payload.reviewId===gate.reviewId&&
    answer?.payload.decision==='accepted'&&builder&&guardian?.payload.kind==='ack'&&v.selected===guardian.payload.message_id&&
    guardian.payload.provenance?.mode==='goal-host'&&guardian.payload.provenance?.objectiveId===w.objectiveId&&guardian.payload.provenance?.contractDigest===w.contractDigest&&
    builder.seq<guardian.seq&&guardian.seq<request.seq&&request.seq<answer.seq&&answer.seq<frame.seq);
}
const finalReason=phase=>phase===waitingFinal?'完整成品已获独立审核通过意见，仍待本人在原主聊验收。':
  phase===rejectedFinal?'本人已退回这版成品，原单保留，不能作为最终交付。':'';

// This marker belongs only to an already-issued, plain file-writing stage with no saved receipt.
function needsWriterReadback(flow){
  const p=flow.plan;
  return flow.writerStarted===true&&flow.stage==='execute'&&!flow.evidence&&!flow.partialReceipt&&!flow.emptyReceipt&&
    Array.isArray(p?.files)&&p.files.length>0&&!p.channels?.length&&!p.removeFiles?.length&&
    !p.removeEmptyDirs?.length&&!p.directoryCreates?.length&&!p.directoryRenames?.length;
}

export const reviewSourceResumeCommand=ticketId=>'接续工单 '+ticketId;
// Planning itself has no ledger dispatch, so lack of dispatch alone is not
// proof. Its assigned stage is saved before a planner can receive any work.
function untouchedReviewSourceHold(t,flow){
  const panel=t.goal.panel, first=t.frames?.[0];
  return Boolean(panel.reviewSop&&panel.reviewSopOrigin&&t.frames.length===1&&first?.run_id===t.id&&
    first.op==='new'&&flow.id===t.id&&flow.phase==='blocked'&&flow.reviewHold==='basis-stale'&&flow.retryable===false&&
    flow.stage==null&&!flow.plan&&!flow.evidence&&!flow.review&&!flow.writerStarted&&!flow.partialReceipt&&
    !flow.emptyReceipt&&!flow.staleContextReceipt&&!flow.childId&&!flow.parentId&&!flow.report);
}
function view(t,stop,verifyRebuiltCloseout=false) {
  const flow=state(t);
  const commandHeld=Boolean(t.ledgerProjectionPending ||
    t.engineRoot && !['reported','stale',rejectedFinal].includes(flow.phase) && unitedCommandHeld(t.engineRoot));
  const audition=commandHeld?null:narrationCandidateView(t.frames,t.id);
  if(audition) {
    // The text-worker flow (including its old decline/approve and report code) is historical.
    // Project the audio hold without overwriting those records, and never start a child rework.
    return {id:t.id,workflow:roleVersion,phase:stop?'paused':'blocked',reason:stop?.reason||audioReason(audition),
      parentId:flow.parentId??null,childId:null,updatedAt:stop?.at??t.frames?.findLast(f=>f.hash===audition.revision)?.at??null,
      stage:'review',plan:flow.plan??null,evidence:null,review:null,report:null,corrections:[],receipt:null,
      canRetry:false,reportCode:null,audition};
  }
  const revision=contractFrame(t);
  if(!commandHeld&&supersededReview(flow,revision)){
    return {id:t.id,workflow:roleVersion,phase:stop?'paused':'stale',reason:stop?.reason||staleFinal,
      revisionStale:true,parentId:flow.parentId??null,childId:flow.childId??null,updatedAt:stop?.at??revision.at??null,
      stage:null,plan:null,evidence:null,review:null,report:null,corrections:[],receipt:null,canRetry:false,reportCode:null};
  }
  let phase=stop?'paused':flow.phase, reason=stop?.reason||flow.reason||'',closingAccepted=false;
  // Old approved/reported cache entries are not owner signatures. Project the current ledger
  // over them as well; a newly accepted vote is not a done verdict until journaling succeeds.
  if(!stop && !commandHeld && finalPhases.has(phase) && flow.review?.decision==='approved'){
    const gate=finalOwnerGate(t,flow);
    if(!currentFinalReview(t,flow,gate)){phase='stale';reason=staleFinal;}
    else if(gate?.reason==='creative_reviewer_identity_unverified'){phase='blocked';reason=unverifiedReview;}
    else if(gate && gate.status!=='accepted'){phase=finalPhase(gate);reason=finalReason(phase);}
    else if(gate?.status==='accepted'&&phase===waitingFinal){
      if(verifyRebuiltCloseout&&rebuiltGoalCloseout(t,flow,gate)){phase='approved';reason='';}
      else closingAccepted=true;
    }
  }
  // Falling back to a ready cache after a committed goal verdict must not
  // authorize another dispatch, even when the role receipt is missing.
  if(!stop&&!commandHeld&&phase==='ready'&&t.state?.status==='done'&&
    t.frames.some(f=>f.op==='verdict'&&f.payload.status==='done'&&f.payload.goalCloseout)){
    phase='blocked';reason='原工单已结案，须核对角色回执后才能完成终验。';
  }
  const lease=(!commandHeld&&(closingAccepted||['ready','interrupted','blocked','paused','awaiting_user',...pending].includes(phase))?roleLeaseState(t):null);
  const unknown=commandHeld||lease==='unknown'||lease==='absent'&&active.has(t.dir);
  // A valid host lease beside an older actionable cache is not permission to dispatch.
  // It attests only host ownership, not a running native writer or a finished delivery.
  const occupied=lease==='live'&&(closingAccepted||['ready','blocked','interrupted','paused'].includes(phase));
  const leaseHold=unknown?'unverified':occupied?'occupied':null;
  if(leaseHold){
    const paused=phase==='paused';phase=paused?'paused':closingAccepted?waitingFinal:'blocked';
    reason=(paused?(stop?.reason||'工单已暂停。')+' ':'')+(commandHeld?'账本写入状态待核对；不重新派单。':unknown?'工单写权无法核实，请先核对原执行记录。':'本单已有执行者持有写权，等待原执行者交回。');
  } else if (pending.includes(phase) && !active.has(t.dir) && ['absent','dead'].includes(lease)) {
    phase='interrupted'; reason='上次运行中断，请核对执行回执后接续。';
  }
  const reviewHold=t.goal.panel?.reviewSop&&['blocked','paused'].includes(phase)&&
    ['outcome-unknown','basis-stale'].includes(flow.reviewHold)?flow.reviewHold:null;
  const reviewSourceResume=!stop&&!leaseHold&&phase==='blocked'&&untouchedReviewSourceHold(t,flow);
  if(reviewSourceResume)reason+=' 恢复原文件后，在原聊天发送「'+reviewSourceResumeCommand(t.id)+'」。';
  const review=reviewHold?null:flow.review??null;
  return {id:t.id,workflow:roleVersion,phase,reason,...(leaseHold?{leaseHold}:{}),...(commandHeld?{commandHeld:true}:{}),
    ...(flow.memberFailures?{memberFailures:flow.memberFailures}:{}),...(flow.provider?{provider:flow.provider}:{}),
    ...(needsWriterReadback(flow)&&['interrupted','paused','blocked'].includes(phase)?{nativeReadbackOnly:true}:{}),parentId:flow.parentId??null,childId:flow.childId??null,
    updatedAt:stop?.at??flow.updatedAt??t.goal.created_at??null,
    ...(closingAccepted?{closeoutPending:true}:{}),
    ...(flow.earlyNarrationReview ? {earlyNarrationReview:flow.earlyNarrationReview} : {}),
    ...(reviewHold?{reviewHold}:{}),
    ...(reviewSourceResume?{reviewSourceResume:true}:{}),
    stage:flow.stage??null, plan:flow.plan??null, evidence:flow.evidence??flow.partialReceipt??flow.emptyReceipt??null, review,
    report:phase==='reported'?(flow.report??null):null, corrections:flow.corrections??[],receipt:review?.runId??flow.evidence?.runId??flow.partialReceipt?.runId??flow.emptyReceipt?.runId??null,
    canRetry:!reviewHold && !leaseHold && reason!==unverifiedReview && (phase==='blocked' && flow.retryable===true || phase==='interrupted' || phase==='paused' && !active.has(t.dir) && ['absent','dead'].includes(lease)),
    reportCode:['approved','reported'].includes(phase)&&flow.review?.decision==='approved'?reportCode(flow):null};
}
export function roleView(t,{verifyRebuiltCloseout=false}={}) { return view(t,read(pausePath(t),null),verifyRebuiltCloseout); }
function checkedReview(t,cwd,{includeChannelInputs=false,verifyFinalInputs=false,metadataOnly=false}={}) {
  const audition=narrationCandidateView(t.frames,t.id);
  if(audition)throw Object.assign(Error(audioReason(audition)),{code:'NARRATION_REVIEW_PENDING'});
  const flow=state(t);
  need(!ticketPaused(t) && finalPhases.has(flow.phase) && flow.review?.decision==='approved'
    && flow.review.binding===flow.evidence?.digest,'此工单还没有取得 Claude 对当前交付的通过意见。');
  const gate=finalOwnerGate(t,flow);
  if(supersededReview(flow,contractFrame(t))||!currentFinalReview(t,flow,gate))
    throw Object.assign(Error(staleFinal),{code:'CREATIVE_FINAL_ACCEPTANCE_REQUIRED'});
  if(metadataOnly)checkDeliveryEnvelope(flow.evidence);
  else checkDelivery(cwd,flow.evidence,{includeChannelInputs:includeChannelInputs||verifyFinalInputs&&Boolean(gate)});
  requireCompleteDelivery(flow);
  if(gate?.reason==='creative_reviewer_identity_unverified')throw Object.assign(Error(unverifiedReview),{code:'CREATIVE_REVIEW_IDENTITY_UNVERIFIED'});
  return {flow,gate};
}

// This is a local read-only preview of the independent review's exact scope. It is
// intentionally not an approvedDelivery and carries no report code or execution receipt.
export function reviewedFinalPreview(t,cwd) {
  // This check also runs under the ledger lock before a new owner decision is recorded.
  const {flow,gate}=checkedReview(t,cwd,{includeChannelInputs:true});
  need(gate,'此工单无需创作成品确认。');
  return {runId:t.id,phase:finalPhase(gate),binding:gate.binding,revision:gate.revision,reviewId:gate.reviewId,
    files:flow.evidence.files.map(({path,sha256})=>({path,sha256}))};
}
function approved(t,cwd,{verifyFinalInputs=false,metadataOnly=false}={}) {
  const {flow,gate}=checkedReview(t,cwd,{verifyFinalInputs,metadataOnly});
  if(gate && gate.status!=='accepted')throw Object.assign(Error('当前成品尚未获本人在原主聊天确认满意。'),{code:'CREATIVE_FINAL_ACCEPTANCE_REQUIRED'});
  need(['approved','reported'].includes(flow.phase)||verifyFinalInputs&&rebuiltGoalCloseout(t,flow,gate)&&!unitedCommandHeld(t.engineRoot),
    '本人已确认，尚待原单提交终验。');
  return {code:reportCode(flow),goal:t.title,acceptance:t.goal.acceptance,delivery:flow.evidence,review:flow.review};
}
export function approvedDelivery(t,cwd,{verifyFinalInputs=false}={}) {
  return approved(t,cwd,{verifyFinalInputs});
}
// Read-only authorization for a single file preview; the caller must verify the exact bytes.
export function approvedDeliveryMetadata(t) {
  return approved(t,null,{metadataOnly:true});
}
export function markReported(t,cwd,message) {
  const flow=state(t);
  if (flow.phase!=='approved' || ticketPaused(t)) return;
  const report=approvedDelivery(t,cwd);
  // The exact receipt token must be present; surrounding Chinese or Markdown
  // punctuation is normal, but a longer identifier belongs to no such report.
  const codes=message.text.match(/(?<![a-z0-9_-])YS-[A-F0-9]{8}-[A-F0-9]{6}(?![a-z0-9_-])/giu);
  if (!codes?.includes(report.code)) return;
  save(t,{...flow,phase:'reported',report:{seq:message.seq,turn:message.turn,code:report.code,at:now()}});
  return {runId:t.id,phase:'reported',projectRoot:t.projectRoot??null,report};
}
export function linkChild(t,id) {
  need(!narrationCandidateView(t.frames,t.id),'旁白已按原单登记，不能按旧意见新建整改工单。');
  const flow=state(t);
  need(!ticketPaused(t) && flow.phase==='changes_requested' && flow.review?.decision==='changes_requested','只有 Claude 已退回的工单可以重开。');
  need(!flow.childId || flow.childId===id,'此审核已有关联的整改工单。');
  if (!flow.childId) save(t,{...flow,childId:id});
}
export function setCorrections(t,parent) {
  const flow=state(t);
  need(t.goal.panel.parentId===parent.id && parent.review?.runId===t.goal.panel.reviewId,'整改工单与原审核意见不匹配。');
  if (flow.phase==='ready' && !flow.corrections) save(t,{...flow,corrections:[parent.review.summary,...parent.review.issues]});
}

export async function runRoleFlow(t,agent,workers,{signal,retry=false,journal,humanChoice,closeoutOnly=false,reviewSourceResume}={}) {
  signal?.throwIfAborted();
  if(narrationCandidateView(t.frames,t.id))return roleView(t);
  const stopped=read(pausePath(t),null);
  const resumingPause=Boolean(stopped && retry);
  if (stopped && (!retry || locked(t))) return roleView(t);
  const previous=view(t,null);
  if(previous.commandHeld||previous.revisionStale)return resumingPause?roleView(t):previous;
  const initial=state(t);
  const decision=initial.review?.decision==='approved'?finalOwnerGate(t,initial)?.status:null;
  const signing=decision==='accepted' && initial.phase===waitingFinal;
  if(closeoutOnly&&(!signing||stopped))return roleView(t);
  if(signing&&previous.leaseHold)return resumingPause?roleView(t):previous;
  if(signing)need(initial.plan&&initial.evidence&&initial.review,'原结案工序回执不完整，未重新派工。');
  // Waiting is terminal for automated execution (never ask a worker twice).
  // A verified vote resumes only the existing review's final journal commit.
  const settled=!signing && (['reported','approved','changes_requested','stale',rejectedFinal].includes(previous.phase) ||
    previous.phase===waitingFinal && decision!=='accepted');
  const restoreReview=retry&&!stopped&&previous.reviewSourceResume&&typeof reviewSourceResume==='function';
  const held=pending.includes(previous.phase) || (['blocked','interrupted'].includes(previous.phase) && !retry) ||
    previous.phase==='blocked' && !previous.canRetry && !restoreReview;
  if (!resumingPause && (settled || held)) return previous;
  if (active.has(t.dir)) return roleView(t);
  const lease=claimRoleLease(t,retry===true && (previous.phase==='interrupted'||resumingPause||signing));
  if (!lease) return roleView(t);
  const {release}=lease;
  // An explicit resume retires only the pause we observed, after the former
  // worker has released ownership. Keep its record for recovery/audit.
  if (resumingPause) {
    let continuing=false;
    try {
      if (JSON.stringify(read(pausePath(t),null))!==JSON.stringify(stopped)) return roleView(t);
      renameSync(pausePath(t),join(t.dir,'resumed-pause-'+randomUUID()+'.json'));
      if (settled || held) return roleView(t);
      continuing=true;
    } finally { if (!continuing) release(); }
  }
  // Transport deadlines and cancelled chats interrupt an invocation; only the
  // explicit pause action creates an owner pause marker.
  const tracked=trackRoleInvocation(t,lease,signal);
  if(!tracked){release();return roleView(t);}
  const {controller}=tracked;
  let flow,cwd,workspaceUnavailable=false,checkingRestoredReview=restoreReview;
  const selected=t.goal.panel.reviewSop;
  // Host-owned live read, not a field the member may self-certify. Keep only
  // provenance for stale returns; never expose their text as approved work.
  let staleContextReceipt;
  const staleReviewSop=receipt=>{
    if(receipt)staleContextReceipt={stage:'review',runId:receipt.runId,sessionId:receipt.sessionId,reviewSopSHA256:receipt.reviewSopSHA256};
    return Object.assign(Error('本次审核所用 SOP 已变更或无法核实；保留原工单，不重新派发或沿用放行。'),
      {code:'REVIEW_SOP_STALE',retryable:false});
  };
  async function readSelectedReview(receipt){
    try{
      const builtin=workers?.reviewSopDigest?.(),sop=reviewSopFor(builtin,selected);
      const value=await workers?.readReviewSop?.(agent,cwd,selected,controller.signal);
      controller.signal.throwIfAborted();
      const {text,...reference}=value??{};
      need(canonical(reference)===canonical(selected)&&typeof text==='string'&&text.trim()&&
        Buffer.byteLength(text,'utf8')<=4096&&!text.includes('\0')&&hash(text)===selected.excerptSha256,'审核选段与原单不一致。');
      return {builtin,sha256:sop.sha256,excerpt:{...reference,text}};
    }catch{
      controller.signal.throwIfAborted();
      throw staleReviewSop(receipt);
    }
  }
  function currentContext(receipt,stage,sop){
    if(!receipt)return;
    if(stage==='review' && (sop!==undefined || receipt.reviewInputBinding!==undefined)){
      const expected=sop??workers?.reviewSopDigest?.();
      if(typeof expected!=='string'||expected!==receipt.reviewSopSHA256 ||
        hash(JSON.stringify({schema:'review-input-v1',delivery:receipt.binding,reviewSopSHA256:receipt.reviewSopSHA256}))!==receipt.reviewInputBinding)
        throw staleReviewSop(receipt);
    }
    if(!Object.hasOwn(receipt,'roleContextRev')&&!Object.hasOwn(flow.plan??{},'roleContextRev'))return; // legacy path
    try{
      need(receipt.roleContextRev===1 && workers?.assertCurrentContext?.(agent,cwd,receipt)===true,'当前宿主无法核实该工序的输入版本。');
      if(stage!=='plan'&&flow.plan?.roleContextRev===1)
        need(flow.plan.decisionVersion===receipt.decisionVersion&&sameOrAbsentRules(flow.plan.sharedRules,receipt.sharedRules),'成员回执没有绑定原规划采用的依据。');
    }catch{
      staleContextReceipt={stage,runId:receipt.runId,sessionId:receipt.sessionId,decisionVersion:receipt.decisionVersion??null,rulesDigest:receipt.sharedRules?.digest??null};
      throw Object.assign(Error('工序依据已变化或不可核实，旧回执仅供对账。请核对本单采用的项目决定和规则后重新规划。'),{code:'ROLE_CONTEXT_STALE',retryable:false});
    }
  }
  const parkNarration=()=>{
    if(flow.evidence || !holdsForNarrationSample(flow.plan))return false;
    // The current host can receive a WAV but has no trusted same-version
    // short-sample listening issuer. In particular, text from the planner,
    // a decode receipt or a post-production approval may not authorize this dispatch.
    // An already issued operation remains available for reconciliation, never another dispatch.
    const issued=flow.writerStarted===true;
    save(t,{...flow,stage:'execute',phase:'blocked',retryable:false,earlyNarrationReview:issued?'reconcile_prior_writer':'pending',
      reason:issued?'已有整段制作派单记录，保留原回执待对账；缺少本版短样听审，不再派发。':
        '本版旁白短样尚未取得可信独立听审；未派发整段配音或合成。'});
    return true;
  };
  let checkedReviewSop,freshWriterMarker=false;
  // Returning a normal timeout/partial result must sample the ticket after releasing our own lease.
  advance: try {
    flow=state(t);
    if(restoreReview&&(!untouchedReviewSourceHold(t,flow)||!reviewSourceResume()))break advance;
    if(signing)need(flow.plan&&flow.evidence&&flow.review,'原结案工序回执不完整，未重新派工。');
    if (ticketPaused(t)) controller.abort(Error('用户已停止此工单。'));
    controller.signal.throwIfAborted();
    if (!lease.current())return roleView(t);
    // The project can detach between routing and the writer taking this lease.
    try{cwd=taskWorkspace(t.projectRoot,agent.session.header.cwd);}
    catch(e){workspaceUnavailable=true;throw e;}
    if(selected!==undefined){
      if(contractFrame(t)?.op!=='new'||t.goal.panel.parentId||t.goal.panel.followRoot||t.goal.panel.draftOrigin||
         t.goal.panel.modules?.length||requiresFinalOwner(t,flow))
        throw Object.assign(Error('外置审核选段只支持未修订的普通原工单；没有派发审核。'),{retryable:false});
      if(!flow.evidence)await readSelectedReview();
      if(restoreReview){
        // Recheck the original ledger and the same live user event after I/O.
        if(!lease.current()||ticketPaused(t)||!reviewSourceResume())break advance;
        const {reviewHold:_cleared,...ready}=flow;
        flow={...ready,phase:'ready',reason:null};
        checkingRestoredReview=false;
      }
    }
    if (parkNarration()) break advance;
    if (!workers && !flow.review) throw Error('请在云舒启用编码协作并连接 Claude Code 和 Codex。');
    // Preflight is purely local. A missing channel does not spend another worker's run.
    if (!flow.review) workers.preflight(flow.evidence?'review':null);
    for (const stage of signing?[]:['plan','execute','review']) {
      if(!lease.current())return roleView(t);
      if (stage==='plan' && flow.plan || stage==='execute' && flow.evidence || stage==='review' && flow.review) continue;
      if(stage==='execute' && parkNarration()) break advance;
      if(stage==='execute'||stage==='review')currentContext(flow.plan,'plan');
      if(stage==='review')currentContext(flow.evidence,'execute');
      if (stage==='execute') journal.assignWriter(flow);
      let sop,external;
      if(stage==='review'){
        const creative=requiresFinalOwner(t,flow);
        if(selected!==undefined){
          if(creative)throw Object.assign(Error('这份交付需要本人成品验收，当前不支持外置审核选段；没有派发审核。'),{retryable:false});
          external=await readSelectedReview();
          if(!lease.current())return roleView(t);
        }
        sop=external?.sha256??workers.reviewSopDigest?.();
        // Do not start an independent review when the delivery already has stale inputs.
        checkDelivery(cwd,flow.evidence,{includeChannelInputs:true});
        if(external)journal.assignReviewer(flow,external.builtin,selected);
        else journal.assignReviewer(flow,sop??null);
      }
      if (ticketPaused(t)) controller.abort(Error('用户已停止此工单。'));
      controller.signal.throwIfAborted();
      const recovering = stage==='execute' && flow.writerStarted===true;
      const readbackOnly=recovering&&needsWriterReadback(flow);
      freshWriterMarker=stage==='execute'&&!recovering;
      const {memberFailures:_previousFailures,provider:_previousProvider,...currentFlow}=flow;
      flow=save(t,{...currentFlow,stage,phase:stages[stage],reason:null,retryable:false,...(stage==='execute'?{writerStarted:true}:{})});
      const input={...flow,...(sop?{reviewSopSHA256:sop}:{}),...(external?{reviewSopExcerpt:external.excerpt}:{}),...(stage==='plan'&&humanChoice?{humanDecisionEnabled:!humanChoice.selected,userChoice:humanChoice.selected}:{}),id:t.id,goal:t.title,target:t.target,projectRoot:cwd,acceptance:t.goal.acceptance,modules:t.goal.panel.modules??[],creativeReviewRequired:stage==='review'&&requiresFinalOwner(t,flow),recovering,resumeRequested:retry,...(readbackOnly?{nativeReadbackOnly:true}:{})};
      if(!lease.current())return roleView(t);
      if(stage==='plan' && t.goal.panel.planningReference){
        if(contractFrame(t)?.op!=='new'||taskWorkspace(null,agent.session.header.cwd)!==cwd)
          throw Object.assign(Error('原规划引用与当前工单或项目不符。'),{retryable:false});
        input.planningMaterial=rereadPlanningSource(agent.session,t.goal.panel.planningReference);
      }
      const run=x=>workers.run(agent,stage,x,controller.signal);
      const receipt=input.creativeReviewRequired&&journal.reviewWithWitness?
        await journal.reviewWithWitness(input,()=>lease.current()&&!controller.signal.aborted&&!ticketPaused(t),run):await run(input);
      // Native operations cross the asynchronous boundary. A late success or
      // failure must not write projections, journal a review, or clear a successor.
      if(!lease.current())return roleView(t);
      controller.signal.throwIfAborted();
      if (ticketPaused(t)) break advance;
      need(receipt?.runId && receipt.sessionId && ['claude','codex'].includes(receipt.adapter??receipt.provider),'执行器身份或原生回执缺失。');
      if(sop && (receipt.reviewSopSHA256!==sop || !receipt.reviewInputBinding))
        throw Object.assign(Error('审核未交回原派单指定的 SOP 依据。'),{retryable:false});
      if(external){
        checkedReviewSop=await readSelectedReview(receipt);
        if(!lease.current())return roleView(t);
        controller.signal.throwIfAborted();
        if(ticketPaused(t))break advance;
      }
      currentContext(receipt,stage,checkedReviewSop?.sha256);
      if(stage==='plan' && input.planningMaterial){
        const current=rereadPlanningSource(agent.session,t.goal.panel.planningReference);
        need(receipt.planningLineSHA256===current.lineSHA256,'规划回执未绑定本单已发送的参考资料。');
      }
      if(stage==='plan' && receipt.choice){
        need(humanChoice && !humanChoice.selected,'当前工单不接受再次发问。');
        const choice=humanChoice.open(receipt);
        save(t,{...flow,phase:'awaiting_user',reason:'规划需要用户在原主聊天选择。'});
        return {...roleView(t),choice};
      }
      if (stage==='plan') {
        need(Array.isArray(receipt.steps) && receipt.steps.length && Array.isArray(receipt.files),'规划回执缺少步骤或交付范围。');
        need(!receipt.sharedRules || (typeof receipt.sharedRules.digest === 'string' && receipt.sharedRules.version), '规划回执缺少共享个人规则绑定。');
        flow=save(t,{...flow,plan:receipt});
      } else if (stage==='execute') {
        checkDelivery(cwd,receipt);
        need(sameOrAbsentRules(flow.plan?.sharedRules, receipt.sharedRules), '执行回执使用了与规划不同的共享个人规则。');
        if (receipt.interrupted==='timeout') {
          const reason=receipt.timeoutKind==='inactivity'?'Codex 长时间没有发出执行事件，已停止':
            receipt.timeoutKind==='deadline'?'Codex 达到本次最长执行时间，已停止':'Codex 超时停止';
          const checks=receipt.checks?.filter(r=>Number.isSafeInteger(r.exitCode)).length??0;
          const next=receipt.canContinue?'可接续本单。':'本单执行预算已到上限或用量待核对。';
          save(t,{...flow,phase:'blocked',retryable:receipt.canContinue===true,partialReceipt:receipt,emptyReceipt:null,
            reason:reason+'。已记录 '+receipt.changedFiles.length+' 个文件变动、'+checks+' 项计划检查的退出码。'+next});
          break advance;
        }
        if (emptyExecution(flow.plan,receipt)) {
          save(t,{...flow,phase:'blocked',retryable:true,emptyReceipt:receipt,
            reason:'Codex 已返回，执行尚未完成。'+(receipt.incomplete?.join(' ')||'没有观察到本单要求的文件变动或检查。')+' 可查看执行器原始答复。'});
          break advance;
        }
        flow=save(t,{...flow,evidence:receipt,emptyReceipt:null,partialReceipt:null});
      } else {
        need(receipt.sessionId!==flow.plan.sessionId && receipt.sessionId!==flow.evidence.sessionId && receipt.binding===flow.evidence.digest &&
          ['approved','changes_requested'].includes(receipt.decision),'审核回执与当前交付不一致。');
        need(sameOrAbsentRules(flow.plan?.sharedRules, receipt.sharedRules), '审核回执使用了与规划不同的共享个人规则。');
        checkDelivery(cwd,flow.evidence);
        if(receipt.decision==='approved')requireCompleteDelivery(flow);
        flow=save(t,{...flow,review:receipt,reviewRevision:contractFrame(t)?.hash??null});
      }
    }
    // A resumed closing step can reuse the cached verdict without invoking the reviewer again.
    const gate=flow.review.decision==='approved'?finalOwnerGate(t,flow):null;
    need(currentFinalReview(t,flow,gate),staleFinal);
    if(selected!==undefined&&!checkedReviewSop)checkedReviewSop=await readSelectedReview(flow.review);
    currentContext(flow.plan,'plan');currentContext(flow.evidence,'execute');currentContext(flow.review,'review',checkedReviewSop?.sha256);
    if(!lease.current())return roleView(t);
    controller.signal.throwIfAborted();
    if(ticketPaused(t))break advance;
    // The selected SOP read can await I/O. Recheck the actual delivery and its upstream bytes after it.
    checkDelivery(cwd,flow.evidence,{includeChannelInputs:flow.review.decision==='approved'});
    if(checkedReviewSop)journal.finishReview(flow,checkedReviewSop.builtin,selected);
    else journal.finishReview(flow);
    const phase=flow.review.decision==='approved'?finalPhase(gate):flow.review.decision;
    flow=save(t,{...flow,phase,reason:finalReason(phase)||null});
  } catch(e) {
    if(!flow)throw e;
    if (!checkingRestoredReview && lease.current() && !ticketPaused(t)) {
      const interrupted=signal?.aborted===true;
      const reviewHold=!interrupted&&selected!==undefined&&e?.retryable===false?
        e.code==='REVIEW_SOP_OUTCOME_UNKNOWN'?'outcome-unknown':e.code==='REVIEW_SOP_STALE'?'basis-stale':null:null;
      const memberFailures=!interrupted&&Array.isArray(e?.fallbackFailures)?e.fallbackFailures:null;
      const reason=interrupted?'主聊天调用已中断。原工单与已有回执已保留，可显式接续本单。':
        workspaceUnavailable?'原项目工作区暂不可用，请核对后接续本单。':
        memberFailures?e.message.slice(0,2000):workers?.explain?.(e)??String(e.message||e).slice(0,300);
      // This refusal is emitted before booking a native call. Never clear a
      // writer marker inherited from an earlier attempt with an unknown result.
      const refusedNewWriter=!interrupted&&freshWriterMarker&&
        (e?.code===followPredecessorChanged||e?.cause?.code===followPredecessorChanged);
      // A committed owner vote survives an interrupted closeout. Keep the
      // already-reviewed tail eligible for readback; never reopen a worker stage.
      const {memberFailures:_previousFailures,provider:_previousProvider,...currentFlow}=flow;
      save(t,{...currentFlow,phase:signing?waitingFinal:'blocked',reason,
        ...(memberFailures?{memberFailures}:{}),
        ...(typeof e?.provider==='string'?{provider:e.provider}:{}),...(refusedNewWriter?{writerStarted:false}:{}),
        ...(reviewHold?{reviewHold}:{}),...(staleContextReceipt?{staleContextReceipt}:{}),retryable:interrupted || e?.retryable!==false});
    }
  } finally {
    tracked.end();release();
  }
  return roleView(t);
}
