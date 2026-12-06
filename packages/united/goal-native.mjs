import {decimalNet,decimalFigure} from './goal-decimal.mjs';
import { createHash,randomUUID } from 'node:crypto';
import { existsSync,lstatSync,readFileSync,writeFileSync,renameSync,mkdirSync } from 'node:fs';
import { join,resolve } from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {businessMethods,provesField} from './goal-business.mjs';
import {correctionSpec,decodeCorrection,decodeRecovery,correctionAction} from './goal-correction.mjs';
import {followSpec,followMethod} from './goal-followup.mjs';
import {periodSpec} from './goal-recurrence.mjs';
import { createGoalAdmission,followPredecessorChanged,validateGoalAdmission,goalCloseoutWitness } from './goal-admission.mjs';

const sha=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const need=(ok,message)=>{if(!ok)throw Error(message);};
const fileMethod='reviewed-file-sha256';
const methods=new Set(['reviewed-delivery','native-independent-check',fileMethod,followMethod,...businessMethods]);
function workspaceCriterion(c,contract) {
  return c.environment===contract.scope.workspace || c.environment==='current-workspace';
}
// The legacy review and aggregate check certify the *original* acceptance.
// Neither associates individual arbitrary descriptions with observations.
function aggregateCriterion(c,contract) {
  return workspaceCriterion(c,contract) && c.description===contract.source.acceptance &&
    contract.criteria.filter(other=>other.method===c.method && other.description===c.description &&
      workspaceCriterion(other,contract)).length===1;
}
const free=()=>({modelCalls:0,tokens:0,costUsd:0});
const wait=(kind,reason,wakeKind='dependency')=>({wait:{kind,reason,wakeKind}});
const waitingForChannelAccounting=view=>view?.phase==='blocked'&&view.earlyNarrationReview==='pending';
export const channelAccountingUnavailable='GOAL_CHANNEL_ACCOUNTING_UNAVAILABLE';
const reworkNoProgress='NATIVE_REWORK_NO_PROGRESS',strategyExhausted='NATIVE_STRATEGIES_EXHAUSTED';
const reworkStalls=state=>Object.entries(state.strategyStalls??{}).reduce((total,[key,count])=>
  key.startsWith('rework:')?total+count:total,0);
export function isNativeReworkStopped(state) {
  if(state?.status!=='blocked_no_progress'||state.operation||state.reservation)return false;
  const reason=state.wait?.reason;
  // The old code was shared by all exhausted strategies; recover its meaning only with rework evidence.
  return reason===reworkNoProgress || (reason===strategyExhausted&&
    state.lastOperation?.action.strategyKey.startsWith('rework:')&&reworkStalls(state)>=2);
}
const channelAccountingWait=()=>wait('waiting_external',channelAccountingUnavailable);
const clone=value=>structuredClone(value);
const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/u.test(value);
const executionReceiptSchema='goal-native-execution/v1';
const safeRelativePath=value=>typeof value==='string'&&value.length>0&&value.length<=4096&&
  !/^[a-zA-Z]:[\\/]/u.test(value)&&!value.startsWith('\\')&&!value.startsWith('/')&&
  !value.split(/[\\/]/u).includes('..');
const receiptBody=receipt=>{const {receiptDigest:_,...body}=receipt??{};return body;};

/**
 * Host-only adapter. No model, tool, account, or background process is started by
 * observe/choose/reconcile. reviewed-delivery proves the original independent
 * Claude review and current delivery hashes, NOT independent command reexecution,
 * application startup, installation, login, or a real user interaction.
 */
