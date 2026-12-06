// All inputs here are kernel frames or frozen routes; never accept separation claims from an envelope.
import {sameRoute,routeValid} from './goal-member-route.mjs';
const ident=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(x);
const hash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/u.test(x);
const proof=(p,ref)=>p?.mode==='goal-host'&&sameGrant(p,ref);
const sameGrant=(a,b)=>!!a&&!!b&&a.objectiveId===b.objectiveId&&a.contractDigest===b.contractDigest&&
 a.operationId===b.operationId&&a.ownerEpoch===b.ownerEpoch;
const last=(frames,op,k,v)=>frames.findLast(f=>f.op===op&&f.payload?.[k]===v);
const fromRevision=frames=>frames.slice(frames.findLastIndex(f=>f.op==='new'||f.op==='revise'));
const currentProducer=frames=>{
 const b=last(frames,'recv','from','builder'),d=last(frames,'dispatch','part','builder');
 const p=b?.payload,send=d?.payload;
 if(!b||!d||!['new','revise'].includes(frames[0]?.op)||!(frames[0].seq<d.seq&&d.seq<b.seq)||
   send.execution_mode!=='goal-host'||!proof(p.provenance,send.goalOperation)||p.kind!=='finding'||
   !ident(send.message_id)||p.parent_id!==send.message_id||!hash(p.envelope_sha256)||!hash(b.hash)||
   !ident(p.origin?.runId)||!ident(p.origin?.sessionId))return null;
 return b;
};
const distinctRoutes=(a,b)=>routeValid(a)&&routeValid(b)&&a.memberId!==b.memberId&&a.adapter!==b.adapter;
const routeForStage=(contract,stage,route)=>sameRoute(contract.nativeRoutes?.[stage],route)||
  (contract.nativeBackups?.[stage]??[]).some(candidate=>sameRoute(candidate,route));
export const distinctExecutions=(a,b)=>ident(a?.runId)&&ident(a?.sessionId)&&ident(b?.runId)&&ident(b?.sessionId)&&
 a.runId!==b.runId&&a.sessionId!==b.sessionId;
const keys=['schema','revision','builderFrame','reviewDispatch','builderOperationId','builderCallId','producerMember','reviewerMember','producerAdapter','reviewerAdapter'];
export const sameSeparation=(a,b)=>!!a&&!!b&&keys.every(k=>Object.hasOwn(a,k)&&Object.hasOwn(b,k)&&a[k]===b[k]);

export function creativeReviewWitness(frames,history,contract,reviewRoute,reviewGrant){
 const own=fromRevision(frames),builder=currentProducer(own),p=builder?.payload.provenance;
 if(!builder||p.objectiveId!==contract.objectiveId||p.contractDigest!==contract.contractDigest)return null;
 const d=last(own,'dispatch','part','guardian');
 if(!d||d.seq<=builder.seq||!hash(d.hash)||d.payload.execution_mode!=='goal-host'||
    !sameGrant(d.payload.goalOperation,reviewGrant)||!ident(d.payload.message_id))return null;
 const issued=last(own,'dispatch','part','builder');
 const reservations=history.filter(f=>f.op==='goal_call'&&issued.seq<f.seq&&f.seq<builder.seq&&f.payload.ticketId===builder.run_id&&
   f.payload.stage==='execute'&&sameGrant(f.payload,p)&&f.payload.callId===p.callId);
 if(reservations.length!==1)return null;
 const route=reservations[0].payload.route;
 // Distinct labels behind one supported adapter do not establish independent infrastructure.
 if(!routeForStage(contract,'execute',route)||!routeForStage(contract,'review',reviewRoute)||
    !distinctRoutes(route,reviewRoute))return null;
 return {builder,stamp:{schema:'native-creative-separation/v1',revision:own[0].hash,builderFrame:builder.hash,reviewDispatch:d.hash,
   builderOperationId:p.operationId,builderCallId:p.callId,producerMember:route.memberId,reviewerMember:reviewRoute.memberId,
   producerAdapter:route.adapter,reviewerAdapter:reviewRoute.adapter}};
}

// Read-side replay for old snapshots, including direct verdicts. This validates kernel-issued
// attestations, not hearing, account ownership or the optional owner's decision.
export function nativeApprovalBound(frames,reviewId,requestSeq=Infinity){
 const own=fromRevision(frames);
 if(!own.some(f=>f.op==='dispatch'&&f.payload.execution_mode==='goal-host'||
   f.op==='recv'&&f.payload.provenance?.mode==='goal-host'))return true;
 const builder=currentProducer(own),g=last(own,'recv','from','guardian'),d=last(own,'dispatch','part','guardian');
 if(!builder||!g||!d||!(builder.seq<d.seq&&d.seq<g.seq&&g.seq<requestSeq))return false;
 const a=builder.payload,b=g.payload,r=b.provenance,s=r?.reviewSeparation;
 return d.payload.execution_mode==='goal-host'&&proof(r,d.payload.goalOperation)&&ident(d.payload.message_id)&&
  b.parent_id===d.payload.message_id&&b.kind==='ack'&&hash(b.envelope_sha256)&&
  a.provenance.objectiveId===r.objectiveId&&a.provenance.contractDigest===r.contractDigest&&
  b.origin?.runId===reviewId&&distinctExecutions(a.origin,b.origin)&&ident(r.callId)&&
  s?.schema==='native-creative-separation/v1'&&s.revision===own[0].hash&&s.builderFrame===builder.hash&&s.reviewDispatch===d.hash&&
  s.builderOperationId===a.provenance.operationId&&s.builderCallId===a.provenance.callId&&
  ident(s.producerMember)&&ident(s.reviewerMember)&&s.producerMember!==s.reviewerMember&&
  ['claude','codex'].includes(s.producerAdapter)&&['claude','codex'].includes(s.reviewerAdapter)&&s.producerAdapter!==s.reviewerAdapter;
}
