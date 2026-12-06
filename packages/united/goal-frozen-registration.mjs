// Registered local capability, not a generic "free" callback. The worker receives hashes only.
import {digestRequest} from './task-engine/bin/ledger-v2.mjs';
import {narrationCandidateView,archivedRegistrationCapability} from './narration-revision.mjs';
const hex=s=>typeof s==='string'&&/^[0-9a-f]{64}$/u.test(s);
export function heldReservation(state){
 const op=state?.operation,r=state?.reservation;
 return !!op&&op.ownerEpoch===state.ownerEpoch&&r?.operationId===op.id&&
  ((state.status==='waiting_external'&&state.wait?.reason==='OPERATION_OUTCOME_UNKNOWN'&&op.status==='unknown')||
   (state.status==='waiting_usage_reconciliation'&&state.wait?.reason==='USAGE_UNKNOWN'&&op.status==='usage_unknown'))&&
  [r.modelCalls,r.tokens,r.costUsd].some(n=>Number.isFinite(n)&&n>0);
}
// Linear in ledger frames; no provider, file, media decoder, registry lookup or executable path in packet.
export function prepareFrozenRegistration(ledger,{contract,state}){
 if(!heldReservation(state))return null;
 const own=ledger.framesOf(contract.source.rootRunId),row=own.findLast(f=>['new','revise','narration_candidate_registered'].includes(f.op));
 if(row?.op!=='narration_candidate_registered')return null;
 const view=narrationCandidateView(own,contract.source.rootRunId);if(view?.status!=='registered_unreviewed')return null;
 const c=row.payload.candidate,op=state.operation,base=own.find(f=>f.hash===c.baseRevision);
 const prepared=ledger.framesOf(contract.objectiveId).findLast(f=>f.op==='goal_run'&&f.payload.contractDigest===contract.contractDigest&&
  f.payload.event?.type==='operation_prepared'&&f.payload.event.operationId===op.id&&f.payload.ownerEpoch===op.ownerEpoch);
 if(!prepared||row.seq>=prepared.seq||[c.originalBuilderFrame,c.originalGuardianFrame].some(x=>!hex(x)))return null;
 const builder=own.find(f=>f.hash===c.originalBuilderFrame),guardian=own.find(f=>f.hash===c.originalGuardianFrame);
 if(builder?.op!=='recv'||builder.payload.from!=='builder'||builder.payload.kind!=='finding'||guardian?.op!=='recv'||
    guardian.payload.from!=='guardian'||guardian.payload.kind!=='decline'||guardian.hash!==row.prev_hash||!base||base.seq>=builder.seq||builder.seq>=guardian.seq)return null;
 for(const f of [builder,guardian]){
   const prior=own.findLast(d=>d.op==='dispatch'&&d.seq<f.seq&&d.payload.part===f.payload.from);
   if(!f.payload.parent_id||!prior||prior.seq<=base.seq||prior.payload.message_id!==f.payload.parent_id)return null;
 }
 const refs=builder.payload.evidence;
 if(!Array.isArray(refs)||refs.length>64||!hex(c.preserveVideoSourceSHA256)||new Set([c.sha256,c.replacesSHA256,c.preserveVideoSourceSHA256]).size!==3)return null;
 const packet={registration:row.hash,builder:builder.hash,guardian:guardian.hash,generation:c.generation,registered:c.sha256,replaced:c.replacesSHA256,preserved:c.preserveVideoSourceSHA256,priorDigests:refs.map(x=>x?.sha256).filter(hex)};
 if(!packet.priorDigests.includes(packet.replaced)||!packet.priorDigests.includes(packet.preserved))return null;
 const inputDigest=digestRequest(packet),id='side-read:'+digestRequest([archivedRegistrationCapability.id,contract.contractDigest,op.id,row.hash]);
 const dispatch={id,stepId:archivedRegistrationCapability.id,runId:contract.source.rootRunId,objectiveId:contract.objectiveId,
  contractDigest:contract.contractDigest,operationId:op.id,preparedFrame:prepared.hash,registration:row.hash,inputDigest};
 return {dispatch,packet};
}
// Synchronous and replayable. Only the kernel can persist its witness. No listening or asset validity claim.
export function compareFrozenRegistration({dispatch,packet}){
 if(!packet.priorDigests.includes(packet.replaced)||!packet.priorDigests.includes(packet.preserved))return null;
 const result={scope:'archived-registration-only',generation:packet.generation,changedSlots:['narration'],preservedReferenceSlots:['source-video'],priorBuilder:packet.builder,priorReview:packet.guardian,
   preservedVideoSHA256:packet.preserved,replacedAudioSHA256:packet.replaced,registeredAudioSHA256:packet.registered};
 return {dispatchId:dispatch.id,inputDigest:digestRequest(packet),status:'completed',cost:{modelCalls:0,tokens:0,costUsd:0},result,outputDigest:digestRequest(result)};
}

export function frozenRegistrationNote(ledger,record){
 if(!heldReservation(record.state))return null;
 const job=prepareFrozenRegistration(ledger,record);if(!job)return null;
 const f=ledger.findByOp(job.dispatch.id),d=f?.payload?.dispatch,r=f?.payload?.receipt,out=r?.result;
 if(f?.run_id!==record.contract.objectiveId||f.op!=='goal_side_read'||!d||digestRequest(d)!==digestRequest(job.dispatch)||
    r?.dispatchId!==d.id||r.inputDigest!==d.inputDigest||r.status!=='completed'||out?.scope!=='archived-registration-only'||
    r.outputDigest!==digestRequest(out)||out.generation!==job.packet.generation||out.registeredAudioSHA256!==job.packet.registered||
    out.preservedVideoSHA256!==job.packet.preserved||out.replacedAudioSHA256!==job.packet.replaced)return null;
 return {scope:out.scope,generation:out.generation,registration:d.registration,operationId:d.operationId};
}
