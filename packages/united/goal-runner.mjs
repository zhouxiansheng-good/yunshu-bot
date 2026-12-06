import {decimalNet,decimalFigure,validCostCarry} from './goal-decimal.mjs';
import { createHash } from 'node:crypto';
import { evaluateGoalEvidence, validateGoalSchedule } from './goal-contract.mjs';
import { makeRecurringSchedule, recurrenceWindow,repeatRule,validateRecurrenceRule,periodSpec } from './goal-recurrence.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const need=(condition,message)=>{if(!condition)throw Error(message);};
const number=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0;
const integer=value=>Number.isSafeInteger(value)&&value>=0;
const text=value=>typeof value==='string'&&value.length>0&&value.length<=200;
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/u.test(value);
const parked=new Set(['waiting_external','waiting_capacity','waiting_budget','waiting_usage_reconciliation','blocked_no_progress']);
const terminal=new Set(['succeeded','cancelled','failed_terminal']);
const clone=value=>structuredClone(value);
const resources=['modelCalls','tokens','costUsd'];
const zero=()=>({attempts:0,modelCalls:0,tokens:0,costUsd:0});
class Superseded extends Error {constructor(state){super('目标运行已被并发更新。');this.state=state;}}
class OutdatedWake extends Error {constructor(state){super('唤醒信号已过期。');this.state=state;}}
const wakeKinds={waiting_external:['dependency','evidence'],waiting_capacity:['capacity'],waiting_budget:['budget'],
  waiting_usage_reconciliation:['usage'],blocked_no_progress:['evidence']};

function knownUsage(value,contract,allowCarry=false) {
  return value&&integer(value.modelCalls)&&
    (integer(value.tokens)||value.tokens===null&&contract.budget.maxTokens===null)&&
    (allowCarry&&Object.hasOwn(value,'costUsdExact')?validCostCarry(value.costUsd,value.costUsdExact):
      number(value.costUsd)||value.costUsd===null&&contract.budget.maxCostUsd===null);
}
// A terminal provider response may establish the outcome once. If only the bill is
// outstanding, another incomplete usage sample (even with a new timestamp) proves nothing.
export function advancesGoalReceipt(outcome,state,contract){
  return !!(state.operation&&outcome?.confirmed===true&&['completed','failed'].includes(outcome.status)&&
    outcome.operationId===state.operation.id&&outcome.contractDigest===contract.contractDigest&&
    (state.operation.status!=='usage_unknown'||knownUsage(outcome.usage,contract,true)));
}
function usageFields(value,allowCarry=false){
  return {modelCalls:value.modelCalls,tokens:value.tokens,costUsd:value.costUsd,
    ...(allowCarry&&Object.hasOwn(value,'costUsdExact')?{costUsdExact:value.costUsdExact}:{})};
}
function reservation(value,contract) {
  need(knownUsage(value,contract),'目标操作必须预约已计量资源的已知上界；未计量维度可保留 null。');
  return usageFields(value);
}
function actionOf(value,contract) {
  need(value&&['work','verify'].includes(value.kind)&&text(value.workItemId)&&text(value.strategyKey), '目标动作格式无效。');
  need(Object.keys(value).every(key=>['kind','workItemId','strategyKey','reservation','artifactDigest'].includes(key)), '目标动作不得携带任意脚本、验收或授权。');
  const action={kind:value.kind,workItemId:value.workItemId,strategyKey:value.strategyKey,reservation:reservation(value.reservation,contract)};
  if(value.kind==='verify') {need(digest(value.artifactDigest),'核验缺少当前产物摘要。');action.artifactDigest=value.artifactDigest;}
  return action;
}
function waitOf(value,factsVersion) {
  need(value&&parked.has(value.kind)&&text(value.reason),'目标等待原因无效。');
  need(value.until===undefined||value.until===null||number(value.until),'目标等待时限无效。');
  const wakeKind=value.wakeKind??wakeKinds[value.kind][0];
  need(wakeKinds[value.kind].includes(wakeKind),'目标等待与唤醒类别不匹配。');
  need(!['waiting_budget','waiting_usage_reconciliation','blocked_no_progress'].includes(value.kind)||value.until==null,
    '预算、用量和无进展不能靠时间自动恢复。');
  return {kind:value.kind,reason:value.reason,wakeKind,wakeVersion:factsVersion??null,lastWakeVersion:null,until:value.until??null};
}
// Old ledger frames authenticate the exact reducer projection. Only newly tagged
// outcome frames consume a wake cursor; replay of earlier frames stays byte-stable.
function waitForOperation(state,event,kind,reason) {
  const next=waitOf({kind,reason},state.observation?.factsVersion);
  if(event.receiptProtocol===2) {
    const prior=state.wait??state.wakeCheck;
    if(prior?.kind===kind&&prior.reason===reason)next.lastWakeVersion=prior.lastWakeVersion;
    state.wakeCheck=null;
  }
  state.wait=next;state.status=kind;
}
function costFits(state,cap,hold,math){
  if(cap===null)return true;
  const spent=math>=2?(state.costUsdExact??state.usage.costUsd):state.usage.costUsd;
  if(spent===null||!number(hold))return false;
  return math>=2?!decimalNet([cap],[spent,hold]).startsWith('-'):number(spent)&&spent+hold<=cap;
}
function budgetFits(state,contract,estimate,math) {
  const budget=contract.budget;
  return state.usage.attempts+1<=budget.maxAttempts &&
    state.usage.modelCalls+estimate.modelCalls<=budget.maxModelCalls &&
    (budget.maxTokens===null||integer(state.usage.tokens)&&integer(estimate.tokens)&&state.usage.tokens+estimate.tokens<=budget.maxTokens) &&
    costFits(state,budget.maxCostUsd,estimate.costUsd,math);
}
function evaluate(contract,observation) {
  need(observation&&text(observation.factsVersion)&&Array.isArray(observation.observations),'目标观察格式无效。');
  need(observation.artifactDigest===null||digest(observation.artifactDigest),'目标观察缺少有效产物摘要。');
  const evaluation=evaluateGoalEvidence(contract,observation.observations);
  if(evaluation.eligible)need(digest(observation.artifactDigest),'满足条件的观察必须绑定产物摘要。');
  return {factsVersion:observation.factsVersion,artifactDigest:observation.artifactDigest,evaluation};
}

