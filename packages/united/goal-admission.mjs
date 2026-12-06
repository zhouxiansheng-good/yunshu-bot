// Host-internal goal admission. A bounded native invocation is not a provider
// token/currency hard cap. Unknown token/currency usage stays null when unmetered.
import {creativeReviewWitness,distinctExecutions,sameSeparation} from './goal-creative-review.mjs';
import {requiresFinalOwner,ownerCloseoutKey} from './creative-final-policy.mjs';
import {sameRoute,backupPurpose} from './goal-member-route.mjs';
import { closeSync, openSync, realpathSync, unlinkSync, lstatSync, readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import {admitCorrection,decodeCorrection,decodeRecovery} from './goal-correction.mjs';
import {businessMethods,provesField} from './goal-business.mjs';
import {followSpec,matchesFollow} from './goal-followup.mjs';
import {periodSpec,matchesPeriod} from './goal-recurrence.mjs';
import { LedgerV2 } from './task-engine/bin/ledger-v2.mjs';
import { createGoalLedgerStore } from './goal-ledger.mjs';
import { inside } from './task-engine/bin/receipt.mjs';
import { hashFile } from './task-engine/bin/verdict-evidence.mjs';

const need=(ok,code,message)=>{if(!ok)throw Object.assign(Error(message),{code});};
const text=value=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/u.test(value);
export const followPredecessorChanged='GOAL_FOLLOW_PREDECESSOR_CHANGED';

function currentReviewedFile(workspace,artifact) {
  try {
    const base=realpathSync(workspace),path=resolve(base,artifact.path);
    // The reviewed path must still be a regular in-project file, not an alias.
    return inside(base,path)===path && hashFile(path)===artifact.sha256;
  } catch {return false;} // No local readback means no evidence for a new effect.
}

function hasGoalDecline(ledger,ticketId,review,contract) {
  return ledger.framesOf(ticketId).some(({op,payload})=>op==='recv'&&payload.from==='guardian'&&
    payload.kind==='decline'&&payload.provenance?.mode==='goal-host'&&payload.provenance.objectiveId===contract.objectiveId&&
    payload.provenance.contractDigest===contract.contractDigest&&payload.origin?.runId===review);
}

function inLineage(ledger,ticketId,contract,state) {
  const seen=new Set();
  for(let id=ticketId;id;){
    need(!seen.has(id)&&seen.size<256,'GOAL_LINEAGE_INVALID','Goal ticket lineage is cyclic or unbounded.');
    seen.add(id);
    const frames=ledger.framesOf(id),first=frames[0];
    need(first?.op==='new','GOAL_LINEAGE_INVALID','Goal operation requires an original ticket.');
    if(id===contract.source.rootRunId)return true;
    if(first.payload.panel?.followRoot)return matchesFollow(contract,id,first.payload.panel,first.payload.goal,first.payload.acceptance,state);
    const parent=first.payload.panel?.parentId,review=first.payload.panel?.reviewId;
    need(parent&&review,'GOAL_LINEAGE_INVALID','Ticket is outside this authorized goal.');
    need(hasGoalDecline(ledger,parent,review,contract),'GOAL_LINEAGE_INVALID','Rework has no matching original review.');
    id=parent;
  }
  return false;
}

export function validateGoalAdmission(input) {
  const {engineRoot,engineScope,objectiveId,operationId,contractDigest,ownerEpoch,ticketId,command}=input;
  need(['new','dispatch','recv','verdict','native-call','verify'].includes(command),'GOAL_COMMAND_INVALID','Unsupported goal admission command.');
  const root=realpathSync(engineRoot),ledger=new LedgerV2(join(root,'ledger-v2.ndjson'));
  const {contract,state}=createGoalLedgerStore({engineRoot:root,engineScope}).read(objectiveId);
  need(contract.contractDigest===contractDigest&&state.ownerEpoch===ownerEpoch,'GOAL_AUTHORITY_STALE','The goal contract or owner was superseded.');
  need(state.status==='active'&&state.operation?.id===operationId&&state.operation.ownerEpoch===ownerEpoch&&
    state.operation.status==='prepared'&&state.reservation?.operationId===operationId,
    'GOAL_RESERVATION_MISSING','A current prepared goal operation and reservation are required.');
  need(state.operation.action.kind===(command==='verify'?'verify':'work'),
    'GOAL_OPERATION_MISMATCH','Goal operation does not admit this effect.');
  need(resolve(contract.scope.workspace)===resolve(input.workspace??contract.scope.workspace),
    'GOAL_WORKSPACE_MISMATCH','Goal workspace changed.');
  need(inLineage(ledger,ticketId,contract,state),'GOAL_LINEAGE_INVALID','Ticket is outside this goal.');
  if(state.operation.action.strategyKey?.startsWith('final-closeout:'))
    need(/^final-closeout:[a-f0-9]{64}$/u.test(state.operation.action.strategyKey)&&command==='verdict'&&
      ticketId===contract.source.rootRunId&&state.operation.action.workItemId===ticketId&&
      ['modelCalls','tokens','costUsd'].every(key=>state.reservation[key]===0),
      'GOAL_OPERATION_MISMATCH','An owner closeout may only commit the original ticket verdict.');
  const correction=decodeCorrection(state.operation.action.strategyKey)??decodeRecovery(state.operation.action.strategyKey);
  if(contract.recurrence){
    const spec=periodSpec(contract,state);
    need(spec,'GOAL_PERIOD_MISSING','周期没有已领取的当前期次。');
    if(command==='new')need(ticketId===contract.source.rootRunId&&input.child?.followRoot===ticketId&&
      input.child.requestId===spec.requestId&&state.operation.action.strategyKey===spec.key&&state.operation.action.workItemId===spec.runId,
      'GOAL_LINEAGE_INVALID','周期新工单与已领取期次不符。');
    else if(command==='verify')need(ticketId===spec.runId,'GOAL_LINEAGE_INVALID','周期核验必须绑定本期工单。');
    else need(ticketId===spec.runId,'GOAL_LINEAGE_INVALID','周期动作只能写入本期工单。');
  } else if(correction){
    admitCorrection({correction,contract,state,ledger,ticketId,command,input,nextId:followSpec(contract)?.runId,need});
  } else if(state.operation.action.strategyKey?.startsWith('follow:') || input.child?.followRoot || ledger.framesOf(ticketId)[0]?.payload.panel?.followRoot) {
    const spec=followSpec(contract), first=contract.criteria[0], prior=state.observation?.evaluation?.criteria?.find(c=>c.id===first.id);
    need(spec && state.operation.action.strategyKey===spec.key && state.operation.action.workItemId===spec.runId &&
      prior?.status==='pass' && prior.evidenceRefs.some(r=>(first.method===businessMethods[0]?provesField(contract.scope.workspace,first.artifact,{...r,path:first.artifact.path}):r.sha256===first.artifact.sha256) &&
        resolve(r.uri)===resolve(contract.scope.workspace,first.artifact.path)),'GOAL_OPERATION_MISMATCH','Follow-up requires a verified predecessor and its own reserved action.');
    // The cached pass binds the receipt, not the file after an intervening worker turn.
    if(first.method!==businessMethods[0] && !currentReviewedFile(contract.scope.workspace,first.artifact))
      throw Object.assign(Error('前项文件已变化或无法核对，暂停后续工单：'+first.artifact.path),{code:followPredecessorChanged,retryable:false});
    if(command==='new')need(ticketId===contract.source.rootRunId && input.child?.followRoot===ticketId &&
      input.child.requestId===spec.requestId,'GOAL_LINEAGE_INVALID','Invalid milestone address.');
    else need(ticketId===spec.runId,'GOAL_LINEAGE_INVALID','Invalid milestone ticket.');
  }
  if(command==='new' && !input.child?.followRoot) {
    need(input.child?.parentId===ticketId&&typeof input.child.reviewId==='string'&&
      hasGoalDecline(ledger,ticketId,input.child.reviewId,contract),'GOAL_LINEAGE_INVALID','A new rework ticket must bind its original review.');
  }
  // This adapter enforces native-invocation count. It cannot turn a local
  // before-next-run token policy into an upstream provider hard cap.
  if(command==='native-call')need(contract.budget.maxTokens===null&&contract.budget.maxCostUsd===null,
    'GOAL_NATIVE_HARD_CAP_UNAVAILABLE','A configured token/currency hard cap needs a verified provider enforcement adapter.');
  return {contract,state,ledger,engineRoot:root};
}

// Only goal-owned root verdicts can witness a zero-call closeout. Both the
// locked write and readback derive the same identities from verified frames.
export function goalCloseoutWitness(frames,contract,operation,verdict,beforeSeq=Infinity){
  const runId=contract.source.rootRunId,action=operation?.action;
  if(action?.kind!=='work'||action.workItemId!==runId||!action.strategyKey.startsWith('final-closeout:')||
     !['modelCalls','tokens','costUsd'].every(key=>action.reservation[key]===0))return null;
  const scoped=frames.filter(f=>f.run_id===runId&&f.seq<beforeSeq);
  const revision=scoped.findLast(f=>f.op==='new'||f.op==='revise');
  const request=scoped.findLast(f=>f.op==='creative_final_request');
  const q=request?.payload;
  if(!q||!revision||q.revision!==revision.hash||q.session!==contract.authorizationRef.sessionId||
     q.purpose!=='creative_final'||ownerCloseoutKey({...q,requestId:q.id})!==action.strategyKey)return null;
  const answers=scoped.filter(f=>f.op==='creative_final_answer'&&f.payload.requestId===q.id);
  const answer=answers.length===1?answers[0]:null,a=answer?.payload;
  if(!a||a.decision!=='accepted'||!['purpose','session','revision','binding','reviewId'].every(k=>a[k]===q[k]))return null;
  const builder=scoped.findLast(f=>f.op==='recv'&&f.payload.from==='builder');
  const guardian=scoped.findLast(f=>f.op==='recv'&&f.payload.from==='guardian');
  const origin=guardian?.payload.provenance;
  if(!builder||!guardian||guardian.payload.message_id!==verdict.guardian_receipt||
     builder.payload.message_id!==verdict.builder_receipt||guardian.payload.kind!=='ack'||origin?.mode!=='goal-host'||
     origin.objectiveId!==contract.objectiveId||origin.contractDigest!==contract.contractDigest||
     guardian.payload.origin?.runId!==q.reviewId||!(/^[a-f0-9]{64}$/u.test(builder.payload.envelope_sha256??'')&&
       /^[a-f0-9]{64}$/u.test(guardian.payload.envelope_sha256??''))||
     !(revision.seq<builder.seq&&builder.seq<guardian.seq&&guardian.seq<request.seq&&request.seq<answer.seq))return null;
  const prepared=frames.filter(f=>f.seq<beforeSeq&&f.run_id===contract.objectiveId&&f.op==='goal_run'&&
    f.payload.event.type==='operation_prepared'&&f.payload.event.operationId===operation.id);
  if(prepared.length!==1||prepared[0].seq<=answer.seq||prepared[0].payload.ownerEpoch!==operation.ownerEpoch||
     prepared[0].payload.contractDigest!==contract.contractDigest||prepared[0].payload.event.action.strategyKey!==action.strategyKey||
     prepared[0].payload.event.action.workItemId!==runId)return null;
  return {objectiveId:contract.objectiveId,contractDigest:contract.contractDigest,operationId:operation.id,
    ownerEpoch:operation.ownerEpoch,strategyKey:action.strategyKey,preparedHash:prepared[0].hash,
    builderHash:builder.hash,guardianHash:guardian.hash,answerHash:answer.hash};
}

function creativeReviewNeeded(frames,id){
  const p=frames.findLast(f=>f.op==='recv'&&f.payload.from==='builder')?.payload;
  return requiresFinalOwner({id,frames},{evidence:{files:(p?.evidence??[]).map(e=>({path:e.uri,mime:e.mime}))}});
}

// Validate host-reported results against the frozen dispatch and the actual settled native call.
export function validateGoalReceipt({ledger,contract,state,engineRoot},env,src) {
  const {objectiveId,contractDigest}=contract, operationId=state.operation.id, ownerEpoch=state.ownerEpoch;
  const fail=ok=>need(ok,'GOAL_RECEIPT_INVALID','目标回执缺少同票同阶段的已结算原生调用，或派单已变更。');
  const stage=env.from==='builder' && env.kind==='finding'?'execute':
    env.from==='guardian' && ['ack','decline'].includes(env.kind)?'review':null;
  fail(stage && /^r-ui-[a-f0-9-]{36}$/.test(env.run_id) && /^m-main-[a-f0-9]{20}$/.test(env.id));
  fail(resolve(src)===resolve(engineRoot,'runs',env.run_id,'artifacts',env.id+'.json'));
  const dispatch=ledger.framesOf(env.run_id).find(f=>f.op==='dispatch'&&f.payload.message_id===env.parent_id)?.payload;
  const frozen=dispatch?.goalOperation;
  fail(dispatch?.execution_mode==='goal-host' && dispatch.part===env.from && frozen?.objectiveId===objectiveId &&
    frozen.contractDigest===contractDigest && frozen.operationId===operationId && frozen.ownerEpoch===ownerEpoch);
  const tag=createHash('sha256').update(JSON.stringify(operationId)).digest('hex');
  const file=join(engineRoot,'runs',contract.source.rootRunId,'artifacts','goal-native-'+tag+'.json');
  const stat=lstatSync(file);fail(stat.isFile() && !stat.isSymbolicLink() && stat.nlink===1 && stat.size<=512*1024);
  const journal=JSON.parse(readFileSync(file,'utf8'));
  fail(journal.schema===1&&journal.objectiveId===objectiveId&&journal.operationId===operationId&&
    journal.ownerEpoch===ownerEpoch&&journal.contractDigest===contractDigest&&journal.status==='started');
  const origin=env.origin;fail(text(origin?.runId)&&text(origin?.sessionId));
  const call=journal.calls.find(v=>v.ticketId===env.run_id&&v.stage===stage&&v.status==='settled'&&
    v.runId===origin.runId&&v.sessionId===origin.sessionId);
  const history=ledger.framesOf(objectiveId);
  const booked=call&&history.find(f=>f.op==='goal_call'&&f.payload.ticketId===env.run_id&&
    f.payload.operationId===operationId&&f.payload.contractDigest===contractDigest&&f.payload.ownerEpoch===ownerEpoch&&
    f.payload.stage===stage&&f.payload.callId===call.callId&&
    (f.payload.route==null&&call.route==null||sameRoute(f.payload.route,call.route)&&call.provider===f.payload.route.adapter));
  fail(booked);
  let reviewSeparation;
  if(stage==='review'){
    const frames=ledger.framesOf(env.run_id);
    if(booked.payload.reviewSeparation||creativeReviewNeeded(frames,env.run_id)){
      const current=creativeReviewWitness(frames,history,contract,call.route,{objectiveId,contractDigest,operationId,ownerEpoch});
      const sent=frames.findLast(f=>f.op==='dispatch'&&f.payload.part==='guardian');
      fail(current&&sameSeparation(current.stamp,booked.payload.reviewSeparation)&&
        booked.seq>sent?.seq&&sent.payload.message_id===env.parent_id&&
        distinctExecutions(current.builder.payload.origin,origin));
      reviewSeparation=current.stamp;
    }
  }
  return {mode:'goal-host',objectiveId,contractDigest,operationId,ownerEpoch,callId:call.callId,...(reviewSeparation?{reviewSeparation}:{})};
}


export function reserveGoalNativeCall(input) {
  need(text(input.callId)&&['plan','execute','review'].includes(input.stage),'GOAL_CALL_INVALID','Native invocation needs a stable ID and known stage.');
  const root=realpathSync(input.engineRoot),lock=join(root,'.united.lock');
  let fd;
  try{fd=openSync(lock,'wx');}catch(error){if(error.code!=='EEXIST')throw error;throw Object.assign(Error('United is committing; native invocation was not started.'),{code:'ENGINE_BUSY'});}
  try {
    const checked=validateGoalAdmission({...input,command:'native-call'}),{contract,state,ledger}=checked;
    const opId='goal-native:'+input.objectiveId+':'+input.operationId+':'+input.callId;
    need(!ledger.findByOp(opId),'GOAL_CALL_OUTCOME_UNKNOWN','A submitted native invocation must be reconciled, never replayed.');
    const history=ledger.framesOf(input.objectiveId).filter(f=>f.op==='goal_call');
    const route=input.route,scope=history.filter(f=>f.payload.contractDigest===input.contractDigest&&
      f.payload.ticketId===input.ticketId&&f.payload.stage===input.stage);
    const primary=contract.nativeRoutes?.[input.stage],backups=contract.nativeBackups?.[input.stage]??[];
    const grantRows=contract.nativeBackupGrant?.stages?.[input.stage]??[];
    const grantIndex=backups.findIndex(candidate=>sameRoute(candidate,route));
    const grant=grantIndex>=0?grantRows[grantIndex]:null;
    const journalDigest=createHash('sha256').update(JSON.stringify(input.operationId)).digest('hex');
    const journalFile=join(root,'runs',contract.source.rootRunId,'artifacts','goal-native-'+journalDigest+'.json');
    let journal=null;
    try{
      const stat=lstatSync(journalFile);
      need(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1&&stat.size<=512*1024,
        'GOAL_NATIVE_MEMBER_AUTHORIZATION_REQUIRED','原生目标回执文件不是受控单据。');
      journal=JSON.parse(readFileSync(journalFile,'utf8'));
    }catch(error){if(error.code==='GOAL_NATIVE_MEMBER_AUTHORIZATION_REQUIRED')throw error;}
    if(journal){
      need(journal.schema===1&&journal.objectiveId===contract.objectiveId&&journal.operationId===input.operationId&&
        journal.contractDigest===contract.contractDigest&&journal.ownerEpoch===state.ownerEpoch&&
        ['started','settled','unknown'].includes(journal.status)&&Array.isArray(journal.calls),
        'GOAL_NATIVE_MEMBER_AUTHORIZATION_REQUIRED','原生目标回执缺少当前目标和操作绑定。');
      const stageCalls=journal.calls.filter(call=>call.ticketId===input.ticketId&&call.stage===input.stage);
      need(stageCalls.every(call=>call.status==='settled'),'GOAL_CALL_OUTCOME_UNKNOWN','同工序已有未核实的原生调用。');
      need(!sameRoute(primary,route)||!stageCalls.some(call=>call.failureClass==='deterministic'&&sameRoute(call.route,primary)),
        'GOAL_NATIVE_MEMBER_AUTHORIZATION_REQUIRED','主用成员已确定失败，只能按登记顺序切换备用。');
    }
    if(sameRoute(primary,route)){
      need(scope.every(f=>sameRoute(f.payload.route,route)),
        'GOAL_NATIVE_MEMBER_AUTHORIZATION_REQUIRED','此票此工序缺少该成员或连接版本的具名依据，未追加调用预留。');
    } else {
      const backupIndex=backups.findIndex(candidate=>sameRoute(candidate,route));
      const predecessor=backupIndex===0?primary:backupIndex>0?backups[backupIndex-1]:null;
      const parent=scope.find(f=>f.payload.callId===input.fallbackOf&&sameRoute(f.payload.route,predecessor));
      need(backupIndex>=0&&input.failureClass==='deterministic'&&parent,
        'GOAL_NATIVE_MEMBER_AUTHORIZATION_REQUIRED','备用成员必须绑定原主用成员的确定失败回执。');
      need(journal?.schema===1&&journal.objectiveId===contract.objectiveId&&journal.operationId===input.operationId&&
        journal.contractDigest===contract.contractDigest&&journal.ownerEpoch===state.ownerEpoch&&
        ['started','settled'].includes(journal.status)&&Array.isArray(journal.calls),
        'GOAL_NATIVE_MEMBER_AUTHORIZATION_REQUIRED','备用成员回执缺少当前目标和操作绑定。');
      const failed=journal.calls.find(call=>call.callId===input.fallbackOf&&call.status==='settled'&&
        call.failureClass==='deterministic'&&call.ticketId===input.ticketId&&call.stage===input.stage&&sameRoute(call.route,predecessor));
      need(failed,'GOAL_NATIVE_MEMBER_AUTHORIZATION_REQUIRED','备用成员必须绑定已读回的主用确定失败回执。');
      need(scope.filter(f=>sameRoute(f.payload.route,route)).length===0,
        'GOAL_NATIVE_MEMBER_AUTHORIZATION_REQUIRED','同一工序的具名备用成员只能领取一次。');
    }
    if(grant){
      need(input.purpose===grant.purpose&&grant.purpose===backupPurpose(input.stage),
        'GOAL_NATIVE_PURPOSE_MISMATCH','具名备用用途与当前工序不匹配。');
      const used=scope.filter(f=>sameRoute(f.payload.route,route));
      need(used.length<grant.maxCalls,'GOAL_NATIVE_GRANT_EXHAUSTED','具名备用的调用次数上限已用尽。');
    }
    let reviewSeparation;
    if(input.stage==='review'){
      const frames=ledger.framesOf(input.ticketId);
      if(creativeReviewNeeded(frames,input.ticketId)){
        const witness=creativeReviewWitness(frames,history,contract,route,input);
        need(witness,'GOAL_NATIVE_MEMBER_AUTHORIZATION_REQUIRED','当前创作版本缺少可核实的独立审核成员或执行依据，未追加调用预留。');
        reviewSeparation=witness.stamp;
      }
    }
    const calls=history.filter(frame=>frame.payload.operationId===input.operationId);
    need(calls.length<state.reservation.modelCalls,'GOAL_CALL_BUDGET_EXHAUSTED','This operation has no native invocation reservation left.');
    const payload={objectiveId:input.objectiveId,operationId:input.operationId,contractDigest:contract.contractDigest,
      ownerEpoch:state.ownerEpoch,ticketId:input.ticketId,stage:input.stage,callId:input.callId,route:{...route},ordinal:calls.length+1,...(reviewSeparation?{reviewSeparation}:{})};
    ledger.commit({runId:input.objectiveId,opId,op:'goal_call',payload,at:new Date().toISOString()});
    return {...payload,submitted:true};
  } finally{closeSync(fd);unlinkSync(lock);}
}

// Check the per-route grant against the measured receipt before it is committed.
// An over-limit or unmetered receipt freezes the operation instead of opening a new route.
export function checkNativeGrantUsage(input){
  const {contract}=validateGoalAdmission({...input,command:'native-call'});
  const backups=contract.nativeBackups?.[input.stage]??[],rows=contract.nativeBackupGrant?.stages?.[input.stage]??[];
  const index=backups.findIndex(candidate=>sameRoute(candidate,input.route));
  if(index<0)return true;
  const grant=rows[index];
  need(grant,'GOAL_NATIVE_GRANT_EXHAUSTED','备用成员缺少对应的具名额度。');
  const root=realpathSync(input.engineRoot),digest=createHash('sha256').update(JSON.stringify(input.operationId)).digest('hex');
  const file=join(root,'runs',contract.source.rootRunId,'artifacts','goal-native-'+digest+'.json');
  const stat=lstatSync(file);need(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1&&stat.size<=512*1024,'GOAL_NATIVE_GRANT_EXHAUSTED','备用用量回执文件不是受控单据。');
  const journal=JSON.parse(readFileSync(file,'utf8'));
  need(journal.schema===1&&journal.objectiveId===contract.objectiveId&&journal.operationId===input.operationId&&
    journal.contractDigest===contract.contractDigest&&journal.ownerEpoch===input.ownerEpoch&&Array.isArray(journal.calls),
    'GOAL_NATIVE_GRANT_EXHAUSTED','备用用量回执绑定已变化。');
  const prior=journal.calls.filter(call=>call.status==='settled'&&call.ticketId===input.ticketId&&call.stage===input.stage&&sameRoute(call.route,input.route)&&call.callId!==input.callId);
  need(prior.length<grant.maxCalls,'GOAL_NATIVE_GRANT_EXHAUSTED','具名备用的调用次数上限已用尽。');
  if(grant.maxTokens!==null){
    need(Number.isSafeInteger(input.tokens)&&input.tokens>=0&&prior.every(call=>Number.isSafeInteger(call.tokens)&&call.tokens>=0),
      'GOAL_NATIVE_GRANT_EXHAUSTED','具名备用的 token 用量无法核对。');
    need(prior.reduce((sum,call)=>sum+call.tokens,0)+input.tokens<=grant.maxTokens,'GOAL_NATIVE_GRANT_EXHAUSTED','具名备用的 token 上限已超出。');
  }
  if(grant.maxCostUsd!==null){
    need(typeof input.costUsd==='number'&&Number.isFinite(input.costUsd)&&input.costUsd>=0&&
      prior.every(call=>typeof call.costUsd==='number'&&Number.isFinite(call.costUsd)&&call.costUsd>=0),
      'GOAL_NATIVE_GRANT_EXHAUSTED','具名备用的费用无法核对。');
    need(prior.reduce((sum,call)=>sum+call.costUsd,0)+input.costUsd<=grant.maxCostUsd,'GOAL_NATIVE_GRANT_EXHAUSTED','具名备用的费用上限已超出。');
  }
  return true;
}

export function createGoalAdmission(input) {
  const fields=Object.freeze({engineRoot:realpathSync(input.engineRoot),engineScope:input.engineScope,
    objectiveId:input.objectiveId,operationId:input.operationId,contractDigest:input.contractDigest,ownerEpoch:input.ownerEpoch});
  return Object.freeze({...fields,
    validate:details=>validateGoalAdmission({...details,...fields}),
    authorizeCall:details=>reserveGoalNativeCall({...details,...fields}),
    checkUsage:details=>checkNativeGrantUsage({...details,...fields}),
    routeCandidates:stage=>{
      const {contract}=createGoalLedgerStore({engineRoot:fields.engineRoot,engineScope:fields.engineScope}).read(fields.objectiveId);
      const primary=contract.nativeRoutes?.[stage]??null;
      return [primary,...(contract.nativeBackups?.[stage]??[])].filter(Boolean).map(route=>({...route}));
    },
  });
}