export function createGoalNativeDriver({store,tasks,engine,agent,workReservation={modelCalls:4,tokens:null,costUsd:null},
  admissionFactory=createGoalAdmission,clock=Date.now}) {
  need(store&&tasks&&typeof tasks.scope==='function'&&typeof tasks.nativeGoalSnapshot==='function'&&
    typeof tasks.nativeGoalExecute==='function'&&typeof tasks.nativeGoalRecover==='function'&&typeof tasks.nativeGoalVerify==='function','原生目标接口不完整。');
  need(agent?.session?.id&&agent.session.header?.cwd,'原生目标缺少原会话。');
  const engineRoot=tasks.scope(engine,agent.session);
  function snapshot(contract){
    if(contract.recurrence){
      const {state}=store.read(contract.objectiveId),spec=periodSpec(contract,state);
      need(spec,'周期当前期次尚未领取。');
      const existing=tasks.repeatSnapshot?.(engine,agent,contract,state);
      return existing??{runId:spec.runId,rootRunId:spec.runId,phase:'ready',stage:'plan',liveAgent:true,reviewed:false,
        deliveryDigest:null,artifactDigest:null,evidenceRefs:[],reviewId:null,checks:[],checkPlan:[],modules:[],
        verification:null,installations:{installationComplete:false},reason:null,periodUncreated:true};
    }
    const root=tasks.nativeGoalSnapshot(engine,agent,contract.source.rootRunId);
    if(!followSpec(contract))return root;
    const child=tasks.followSnapshot?.(engine,agent,contract);
    const repairs=contract.criteria[0]?.method===businessMethods[0]?[0,1].map(i=>tasks.followSnapshot?.(engine,agent,contract,i)):[];
    const effective=repairs[0]??root,next=repairs[1]??child;
    return {...effective,child:next,originals:[root,child],repairs,
      artifactDigest:effective.artifactDigest && sha([effective.artifactDigest,next?.artifactDigest??null])};
  }
  function journalPath(contract,operationId) {
    need(/^r-ui-[a-f0-9-]{36}$/u.test(contract.source.rootRunId)&&typeof operationId==='string'&&operationId.length<=200,'目标运行标识无效。');
    return join(engineRoot,'runs',contract.source.rootRunId,'artifacts','goal-native-'+sha(operationId)+'.json');
  }
  function load(contract,operationId) {
    const file=journalPath(contract,operationId);
    if(!existsSync(file))return null;
    const stat=lstatSync(file);need(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1&&stat.size<=512*1024,'原生目标回执不是受控文件。');
    const value=JSON.parse(readFileSync(file,'utf8'));
    need(value.schema===1&&value.objectiveId===contract.objectiveId&&value.operationId===operationId&&
      value.contractDigest===contract.contractDigest&&Array.isArray(value.calls),'原生目标回执绑定不匹配。');
    return value;
  }
  function save(contract,value,first=false) {
    const file=journalPath(contract,value.operationId);mkdirSync(join(engineRoot,'runs',contract.source.rootRunId,'artifacts'),{recursive:true});
    const bytes=JSON.stringify(value)+'\n';need(Buffer.byteLength(bytes)<=512*1024,'原生目标用量回执超限。');
    if(first)writeFileSync(file,bytes,{flag:'wx'});
    else {const temp=file+'.'+randomUUID()+'.tmp';writeFileSync(temp,bytes,{flag:'wx'});renameSync(temp,file);}
  }
  function validExecutionReceipt(contract,operation,journal,correction) {
    if(!correction||!journal||journal.status!=='started'||!Number.isSafeInteger(journal.operationVersion))return null;
    const receipt=Array.isArray(journal.executionReceipts)&&journal.executionReceipts.length===1?journal.executionReceipts[0]:null;
    if(!receipt)return null;
    const body=receiptBody(receipt),call=journal.calls.find(row=>row.callId===receipt.callId),spec=correctionSpec(contract,correction.index);
    const file=receipt.files?.find(row=>row.path===spec?.target);
    const valid=spec&&receipt.schema===executionReceiptSchema&&receipt.receiptDigest===sha(body)&&
      receipt.objectiveId===contract.objectiveId&&receipt.operationId===operation.id&&
      receipt.operationVersion===journal.operationVersion&&receipt.contractDigest===contract.contractDigest&&
      receipt.ownerEpoch===operation.ownerEpoch&&receipt.ticketId===operation.action.workItemId&&receipt.stage==='execute'&&
      receipt.sourceDigest===correction.digest&&receipt.status==='completed'&&call?.status==='settled'&&
      call.ticketId===receipt.ticketId&&call.stage===receipt.stage&&call.provider===receipt.provider&&
      call.runId===receipt.runId&&call.sessionId===receipt.sessionId&&Array.isArray(receipt.files)&&
      receipt.files.length===1&&file&&resolve(file.uri)===resolve(contract.scope.workspace,spec.target)&&
      provesField(contract.scope.workspace,spec.criterion.artifact,file);
    return valid?{receipt,spec}:null;
  }
  function confirmed(j){
    if(j?.status!=='settled'||j.outcome?.operationId!==j.operationId||j.outcome.contractDigest!==j.contractDigest||!j.calls.every(c=>c?.status==='settled'))return false;
    if(j.usageMath===undefined)return true; // An already-issued historic outcome is not a new price quote.
    if(j.usageMath!==2)return false;
    const expected=accounting(j),actual=j.outcome.usage;
    return !!actual&&['modelCalls','tokens','costUsd','costUsdExact'].every(k=>actual[k]===expected[k]);
  }
  function accounting(journal) {
    const known=key=>journal.calls.every(row=>row.status==='settled'&&typeof row[key]==='number'&&Number.isFinite(row[key])&&row[key]>=0);
    // A partial subtotal is not the bill. Aggregate recorded decimal prices once, before emitting the outcome.
    const amount=known('costUsd')?decimalFigure(decimalNet(journal.calls.map(row=>row.costUsd))):null;
    return {modelCalls:journal.calls.length,
      tokens:known('tokens')?journal.calls.reduce((sum,row)=>sum+row.tokens,0):null,
      costUsd:amount?.value??null,...(amount?.text?{costUsdExact:amount.text}:{})};
  }
  function evidence(contract,view) {
    return contract.criteria.map(criterion=>{
      let refs=[], verifier='native-reviewed-delivery';
      if(view.reviewed===true && workspaceCriterion(criterion,contract)) {
        if([fileMethod,followMethod,...businessMethods].includes(criterion.method)) {
          const business=businessMethods.includes(criterion.method);
          verifier=business?'native-reviewed-json-field':'native-reviewed-file-sha256';
          const expected=criterion.artifact;
          const files=[followMethod,businessMethods[1]].includes(criterion.method) && view.child ? (view.child.reviewed?view.child.reviewedFiles:[]) : view.reviewedFiles;
          const match=expected && files?.find(f=>f.path===expected.path && (business?provesField(contract.scope.workspace,expected,f):f.sha256===expected.sha256) &&
            resolve(f.uri)===resolve(contract.scope.workspace,expected.path));
          if(match)refs=[{uri:match.uri,sha256:match.sha256}];
        } else if(aggregateCriterion(criterion,contract)) {
          if(criterion.method==='reviewed-delivery') refs=view.evidenceRefs;
          if(criterion.method==='native-independent-check' && view.verification?.verified===true && view.verification.evidenceRefs?.length) {
            verifier='native-job-verifier';refs=[...view.evidenceRefs,...view.verification.evidenceRefs];
          }
        }
      }
      const passed=refs.length>0;
      return {criterionId:criterion.id,contractDigest:contract.contractDigest,status:passed?'pass':'unknown',kind:'real',
        evidenceRefs:refs,verifier:{independent:passed,id:verifier}};
    });
  }
  function facts(view) {
    const here=waitingForChannelAccounting(view),child=waitingForChannelAccounting(view.child);
    return sha([view.runId,view.phase,view.reviewId,view.deliveryDigest,view.artifactDigest,view.reviewed,view.liveAgent,
      view.verification?.configured??false,view.verification?.verified??false,view.verification?.reason??null,view.child?.phase??null,view.child?.liveAgent??null,
      ...(here||child?['channel-accounting-hold',here,child]:[]),...(view.finalCloseoutKey?[view.finalCloseoutKey]:[])]);
  }
  async function admitted(context,ticketId,command,child) {
    context.signal?.throwIfAborted();
    const current=await store.read(context.contract.objectiveId),operation=current.state.operation;
    need(current.contract.contractDigest===context.contractDigest&&current.state.ownerEpoch===context.epoch&&
      current.state.status==='active'&&operation?.id===context.operationId&&operation.status==='prepared'&&
      current.state.reservation?.operationId===context.operationId,'原生目标准入已变化。');
    need(resolve(current.contract.scope.workspace)===resolve(agent.session.header.cwd),'目标工作区与原会话不匹配。');
    const fields={engineRoot,engineScope:context.contract.source.engineScope,objectiveId:context.contract.objectiveId,
      operationId:context.operationId,contractDigest:context.contractDigest,ownerEpoch:context.epoch};
    // A supplied factory is solely a host test seam, never accepted from model arguments.
    const admission=admissionFactory(fields);
    if(admissionFactory===createGoalAdmission)validateGoalAdmission({...fields,ticketId,command,child});
    return admission;
  }
  async function run(action,context,verifyOnly=false) {
    const contract=context.contract,old=load(contract,context.operationId);
    if(old)return confirmed(old)?clone({...old.outcome,confirmed:true}):
      {operationId:context.operationId,contractDigest:context.contractDigest,status:'unknown'};
    const view=snapshot(contract);
    const closeout=!verifyOnly&&action.strategyKey?.startsWith('final-closeout:');
    // Keep the immutable admission handle intact; recordCall is operation-local runtime state.
    const follow=!verifyOnly && action.strategyKey?.startsWith('follow:') ? followSpec(contract) : null;
    const repeat=!verifyOnly&&action.strategyKey?.startsWith('period:')?periodSpec(contract,context.state):null;
    const fix=!verifyOnly && decodeCorrection(action.strategyKey),recovery=!verifyOnly && decodeRecovery(action.strategyKey),
      repair=(fix||recovery) && correctionSpec(contract,(fix||recovery).index),derived=(repair&&!recovery?repair:null)||follow||repeat;
    const journal={schema:1,usageMath:2,objectiveId:contract.objectiveId,operationId:context.operationId,
      operationVersion:context.state.version,contractDigest:contract.contractDigest,
      ownerEpoch:context.epoch,createdAt:clock(),status:'started',calls:[],executionReceipts:[],outcome:null};
    const heldResult=()=>({operationId:context.operationId,contractDigest:context.contractDigest,status:'failed',usage:accounting(journal)});
    let admission;
    try{
      admission={...await (derived?admitted(context,contract.source.rootRunId,'new',{followRoot:contract.source.rootRunId,requestId:derived.requestId}):admitted(context,verifyOnly&&!contract.recurrence?contract.source.rootRunId:view.runId,verifyOnly?'verify':closeout?'verdict':'dispatch'))};
    }catch(error){
      if(error?.code!==followPredecessorChanged)throw error;
      journal.predecessorHold=followPredecessorChanged;
      journal.status='settled';journal.outcome=heldResult();save(contract,journal,true);
      return clone(journal.outcome);
    }
    // In linked work the child's local goal is not the overall objective. Derive the reference
    // from the admitted contract, not from the follow-up or any user/model tool arguments.
    if(derived)admission.objectiveContext=Object.freeze({goal:contract.source.goal,contractDigest:contract.contractDigest});
    if(contract.recurrence)admission.periodKey=context.state.repeat.current.periodKey;
    if(repair){admission.correctionDigest=(fix||recovery).digest;admission.correctionGoal=repair.goal;admission.correctionAcceptance=repair.acceptance;}
    if(contract.criteria[0]?.method===businessMethods[0] && !verifyOnly)admission.businessItem=contract.criteria[(fix||recovery)?.index??(follow?1:0)];
    save(contract,journal,true);
    // Hold the whole operation across the gap between reserving a call and recording its receipt.
    let outstanding=null;
    const reserve=admission.authorizeCall;
    admission.holdMemberSwitch=()=>{journal.routeHold='GOAL_NATIVE_MEMBER_AUTHORIZATION_REQUIRED';save(contract,journal);};
    admission.holdPredecessor=()=>{journal.predecessorHold=followPredecessorChanged;save(contract,journal);};
    const hasLocalHold=()=>journal.routeHold||journal.predecessorHold;
    admission.authorizeCall=row=>{
      need(!outstanding&&journal.calls.every(c=>c.status==='settled'),'前一次原生请求仍待对账。');
      need(!hasLocalHold(),journal.routeHold?'本次目标操作等待具名成员授权。':'前项文件版本待核对，未追加原生调用。');
      const r=row.route;
      const route=r?{memberId:r.memberId,connectionStamp:r.connectionStamp,provider:r.provider,adapter:r.adapter}:null;
      if(row.fallbackOf){
        const previous=journal.calls.find(call=>call.callId===row.fallbackOf);
        need(previous?.status==='settled'&&previous.failureClass==='deterministic'&&previous.ticketId===row.ticketId&&previous.stage===row.stage,
          '备用成员缺少同单同阶段的确定失败回执。');
      }
      outstanding={callId:row.callId,ticketId:row.ticketId,stage:row.stage,route};
      try{return reserve({...row,route});}catch(e){
        // These kernel codes are emitted only before appending a reservation.
        if(e?.code==='GOAL_NATIVE_MEMBER_AUTHORIZATION_REQUIRED'){outstanding=null;admission.holdMemberSwitch();}
        if(e?.code===followPredecessorChanged){outstanding=null;admission.holdPredecessor();}
        throw e;
      }
    };
    admission.recordCall=async row=>{
      need(row&&typeof row.callId==='string'&&['started','settled','unknown'].includes(row.status)&&
        ['plan','execute','review'].includes(row.stage)&&['claude','codex'].includes(row.provider),'原生调用用量格式无效。');
      need(outstanding&&['callId','ticketId','stage'].every(key=>outstanding[key]===row[key]),'用量回执不属于本次预留。');
      need(!outstanding.route||row.provider===outstanding.route.adapter,'回执适配器与已预留的成员不符。');
      const at=journal.calls.findIndex(call=>call.callId===row.callId),prior=journal.calls[at];
      need(!prior||prior.provider===row.provider&&prior.ticketId===row.ticketId&&prior.stage===row.stage,'结算对象与原生调用意图不符。');
      need(!prior||prior.status!=='settled'||row.status==='settled','原生调用回执不能退回未结算。');
      const value={callId:row.callId,ticketId:row.ticketId,stage:row.stage,provider:row.provider,status:row.status,...(outstanding.route?{route:outstanding.route}:{}),
        runId:row.runId??null,sessionId:row.sessionId??null,tokens:row.tokens??null,costUsd:row.costUsd??null,
        ...(row.failureClass==='deterministic'?{failureClass:'deterministic'}:{})};
      if(row.status==='settled')await admission.checkUsage?.({...row,route:outstanding.route});
      if(at<0)journal.calls.push(value);else journal.calls[at]=value;save(contract,journal);
      if(row.status==='settled')outstanding=null;
    };
    admission.recordExecutionReceipt=receipt=>{
      need(receipt&&typeof receipt==='object'&&!Array.isArray(receipt),'原生执行回执格式无效。');
      need(receipt.stage==='execute'&&typeof receipt.callId==='string'&&typeof receipt.ticketId==='string'&&
        typeof receipt.provider==='string'&&typeof receipt.runId==='string'&&typeof receipt.sessionId==='string'&&
        receipt.status==='completed'&&Array.isArray(receipt.files)&&receipt.files.length>0&&receipt.files.length<=32,
        '原生执行回执缺少执行阶段或调用绑定。');
      const call=journal.calls.find(row=>row.callId===receipt.callId&&row.ticketId===receipt.ticketId&&row.stage===receipt.stage);
      need(call?.status==='settled'&&call.provider===receipt.provider&&call.runId===receipt.runId&&call.sessionId===receipt.sessionId,
        '原生执行回执不属于已结算的同票调用。');
      const files=receipt.files.map(file=>{
        need(safeRelativePath(file?.path)&&hex(file.sha256),'原生执行回执文件绑定无效。');
        return {path:file.path,uri:resolve(contract.scope.workspace,file.path),sha256:file.sha256};
      });
      const body={schema:executionReceiptSchema,objectiveId:contract.objectiveId,operationId:context.operationId,
        operationVersion:journal.operationVersion,contractDigest:contract.contractDigest,ownerEpoch:context.epoch,
        ticketId:receipt.ticketId,stage:receipt.stage,callId:receipt.callId,provider:receipt.provider,
        runId:receipt.runId,sessionId:receipt.sessionId,status:'completed',files,
        ...(fix?{sourceDigest:fix.digest}:{})};
      const next={...body,receiptDigest:sha(body)};
      const prior=journal.executionReceipts.find(row=>row.callId===next.callId);
      need(!prior||sha(receiptBody(prior))===sha(body),'同一原生调用的执行回执发生冲突。');
      if(!prior)journal.executionReceipts.push(next);
      save(contract,journal);return clone(next);
    };
    // A settled planning invocation is chargeable, but did not finish this work.
    const workResult=outcome=>({operationId:context.operationId,contractDigest:context.contractDigest,
      status:waitingForChannelAccounting(outcome)?'failed':'completed',usage:accounting(journal)});
    let result;
    try {
      if(verifyOnly) {
        const latest=snapshot(contract),observations=evidence(contract,latest);
        const passed=latest.reviewed&&contract.criteria.filter(row=>row.required).every(criterion=>
          observations.find(row=>row.criterionId===criterion.id)?.status==='pass');
        result={operationId:context.operationId,contractDigest:context.contractDigest,status:passed?'completed':'failed',
          usage:free(),independent:true,artifactDigest:latest.artifactDigest,observations};
      } else if(closeout){
        const closed=view.runId===contract.source.rootRunId&&action.workItemId===view.runId&&
          action.strategyKey===view.finalCloseoutKey&&
          await tasks.nativeGoalCloseout(engine,agent,{runId:view.runId,goalAdmission:admission},context.signal);
        result={...heldResult(),status:closed?'completed':'failed'};
      } else if(repeat){
        need(typeof tasks.executeRepeat==='function'&&action.workItemId===repeat.runId,'周期执行入口缺失或期次变化。');
        result=workResult(await tasks.executeRepeat(engine,agent,{contract,state:context.state,goalAdmission:admission},context.signal));
      } else if(recovery){
        const prior=context.state.lastOperation,priorJournal=prior&&load(contract,prior.operationId),validated=validExecutionReceipt(contract,
          {id:prior?.operationId,ownerEpoch:prior?.ownerEpoch,action:{...prior?.action,workItemId:repair.runId}},priorJournal,recovery);
        need(validated,'已对账的执行回执已变化，不能续接审核。');
        need(typeof tasks.nativeGoalRecover==='function','原生执行回执恢复入口缺失。');
        result=workResult(await tasks.nativeGoalRecover(engine,agent,{runId:repair.runId,goalAdmission:admission,executionReceipt:validated.receipt},context.signal));
      } else if(repair){
        const now=correctionAction(contract,fix.index,view.originals[fix.index],view.repairs[fix.index]);
        need(now && now.strategyKey===action.strategyKey && now.workItemId===action.workItemId,'业务整改证据或工单已变化。');
        result=workResult(await tasks.executeFollow(engine,agent,{contract,goalAdmission:admission,fixIndex:fix.index},context.signal));
      } else if(action.strategyKey.startsWith('follow:')) {
        const spec=followSpec(contract),proofs=evidence(contract,view);
        need(spec && action.strategyKey===spec.key && action.workItemId===spec.runId && view.reviewed && view.liveAgent &&
          proofs[0].status==='pass' && proofs[1].status!=='pass','前序证据或后续工作项已经变化。');
        result=workResult(await tasks.executeFollow(engine,agent,{contract,goalAdmission:admission},context.signal));
      } else if(action.strategyKey.startsWith('independent-check:')) {
        await tasks.nativeGoalVerify(engine,agent,{runId:view.runId,goalAdmission:admission},context.signal);
        result={operationId:context.operationId,contractDigest:context.contractDigest,status:'completed',usage:accounting(journal)};
      } else {
        need(action.workItemId===view.runId,'目标工作项已变化，请重读原票。');
        need(['ready','changes_requested'].includes(view.phase),'原工单在途、已中断或已停止，不能自动接管。');
        const actionName = action.strategyKey.startsWith('resume:') ? 'resume'
          : action.strategyKey.startsWith('rework:') ? 'rework' : 'dispatch';
        need(['dispatch','resume','rework'].includes(actionName),'目标策略没有可执行的原生动作。');
        result=workResult(await tasks.nativeGoalExecute(engine,agent,{runId:view.runId,action:actionName,goalAdmission:admission},context.signal));
      }
      context.signal?.throwIfAborted();
      need(!outstanding&&journal.calls.every(c=>c.status==='settled'),'原生请求未结算，工单的返回值不能代签。');
      if(hasLocalHold())result=heldResult();
      journal.status='settled';journal.outcome=result;save(contract,journal);return clone(result);
    } catch {
      // An explicit pre-submission refusal is different from losing an acknowledgment.
      if(hasLocalHold()&&!outstanding&&!context.signal?.aborted&&journal.calls.every(c=>c.status==='settled')){
        journal.status='settled';journal.outcome=heldResult();save(contract,journal);return clone(journal.outcome);
      }
      // Retain original call and intent evidence. Missing acknowledgment never authorizes replay.
      journal.status='unknown';journal.outcome=null;save(contract,journal);
      return {operationId:context.operationId,contractDigest:context.contractDigest,status:'unknown'};
    }
  }
  return {
    keepNativeReworkStalls:true,
    verificationReservation:free(),
    async observe({contract,signal}) {
      signal?.throwIfAborted();const view=snapshot(contract);
      return {factsVersion:facts(view),artifactDigest:view.artifactDigest,observations:evidence(contract,view)};
    },
    async choose({state}) {
      const {contract}=await store.read(state.objectiveId),view=snapshot(contract);
      if(contract.criteria.some(criterion=>criterion.required&&!methods.has(criterion.method)))return wait('waiting_external','UNSUPPORTED_GOAL_VERIFIER');
      if(contract.criteria.some(c=>c.required && (!workspaceCriterion(c,contract) ||
        (![fileMethod,followMethod,...businessMethods].includes(c.method) && !aggregateCriterion(c,contract)))))
        return wait('waiting_external','CRITERION_REQUIRES_BOUND_EVIDENCE','evidence');
      if(!view.liveAgent)return wait('waiting_external','ORIGINAL_AGENT_NOT_LIVE');
      if(view.modules.length||waitingForChannelAccounting(view))return channelAccountingWait();
      if(contract.recurrence&&view.periodUncreated){
        const spec=periodSpec(contract,state);
        if(!tasks.repeatSnapshot||!tasks.executeRepeat)return wait('waiting_external','RECURRENCE_DRIVER_UNAVAILABLE');
        return {workItemId:spec.runId,strategyKey:spec.key,reservation:clone(workReservation)};
      }
      if(view.runId===contract.source.rootRunId&&view.finalCloseoutKey&&typeof tasks.nativeGoalCloseout==='function'&&
        !state.excludedStrategies.includes(view.finalCloseoutKey))
        return {workItemId:view.runId,strategyKey:view.finalCloseoutKey,reservation:free()};
      // A reconciled correction writer may have committed its bytes before the
      // host lost the worker response. Continue only with the existing review
      // stage; the recovery action never calls the writer again.
      const prior=state.lastOperation,priorFix=decodeCorrection(prior?.action?.strategyKey),
        priorJournal=priorFix&&!priorFix.recovery&&prior?.status==='completed'?load(contract,prior.operationId):null,
        priorReceipt=priorFix&&!priorFix.recovery&&priorJournal?validExecutionReceipt(contract,prior,priorJournal,priorFix):null;
      if(priorReceipt&&!state.excludedStrategies.includes(`recover:${priorFix.index}:${priorFix.digest}`)){
        const spec=correctionSpec(contract,priorFix.index);
        if(spec&&view.repairs?.[priorFix.index]?.reviewed!==true){
          if(contract.budget.maxTokens!==null && workReservation.tokens===null || contract.budget.maxCostUsd!==null && workReservation.costUsd===null)
            return wait('waiting_budget','NATIVE_HARD_CAP_ESTIMATE_UNAVAILABLE');
          return {workItemId:spec.runId,strategyKey:`recover:${priorFix.index}:${priorFix.digest}`,reservation:clone(workReservation)};
        }
      }
      if(view.repairs?.[0] && !view.repairs[0].reviewed)return wait('waiting_external','JSON_CORRECTION_UNVERIFIED','evidence');
      if(view.reviewed) {
        const observations=evidence(contract,view);
        if(view.repairs?.length && tasks.executeFollow && tasks.followSnapshot){
          const i=observations[0].status==='pass'?1:0;
          const candidate=correctionAction(contract,i,view.originals[i],view.repairs[i]);
          if(candidate && !state.excludedStrategies.includes(candidate.strategyKey)){
            if(contract.budget.maxTokens!==null && workReservation.tokens===null || contract.budget.maxCostUsd!==null && workReservation.costUsd===null)
              return wait('waiting_budget','NATIVE_HARD_CAP_ESTIMATE_UNAVAILABLE');
            return {...candidate,reservation:clone(workReservation)};
          }
        }
        if(contract.criteria.some((c,i)=>c.required && [fileMethod,businessMethods[0]].includes(c.method) && observations[i].status!=='pass'))
          return wait('waiting_external',view.repairs?.[0]?'JSON_CORRECTION_UNVERIFIED':contract.criteria[0].method===businessMethods[0]?'JSON_FIELD_NOT_VERIFIED':'REVIEWED_ARTIFACT_MISSING_OR_CHANGED','evidence');
        const spec=followSpec(contract);
        if(spec && observations[1].status!=='pass'){
          if(!tasks.executeFollow || !tasks.followSnapshot)return wait('waiting_external','FOLLOWUP_DRIVER_UNAVAILABLE');
          if(waitingForChannelAccounting(view.child))return channelAccountingWait();
          if(view.child && view.child.phase!=='ready')return wait('waiting_external',view.repairs?.[1]?'NEXT_JSON_CORRECTION_UNVERIFIED':view.child.reviewed && spec.criterion.method===businessMethods[1]?'NEXT_JSON_FIELD_NOT_VERIFIED':'FOLLOWUP_REQUIRES_REVIEW','evidence');
          if(contract.budget.maxTokens!==null && workReservation.tokens===null || contract.budget.maxCostUsd!==null && workReservation.costUsd===null)
            return wait('waiting_budget','NATIVE_HARD_CAP_ESTIMATE_UNAVAILABLE');
          return {workItemId:spec.runId,strategyKey:spec.key,reservation:clone(workReservation)};
        }
        const check=contract.criteria.some(criterion=>criterion.required&&criterion.method==='native-independent-check');
        if(!check)return wait('waiting_external','REQUIRED_EVIDENCE_UNAVAILABLE');
        if(!view.verification?.configured)return wait('waiting_external','INDEPENDENT_CHECK_NOT_CONFIGURED');
        const key='independent-check:'+view.runId;
        if(state.lastOperation?.action.strategyKey===key||state.excludedStrategies.includes(key))
          return wait('waiting_external','INDEPENDENT_CHECK_REQUIRES_REVIEW');
        return {workItemId:view.runId,strategyKey:key,reservation:free()};
      }
      if(contract.budget.maxTokens!==null&&workReservation.tokens===null||contract.budget.maxCostUsd!==null&&workReservation.costUsd===null)
        return wait('waiting_external','NATIVE_HARD_CAP_ESTIMATE_UNAVAILABLE');
      let candidates;
      if(view.phase==='ready') candidates=['dispatch:primary:'+view.runId,'dispatch:retry:'+view.runId,
        'dispatch:replan:'+view.runId];
      else if(view.phase==='changes_requested') {
        // Each alias dispatched the same rework action. New child and review IDs do not improve the result.
        if(reworkStalls(state)>=2)return wait('blocked_no_progress',reworkNoProgress,'evidence');
        candidates=['rework:review-guided:'+contract.source.rootRunId];
      }
      else if(['blocked','interrupted'].includes(view.phase)&&view.canRetry) candidates=['resume:retry:'+view.runId,
        'resume:replan:'+view.runId,'resume:recover:'+view.runId];
      else return wait('waiting_external',view.phase==='paused'?'ORIGINAL_TICKET_PAUSED':'NATIVE_RECEIPT_OR_USER_RESUME_REQUIRED');
      const key=candidates.find(value=>!state.excludedStrategies.includes(value));
      if(!key)return wait('blocked_no_progress',strategyExhausted,'evidence');
      return {workItemId:view.runId,strategyKey:key,reservation:clone(workReservation)};
    },
    execute:(action,context)=>run(action,context),
    verify:(action,context)=>run(action,context,true),
    async reconcile(operation,{contract,signal}) {
      signal?.throwIfAborted();const journal=load(contract,operation.id);
      if(confirmed(journal))return clone({...journal.outcome,confirmed:true});
      const correction=decodeCorrection(operation.action?.strategyKey),spec=correction&&correctionSpec(contract,correction.index),
        receipts=Array.isArray(journal?.executionReceipts)?journal.executionReceipts:[];
      if(spec&&journal?.status==='started'&&Number.isSafeInteger(journal.operationVersion)&&receipts.length===1){
        const valid=validExecutionReceipt(contract,operation,journal,correction);
        if(valid)return {operationId:operation.id,contractDigest:contract.contractDigest,status:'completed',confirmed:true,usage:accounting(journal),
          executionReceipt:{callId:valid.receipt.callId,ticketId:valid.receipt.ticketId,stage:valid.receipt.stage,provider:valid.receipt.provider,runId:valid.receipt.runId,sessionId:valid.receipt.sessionId,
            files:valid.receipt.files.map(row=>({path:row.path,uri:row.uri,sha256:row.sha256}))}};
      }
      // If the worker lost the completion reply, only its immutable verdict
      // can settle this no-call operation. Neither cached phase nor a bare verdict is proof.
      if(operation.action?.strategyKey?.startsWith('final-closeout:')&&journal?.usageMath===2&&journal.calls.length===0&&
         journal.outcome===null&&journal.ownerEpoch===operation.ownerEpoch&&['started','unknown'].includes(journal.status)&&
         typeof store.readSnapshot==='function'){
        const snap=store.readSnapshot(),current=snap.read(contract.objectiveId);
        const active=current.state.operation;
        if(current.contract.contractDigest===contract.contractDigest&&current.state.ownerEpoch===operation.ownerEpoch&&
           active?.id===operation.id&&active.action.strategyKey===operation.action.strategyKey&&
           current.state.reservation?.operationId===operation.id&&['prepared','unknown'].includes(active.status)){
          const runId=contract.source.rootRunId;
          const verdicts=snap.frames.filter(f=>f.run_id===runId&&f.op==='verdict'&&f.payload.status==='done');
          const verdict=verdicts.length===1?verdicts[0]:null;
          const witness=verdict?.payload.goalCloseout&&goalCloseoutWitness(snap.frames,contract,active,verdict.payload,verdict.seq);
          if(witness&&same(witness,verdict.payload.goalCloseout))
            return {operationId:operation.id,contractDigest:contract.contractDigest,status:'completed',usage:free(),confirmed:true};
        }
      }
      return {operationId:operation.id,contractDigest:contract.contractDigest,status:'unknown'};
    },
  };
}