// A one-shot window is not an ordinary retry/backoff: evidence or capacity cannot release it.
export const effectiveGoalSchedule=({contract,state})=>state.scheduleChange?.window??contract.schedule??state.repeat?.current??null;
export const goalScheduleVersion=state=>state.scheduleChange?.version??1;
const isLaterScheduleSource=(source,prior)=>source?.sessionId===prior.sessionId&&
  text(source?.messageId)&&source.messageId!==prior.messageId&&integer(source.sourceSeq)&&source.sourceSeq>prior.sourceSeq;
const scheduleWait=schedule=>({kind:'waiting_schedule',reason:'SCHEDULE_NOT_DUE',
  wakeKind:'schedule',until:schedule.notBefore});
function rememberPeriod(state,period){
  state.repeat.last=period;
  // The authority log keeps every transition. The board receives only the
  // most recent receipts so an indefinitely recurring plan stays bounded.
  state.repeat.recentPeriods=[...(state.repeat.recentPeriods??[]),period].slice(-20);
}

/** Runtime projection only. Contract criteria and authorization remain in the authoritative ledger. */
export function initialGoalRun(contract) {
  need(contract&&contract.state==='configured'&&text(contract.objectiveId)&&digest(contract.contractDigest),'目标契约尚未配置。');
  need(integer(contract.budget?.maxAttempts)&&contract.budget.maxAttempts>0&&integer(contract.budget.maxModelCalls)&&contract.budget.maxModelCalls>0,'目标预算无效。');
  const repeating=contract.recurrence?makeRecurringSchedule(contract.recurrence):null;
  return {schema:1,objectiveId:contract.objectiveId,contractDigest:contract.contractDigest,version:0,ownerEpoch:1,
    status:contract.schedule||repeating?'waiting_schedule':'ready',updatedAt:0,usage:zero(),reservation:null,operation:null,lastOperation:null,observation:null,
    bestPassedCount:0,awaitingProgress:null,noProgressActions:0,strategyStalls:{},excludedStrategies:[],
    wait:contract.schedule||repeating?scheduleWait(contract.schedule??repeating):null,wakeCheck:null,
    ...(contract.schedule||repeating?{scheduleOutcome:'armed'}:{}),
    ...(repeating?{repeat:{version:1,current:{periodKey:new Date(repeating.notBefore).toISOString(),notBefore:repeating.notBefore,expiresAt:repeating.expiresAt},last:null,recentPeriods:[]}}:{} )};
}

/** Pure replay: event.at is the only clock; no random IDs or mutable contract copies. */
export function reduceGoalRun(previous,event,{contract,budgetMath=1}) {
  need(previous?.schema===1&&previous.objectiveId===contract.objectiveId&&previous.contractDigest===contract.contractDigest,'目标运行与当前契约不匹配。');
  need(event&&typeof event.type==='string'&&number(event.at),'目标事件缺少类型或时间。');
  const state=clone(previous),at=event.at,schedule=effectiveGoalSchedule({contract,state});
  switch(event.type) {
    case 'start':
      need(state.status==='ready'||event.resume===true&&state.status==='paused_by_user','目标不能自动恢复暂停或终态。');
      if(state.scheduleOutcome==='armed'){
        state.status='waiting_schedule';state.wait=scheduleWait(schedule);
      }else{state.status='active';state.wait=null;}
      break;
    case 'schedule_due': {
      need(state.status==='waiting_schedule'&&state.scheduleOutcome==='armed'&&schedule&&!state.operation,
        '原定时未启用或已领取。');
      need(at>=schedule.notBefore,'原定时尚未到时。');
      if(contract.recurrence){
        const current=state.repeat?.current,rule=repeatRule(contract,state);
        need(current&&(!event.periodKey||event.periodKey===current.periodKey),'周期期次已经变化，请重读原单。');
        if(rule.missedPolicy==='merge'){
          const merged=recurrenceWindow(rule,at,{latest:true});
          if(merged&&merged.notBefore>current.notBefore){
            rememberPeriod(state,{...current,status:'merged',through:merged.periodKey,updatedAt:at});
            state.repeat.current=merged;
          }
        }
        const chosen=state.repeat.current;
        if(at>=chosen.expiresAt){
          rememberPeriod(state,{...chosen,status:'expired',updatedAt:at});
          state.repeat.current=recurrenceWindow(rule,chosen.notBefore+1);
          state.status=state.repeat.current?'waiting_schedule':'cancelled';
          state.scheduleOutcome=state.repeat.current?'armed':'expired';
          state.wait=state.repeat.current?scheduleWait(state.repeat.current):null;
        }else{
          state.status='active';state.scheduleOutcome='claimed';state.wait=null;
          state.repeat.current={...chosen,inputVersion:periodSpec(contract,state).inputVersion};
        }
        break;
      }
      state.wait=null;
      if(at>=schedule.expiresAt){state.status='cancelled';state.scheduleOutcome='expired';}
      else{state.status='active';state.scheduleOutcome='claimed';}
      break;
    }
    case 'repeat_changed':
    case 'repeat_resumed': {
      need(contract.recurrence&&!state.operation&&!state.reservation&&state.scheduleOutcome==='armed','周期原操作未结算，不能改期或恢复。');
      const repeat=state.repeat,prior=repeat.change?.source??repeat.resume?.source??contract.authorizationRef;
      need(event.scheduleVersion===repeat.version&&isLaterScheduleSource(event.source,prior),'周期版本或原聊天来源已经变化。');
      const resuming=event.type==='repeat_resumed';
      need(resuming?state.status==='paused_by_user':state.status==='waiting_schedule','周期当前状态不能改期或恢复。');
      const rule=resuming?repeatRule(contract,state):validateRecurrenceRule(event.rule);
      const next=recurrenceWindow(rule,resuming?at+1:rule.anchor);
      need(next&&next.notBefore>at,'周期恢复或改期必须有未来有效期次。');
      if(resuming)repeat.resume={source:event.source,version:repeat.version,requestVersion:event.scheduleVersion};
      else repeat.change={source:event.source,rule,version:repeat.version+1,requestVersion:event.scheduleVersion};
      repeat.version++;repeat.current=next;
      state.ownerEpoch++;state.status='waiting_schedule';state.scheduleOutcome='armed';state.wait=scheduleWait(next);break;
    }
    case 'repeat_cancelled': {
      need(contract.recurrence&&!state.operation&&!state.reservation&&state.scheduleOutcome==='armed'&&
        ['waiting_schedule','paused_by_user'].includes(state.status),'周期已有在途工序，请先暂停并对账。');
      need(event.scheduleVersion===state.repeat.version&&isLaterScheduleSource(event.source,state.repeat.change?.source??contract.authorizationRef),'周期取消版本或来源无效。');
      state.repeat.cancel={source:event.source,requestVersion:event.scheduleVersion};state.ownerEpoch++;state.status='cancelled';state.scheduleOutcome='cancelled';state.wait=null;break;
    }
    case 'schedule_rescheduled': {
      const version=goalScheduleVersion(state),prior=state.scheduleChange?.source??contract.authorizationRef;
      need(schedule&&state.status==='waiting_schedule'&&state.scheduleOutcome==='armed'&&!state.operation&&at<schedule.expiresAt,
        '只可改期未领取、未暂停且未过期的计划。');
      need(event.scheduleVersion===version&&integer(version+1),'定时改期所用版本已失效。');
      need(isLaterScheduleSource(event.source,prior),'定时改期缺少原主聊天来源。');
      const window=validateGoalSchedule(event.window);
      need(at<window.notBefore&&(window.notBefore!==schedule.notBefore||window.expiresAt!==schedule.expiresAt),
        '新时间窗必须在未来且与当前窗口不同。');
      // Keep the original contract/authorization and budget immutable. The newer window is replayed
      // from this event; its owner epoch also fences callbacks already queued for the original window.
      state.scheduleChange={version:version+1,source:event.source,window};
      state.ownerEpoch++;state.wait=scheduleWait(window);
      break;
    }
    case 'schedule_resumed': {
      const prior=[contract.authorizationRef,state.scheduleChange?.source,state.scheduleResume?.source]
        .filter(Boolean).reduce((left,right)=>left.sourceSeq>right.sourceSeq?left:right);
      need(schedule&&state.status==='paused_by_user'&&state.scheduleOutcome==='armed'&&!state.operation&&at<schedule.notBefore,
        '只可恢复仍在未来且未领取的原计划。');
      need(event.pauseVersion===state.version&&isLaterScheduleSource(event.source,prior),'恢复定时需当前暂停版本与原主聊来源。');
      state.scheduleResume={source:event.source,pauseVersion:event.pauseVersion,window:schedule};
      state.ownerEpoch++;state.status='waiting_schedule';state.wait=scheduleWait(schedule);
      break;
    }
    case 'schedule_cancelled':
      need(schedule&&state.scheduleOutcome==='armed'&&!state.operation&&
        ['waiting_schedule','paused_by_user'].includes(state.status),'该定时已领取或结束，不能当作未派发取消。');
      need((event.scheduleVersion??1)===goalScheduleVersion(state),'定时取消所用版本已失效。');
      need(isLaterScheduleSource(event.source,state.scheduleChange?.source??contract.authorizationRef),'定时取消缺少原主聊天来源。');
      state.ownerEpoch++;state.status='cancelled';state.scheduleOutcome='cancelled';state.wait=null;
      break;
    case 'pause':
      need(!terminal.has(state.status),'目标已结束。');
      state.ownerEpoch++;state.status='paused_by_user';state.wait=null;
      if(state.operation)state.operation.status='unknown';break;
    case 'takeover': {
      // A new host epoch may claim a parked goal only after the prior writer
      // has drained and no native effect is in flight. The durable ledger, not
      // an in-memory worker, is the fence that invalidates the old writer.
      need(!terminal.has(state.status)&&state.status!=='paused_by_user'&&!state.operation,
        '目标仍有在途写入或已经停止，不能切换执行代际。');
      need(!['ready','waiting_budget','waiting_usage_reconciliation'].includes(state.status),
        '目标当前状态不允许后台接续。');
      state.ownerEpoch++;
      // New hosts claim writer ownership, not permission to bypass a parked wait.
      // Untagged historic takeovers must still reproduce their authenticated digest.
      if(state.status!=='waiting_schedule'&&(event.keepWait!==true||!parked.has(state.status)||!state.wait)) {
        state.status='active';state.wait=null;state.wakeCheck=null;
      }
      break;
    }
    case 'observed': {
      need(state.status==='active'&&!state.operation,'当前目标不能接收新的工作观察。');
      const observation=evaluate(contract,event.observation);
      if(state.wakeCheck) {
        const wait=state.wakeCheck;state.wakeCheck=null;
        const unchanged=observation.factsVersion===wait.wakeVersion;
        const released=event.workspaceReleased===true&&wait.reason==='WORKSPACE_RECONCILIATION_REQUIRED';
        if(unchanged&&!released&&!(wait.until!==null&&at>=wait.until)) {
          state.wait=wait;state.status=wait.kind;break;
        }
        // A workspace slot freeing up is not evidence that an old strategy improved.
        if(!released||!unchanged){
          // A native rework keeps its stall count through availability changes; only a newly
          // satisfied criterion below resets it. Untagged ledger events replay the old rule.
          const keep=key=>event.keepNativeReworkStalls===true&&key.startsWith('rework:');
          state.strategyStalls=Object.fromEntries(Object.entries(state.strategyStalls).filter(([key])=>keep(key)));
          state.noProgressActions=Object.values(state.strategyStalls).reduce((a,b)=>a+b,0);
          state.excludedStrategies=state.excludedStrategies.filter(keep);
        }
      }
      const passed=observation.evaluation.criteria.filter(row=>row.required&&row.status==='pass').length;
      if(passed>state.bestPassedCount) {
        state.bestPassedCount=passed;state.noProgressActions=0;state.strategyStalls={};state.excludedStrategies=[];
      } else if(state.awaitingProgress) {
        const key=state.awaitingProgress.strategyKey;
        state.strategyStalls[key]=(state.strategyStalls[key]??0)+1;state.noProgressActions++;
        if(state.strategyStalls[key]>=2&&!state.excludedStrategies.includes(key))state.excludedStrategies.push(key);
      }
      state.awaitingProgress=null;state.observation=observation;
      break;
    }
    case 'operation_prepared': {
      need(state.status==='active'&&!state.operation,'目标已有在途操作或当前不可执行。');
      const action=actionOf(event.action,contract);
      need(text(event.operationId)&&!state.excludedStrategies.includes(action.strategyKey),'目标操作标识无效或策略已排除。');
      if(action.kind==='verify')need(state.observation?.evaluation.eligible&&state.observation.artifactDigest===action.artifactDigest,'必过条件尚未满足，不能整体核验。');
      if(!budgetFits(state,contract,action.reservation,budgetMath)) {
        state.wait=waitOf({kind:'waiting_budget',reason:'BUDGET_RESERVATION_DENIED'},state.observation?.factsVersion);
        state.status=state.wait.kind;break;
      }
      state.reservation={operationId:event.operationId,...action.reservation};
      state.operation={id:event.operationId,action,ownerEpoch:state.ownerEpoch,status:'prepared',at};
      state.usage.attempts++;break;
    }
    case 'operation_unknown':
      need(state.operation?.id===event.operationId,'未知结果未匹配原操作。');
      state.operation.status='unknown';
      waitForOperation(state,event,'waiting_external','OPERATION_OUTCOME_UNKNOWN');break;
    case 'operation_result': {
      need(state.status!=='paused_by_user'&&state.operation?.id===event.operationId,'执行结果未匹配当前操作。');
      need(['completed','failed'].includes(event.status),'执行结果不是可确认终态。');
      if(!knownUsage(event.usage,contract,budgetMath===3)) {
        state.operation.status='usage_unknown';
        waitForOperation(state,event,'waiting_usage_reconciliation','USAGE_UNKNOWN');break;
      }
      const operation=state.operation;
      for(const key of resources){
        if(key!=='costUsd'||budgetMath<2){state.usage[key]=state.usage[key]===null||event.usage[key]===null?null:state.usage[key]+event.usage[key];continue;}
        const prior=state.costUsdExact??state.usage.costUsd,actual=(budgetMath===3?event.usage.costUsdExact:null)??event.usage.costUsd;
        const amount=prior===null||actual===null?null:decimalFigure(decimalNet([prior,actual]));
        state.usage.costUsd=amount?.value??null;
        // Only non-representable totals need a carry; it participates in all future priced events.
        if(amount?.text)state.costUsdExact=amount.text;else delete state.costUsdExact;
      }
      state.lastOperation={...operation,status:event.status,usage:usageFields(event.usage,budgetMath===3)};
      state.awaitingProgress={strategyKey:operation.action.strategyKey,operationId:operation.id};
      state.operation=null;state.reservation=null;state.wait=null;state.status='active';
      if(event.receiptProtocol===2)state.wakeCheck=null;
      if(!budgetFits(state,contract,{modelCalls:0,tokens:0,costUsd:0},budgetMath)&&
          (state.usage.modelCalls>contract.budget.maxModelCalls || contract.budget.maxTokens!==null&&state.usage.tokens>contract.budget.maxTokens ||
           (budgetMath>=2?!costFits(state,contract.budget.maxCostUsd,0,2):contract.budget.maxCostUsd!==null&&state.usage.costUsd>contract.budget.maxCostUsd))) {
        state.wait=waitOf({kind:'waiting_budget',reason:'BUDGET_OVERRUN'},state.observation?.factsVersion);state.status=state.wait.kind;
      }
      if(operation.action.kind==='verify'&&event.status==='completed') {
        const proof=event.verification;
        need(proof?.independent===true&&proof.operationId===operation.id&&proof.contractDigest===contract.contractDigest&&
          proof.artifactDigest===operation.action.artifactDigest&&evaluateGoalEvidence(contract,proof.observations).eligible,
          '整体成功缺少当前独立核验回执。');
        // Settle usage and publish success in the same authoritative event.
        // A crash after commit can replay this proof without paying for verification again.
        if(state.status==='active') {
          if(contract.recurrence){
            const current=state.repeat.current,next=recurrenceWindow(repeatRule(contract,state),current.notBefore+1),spec=periodSpec(contract,state);
            rememberPeriod(state,{...current,runId:spec.runId,status:'succeeded',operationId:operation.id,artifactDigest:proof.artifactDigest,updatedAt:at});
            state.repeat.current=next;state.status=next?'waiting_schedule':'succeeded';state.scheduleOutcome=next?'armed':'ended';state.wait=next?scheduleWait(next):null;
            state.observation=null;state.bestPassedCount=0;state.noProgressActions=0;state.strategyStalls={};state.excludedStrategies=[];
          }else state.status='succeeded';
          state.awaitingProgress=null;
        }
      }
      break;
    }
    case 'waited':
      need(state.status==='active'&&!state.operation,'在途操作必须先对账。');
      state.wait=waitOf(event.wait,state.observation?.factsVersion);state.status=state.wait.kind;break;
    case 'woken':
      need(parked.has(state.status)&&state.wait,'目标不在等待。');
      need(!['waiting_budget','waiting_usage_reconciliation'].includes(state.status),'预算需显式迁移，用量只能对账。');
      need(event.wake?.kind===state.wait.wakeKind&&text(event.wake.version)&&event.wake.version!==state.wait.wakeVersion&&
        event.wake.version!==state.wait.lastWakeVersion ||
        state.wait.until!==null&&at>=state.wait.until,'没有匹配类别的新版本或已到期退避。');
      // Reservation/unknown usage cannot be reset by a wake-up event.
      state.wakeCheck={...state.wait,lastWakeVersion:event.wake?.version??state.wait.lastWakeVersion};state.status='active';state.wait=null;break;
    case 'reconciliation_requested':
      need(state.status==='waiting_usage_reconciliation'&&state.operation&&event.wake?.kind==='usage'&&
        text(event.wake.version)&&event.wake.version!==state.wait.wakeVersion&&event.wake.version!==state.wait.lastWakeVersion,
        '用量对账需要新的用量回执版本。');
      state.wait.lastWakeVersion=event.wake.version;break;
    default:throw Error('未知目标事件。');
  }
  state.version++;state.updatedAt=at;return state;
}

/**
 * Trusted host adapter only; this module is not registered as a model tool.
 * observe/choose/reconcile must not call a model, spend provider quota or mutate
 * external state. Model work (including model verification) must be represented
 * by a reserved execute/verify operation and report all usage. Literal model JSON
 * is never trusted evidence. G2 takeover/daemon/production adapters are not here.
 * pause() fences and signals cancellation; it does not acknowledge writer drain.
 */
export function createGoalRunner({store,driver,clock=Date.now,maxTicks=8}) {
  need(store&&typeof store.read==='function'&&typeof store.update==='function','目标存储接口无效。');
  need(driver&&['observe','choose','execute','verify'].every(key=>typeof driver[key]==='function'),'目标适配器不完整。');
  need(Number.isSafeInteger(maxTicks)&&maxTicks>0&&maxTicks<=100,'目标本地推进上限无效。');
  const running=new Map(),controllers=new Map();
  const read=async id=>{const snapshot=await store.read(id);need(snapshot?.contract&&snapshot.state,'目标不存在。');return snapshot;};
  const update=async(id,snapshot,event)=>{
    try {return await store.update(id,{expectedVersion:snapshot.state.version,ownerEpoch:snapshot.state.ownerEpoch,
      contractDigest:snapshot.contract.contractDigest,event:{...event,at:clock(),
        ...(['operation_unknown','operation_result'].includes(event.type)?{receiptProtocol:2}:{})}});}
    catch(error) {
      const latest=await read(id);
      if(latest.state.version!==snapshot.state.version||latest.state.ownerEpoch!==snapshot.state.ownerEpoch||
          latest.contract.contractDigest!==snapshot.contract.contractDigest)throw new Superseded(latest.state);
      throw error;
    }
  };
  const current=async(id,snapshot)=>{
    const latest=await read(id);
    return latest.state.ownerEpoch===snapshot.state.ownerEpoch&&latest.contract.contractDigest===snapshot.contract.contractDigest;
  };
  async function result(id,snapshot,operation,outcome) {
    if(!outcome||!['completed','failed'].includes(outcome.status)||outcome.operationId!==operation.id||
      outcome.contractDigest!==snapshot.contract.contractDigest)
      return update(id,snapshot,{type:'operation_unknown',operationId:operation.id});
    let status=outcome.status;
    if(operation.action.kind==='verify'&&status==='completed') {
      try {
        need(outcome.independent===true&&outcome.contractDigest===snapshot.contract.contractDigest&&
          outcome.artifactDigest===operation.action.artifactDigest,'整体核验身份或版本不匹配。');
        need(evaluateGoalEvidence(snapshot.contract,outcome.observations).eligible,'整体核验未通过。');
      } catch {status='failed';}
    }
    return update(id,snapshot,{type:'operation_result',operationId:operation.id,status,
      usage:knownUsage(outcome.usage,snapshot.contract,true)?usageFields(outcome.usage,true):null,
      ...(operation.action.kind==='verify'&&status==='completed'?{verification:{independent:true,
        operationId:outcome.operationId,contractDigest:outcome.contractDigest,
        artifactDigest:outcome.artifactDigest,observations:outcome.observations}}:{})});
  }
  async function step(id,{wake,signal,admissionSignal}={}) {
    let snapshot=await read(id),state=snapshot.state;
    const fence=snapshot;
    // A probe can race a new wait on the same ticket before the host queue runs.
    // Match its original ledger snapshot, not just the reusable 'capacity' kind.
    if(wake?.basis&&(wake.basis.version!==state.version||wake.basis.epoch!==state.ownerEpoch||
        wake.basis.contract!==snapshot.contract.contractDigest))throw new OutdatedWake(state);
    try {
    if(signal?.aborted||admissionSignal?.aborted||terminal.has(state.status)||state.status==='paused_by_user'||state.status==='stale_contract')return state;
    if(state.status==='ready') {state=await update(id,snapshot,{type:'start'});snapshot=await read(id);}
    if(state.status==='waiting_schedule'){
      if(signal?.aborted||admissionSignal?.aborted||clock()<effectiveGoalSchedule(snapshot).notBefore)return state;
      state=await update(id,snapshot,{type:'schedule_due'});snapshot=await read(id);
    }
    if(parked.has(state.status)) {
      if(admissionSignal?.aborted)return snapshot.state;
      const wait=state.wait;
      if(state.status==='waiting_budget')return state;
      const relevant=wake?.kind===wait.wakeKind&&text(wake.version)&&wake.version!==wait.wakeVersion&&wake.version!==wait.lastWakeVersion;
      if(!relevant&&!(wait.until!==null&&clock()>=wait.until))return state;
      if(state.status!=='waiting_usage_reconciliation') {
        state=await update(id,snapshot,{type:'woken',...(wake?{wake}:{})});snapshot=await read(id);
      } else {
        state=await update(id,snapshot,{type:'reconciliation_requested',wake});snapshot=await read(id);
      }
    }
    if(admissionSignal?.aborted)return snapshot.state;
    if(state.status!=='active'&&state.status!=='waiting_usage_reconciliation')return state;
    const controller=new AbortController();controllers.set(id,controller);
    // Closing admissions must not cancel a reservation already committed by this step.
    const combined=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
    try {
      if(state.operation) {
        if(typeof driver.reconcile!=='function')return state.status==='waiting_usage_reconciliation'?state:
          await update(id,snapshot,{type:'operation_unknown',operationId:state.operation.id});
        let outcome;
        try {outcome=await driver.reconcile(state.operation,{contract:snapshot.contract,state,signal:combined});}
        catch {outcome=null;}
        if(!await current(id,fence)||combined.aborted)return (await read(id)).state;
        // "Not found" is not proof the previous writer/effect never ran.
        if(outcome?.confirmed!==true||!['completed','failed'].includes(outcome.status)||
            outcome.operationId!==state.operation.id||outcome.contractDigest!==snapshot.contract.contractDigest)
          return state.status==='waiting_usage_reconciliation'?state:
            await update(id,snapshot,{type:'operation_unknown',operationId:state.operation.id});
        return await result(id,snapshot,state.operation,outcome);
      }
      const observation=await driver.observe({contract:snapshot.contract,state,signal:combined});
      if(!await current(id,fence)||combined.aborted||admissionSignal?.aborted)return (await read(id)).state;
      const workspaceReleased=wake?.workspaceReleased===true&&state.wakeCheck?.reason==='WORKSPACE_RECONCILIATION_REQUIRED';
      const keepNativeReworkStalls=state.wakeCheck&&driver.keepNativeReworkStalls===true&&Object.keys(state.strategyStalls).some(key=>key.startsWith('rework:'));
      state=await update(id,snapshot,{type:'observed',observation,...(workspaceReleased?{workspaceReleased}: {}),
        ...(keepNativeReworkStalls?{keepNativeReworkStalls}: {})});snapshot=await read(id);
      if(admissionSignal?.aborted)return snapshot.state;
      if(state.status!=='active')return state;
      let action;
      if(state.observation.evaluation.eligible) {
        action={kind:'verify',workItemId:'final-verification',strategyKey:'final-verification',
          artifactDigest:state.observation.artifactDigest,reservation:driver.verificationReservation??{modelCalls:0,tokens:0,costUsd:0}};
      } else {
        const chosen=await driver.choose({gaps:state.observation.evaluation.missing,state,signal:combined});
        if(!await current(id,fence)||combined.aborted||admissionSignal?.aborted)return (await read(id)).state;
        if(chosen?.wait)return await update(id,snapshot,{type:'waited',wait:chosen.wait});
        action=actionOf({kind:'work',...chosen},snapshot.contract);
      }
      if(state.excludedStrategies.includes(action.strategyKey))return await update(id,snapshot,{type:'waited',
        wait:{kind:'blocked_no_progress',reason:'STRATEGY_ALREADY_EXCLUDED'}});
      const operationId='operation-'+hash([id,state.ownerEpoch,state.version,action]);
      if(admissionSignal?.aborted)return snapshot.state;
      state=await update(id,snapshot,{type:'operation_prepared',operationId,action});snapshot=await read(id);state=snapshot.state;
      if(state.status!=='active'||state.operation?.id!==operationId||!await current(id,fence)||combined.aborted)return (await read(id)).state;
      const operation=state.operation;
      let outcome;
      try {
        const context={operationId,contractDigest:snapshot.contract.contractDigest,epoch:state.ownerEpoch,
          contract:snapshot.contract,state,signal:combined};
        outcome=await (action.kind==='verify'?driver.verify(action,context):driver.execute(action,context));
      } catch {outcome=null;}
      if(!await current(id,fence)||combined.aborted)return (await read(id)).state;
      return await result(id,snapshot,operation,outcome);
    } finally {if(controllers.get(id)===controller)controllers.delete(id);}
    } catch(error) {if(error instanceof Superseded)return error.state;throw error;}
  }
  function single(id,work) {
    if(running.has(id))return running.get(id);
    const task=Promise.resolve().then(work).catch(error=>{if(error instanceof OutdatedWake)return error.state;throw error;});
    running.set(id,task);
    task.finally(()=>{if(running.get(id)===task)running.delete(id);}).catch(()=>{});return task;
  }
  return {
    tick:(id,options)=>single(id,()=>step(id,options)),
    start:(id,{wake,signal,admissionSignal}={})=>single(id,async()=>{
      let state;
      for(let count=0;count<maxTicks;count++) {
        // A wake applies once; force cancellation and closed admissions span the run.
        state=await step(id,{wake:count===0?wake:undefined,signal,admissionSignal});
        if(signal?.aborted||admissionSignal?.aborted||state.status!=='active')break;
      }
      if(!signal?.aborted&&['unknown','usage_unknown'].includes(state?.operation?.status)){
        try{await store.runFrozenRegistration?.(id,state);}catch(e){if(e?.code!=='ENGINE_BUSY')throw e;}
      }
      return state;
    }),
    pause:async id=>{
      controllers.get(id)?.abort();
      for(let attempt=0;attempt<3;attempt++) {
        const snapshot=await read(id);
        if(terminal.has(snapshot.state.status)||snapshot.state.status==='paused_by_user')return snapshot.state;
        try {
          const state=await update(id,snapshot,{type:'pause'});
          if(state.status==='paused_by_user'||terminal.has(state.status))return state;
        } catch(error) {if(!(error instanceof Superseded))throw error;}
      }
      throw Error('目标暂停存在并发更新，请重读原目标。');
    },
  };
}
