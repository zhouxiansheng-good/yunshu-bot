// Internal host controller. Only admission uses a current direct-human turn;
// background work retains the original grant and never manufactures user input.
import {heldReservation} from './goal-frozen-registration.mjs';
import {captureRoutes,captureBackupRoutes} from './goal-member-route.mjs';
import {boardId,deriveObjectiveId,validateGoalSchedule} from './goal-contract.mjs';
import {makeRecurringSchedule,validateRecurrenceRule,repeatPlanView,repeatRule,recurrenceWindow} from './goal-recurrence.mjs';
import {boardReceipts} from './goal-board-receipts.mjs';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {bindBusiness,businessMethods,explainBusinessWait,userText} from './goal-business.mjs';
import {consentLine,followCriterion} from './goal-followup.mjs';
import { createHash } from 'node:crypto';
import { LedgerV2, canonical } from './task-engine/bin/ledger-v2.mjs';
import { createGoalLedgerStore } from './goal-ledger.mjs';
import { createGoalRunner, advancesGoalReceipt,effectiveGoalSchedule,goalScheduleVersion } from './goal-runner.mjs';
import { channelAccountingUnavailable, createGoalNativeDriver, isNativeReworkStopped } from './goal-native.mjs';
import { uuidFor } from './chat-plan.mjs';
import { createGoalSupervisor } from './goal-supervisor.mjs';
import {isRootChat} from './human-choice.mjs';

const need = (ok, code, message) => { if (!ok) throw Object.assign(new Error(message), {code}); };
const sha = value => createHash('sha256').update(canonical(value)).digest('hex');
const same = (a, b) => canonical(a) === canonical(b);
const text = value => typeof value === 'string' && value.trim().length > 0;
const keyFor = path => process.platform === 'win32' ? path.toLowerCase() : path;
const iso=ms=>new Date(ms).toISOString();
const scheduleCancelConfirmation=(runId,version)=>'取消定时 '+runId+(version>1?' '+version:'');
const scheduleRescheduleConfirmation=(runId,version,window)=>'改期定时 '+runId+' '+version+' '+iso(window.notBefore)+' '+iso(window.expiresAt);
const scheduleResumeConfirmation=(runId,version,window)=>'恢复定时 '+runId+' '+version+' '+iso(window.notBefore)+' '+iso(window.expiresAt);
function parseScheduleWindow(runAt,deadline,now){
  const notBefore=Date.parse(runAt),expiresAt=Date.parse(deadline);
  need(Number.isFinite(notBefore)&&Number.isFinite(expiresAt)&&iso(notBefore)===runAt&&iso(expiresAt)===deadline&&
    now<notBefore&&notBefore<expiresAt,'INVALID_SCHEDULE','请提供两个 UTC 时间（如 2026-11-28T10:00:00.000Z）：未来执行时间和更晚的截止。');
  return validateGoalSchedule({notBefore,expiresAt});
}
const scheduleConfirmation=(runId,schedule)=>'启用定时 '+runId+' '+iso(schedule.notBefore)+' '+iso(schedule.expiresAt);
const recurrenceConfirmation=(runId,rule)=>'启用周期 '+runId+' '+JSON.stringify(rule);
const repeatChangeConfirmation=(runId,version,rule)=>'改期周期 '+runId+' '+version+' '+canonical(rule);
const repeatResumeConfirmation=(runId,version)=>'恢复周期 '+runId+' '+version;
const repeatCancelConfirmation=(runId,version)=>'取消周期 '+runId+' '+version;
function scheduleDraftView(runId,schedule){
  return {schedule:{kind:'once',...schedule,outcome:'draft'},
    confirmation:scheduleConfirmation(runId,schedule),nextAction:'enable_once'};
}
const defaults = {maxAttempts:32, maxModelCalls:128, maxTokens:null, maxCostUsd:null};
const resourceKeys = Object.keys(defaults);
const stopped = new Set(['succeeded','cancelled','failed_terminal','paused_by_user']);
const parked = new Set(['waiting_schedule','waiting_external','waiting_capacity','waiting_budget','waiting_usage_reconciliation','blocked_no_progress']);
const waitingForAccounting=state=>state?.status==='waiting_external'&&state.wait?.reason===channelAccountingUnavailable&&
  state.operation===null&&state.reservation===null;
const channelWaitDetail='所需渠道尚未接入用量计量。接入前不会发起新的渠道调用，无需重试。';
const passiveWaitDetail=state=>state?.status==='waiting_schedule'?'定时尚未到点，无需操作。':
  waitingForAccounting(state)?channelWaitDetail:isNativeReworkStopped(state)?
  '同一路线已返工两次，仍未通过验收。没有新的验收依据，不会自动再派。':null;

// Cordis throws when an optional service is accessed as a property. Tests use a
// plain object, so keep the fallback only for non-Cordis fixtures.
function optionalService(ctx, name) {
  const shape={agents:'get'}[name];
  let value;
  try { value=typeof ctx?.get==='function' ? ctx.get(name) : undefined; } catch {}
  if(value && (!shape || typeof value[shape]==='function')) return value;
  try {
    value=ctx?.[name];
    if(value && (!shape || typeof value[shape]==='function')) return value;
  } catch {}
  return undefined;
}

function originalGrantEvent(session, grant) {
  if(typeof session.isOwnSeq!=='function'||typeof session.eventAt!=='function'||!session.isOwnSeq(grant.sourceSeq))return false;
  const original=session.eventAt(grant.sourceSeq);
  return original?.type==='user/message'&&original.data?.source?.kind==='user'&&
    !original.data.source.rpcId?.startsWith('ys-task:')&&original.data.id===grant.messageId;
}
const scheduleGrantIntact=(session,{contract,state})=>{
  if(contract.recurrence){
    const change=state.repeat.change,resume=state.repeat.resume;
    return originalGrantEvent(session,contract.authorizationRef)&&
      (!change||originalGrantEvent(session,change.source)&&userText(session.eventAt(change.source.sourceSeq)?.data?.content)===repeatChangeConfirmation(contract.source.rootRunId,change.version-1,change.rule))&&
      (!resume||originalGrantEvent(session,resume.source)&&userText(session.eventAt(resume.source.sourceSeq)?.data?.content)===repeatResumeConfirmation(contract.source.rootRunId,resume.version));
  }
  const change=state.scheduleChange,resume=state.scheduleResume,runId=contract.source.rootRunId;
  return originalGrantEvent(session,contract.authorizationRef)&&
    (!change||originalGrantEvent(session,change.source)&&userText(session.eventAt(change.source.sourceSeq)?.data?.content)===
      scheduleRescheduleConfirmation(runId,change.version-1,change.window))&&
    (!resume||originalGrantEvent(session,resume.source)&&userText(session.eventAt(resume.source.sourceSeq)?.data?.content)===
      scheduleResumeConfirmation(runId,resume.pauseVersion,resume.window));
};
const contractOwner=(contract,agent,workspace)=>
  contract.authorizationRef?.sessionId===agent.session.id&&typeof contract.scope?.workspace==='string'&&
  keyFor(contract.scope.workspace)===keyFor(workspace);
const scheduledOwner=(contract,agent,workspace)=>isRootChat(agent.session)&&contractOwner(contract,agent,workspace);
const inGoalScope=(contract,agent,workspace)=>contractOwner(contract,agent,workspace)&&
  (!contract.schedule&&!contract.recurrence||isRootChat(agent.session));
const panelGrantArgs=(env,c)=>[env,c.authorizationRef,c,c.criteria,c.budget,c.scope,c.nativeRoutes,c.nativeBackups,c.nativeBackupGrant];

export function directUser(ctx, agent) {
  const session = agent?.session, agents = optionalService(ctx, 'agents');
  need(session && session.header?.origin !== 'subagent', 'MAIN_USER_REQUIRED', '需要当前主聊天中的真实用户请求。');
  need(typeof agents?.get === 'function' && agents.get(agent.id) === agent,
    'LIVE_AGENT_REQUIRED', '原主会话已不活跃，请先打开原会话。');
  if (agent.status !== undefined) need(agent.status === 'running', 'USER_TURN_REQUIRED', '此操作需要当前用户回合。');
  if (typeof agents.currentInitiator === 'function')
    need(agents.currentInitiator() === agent, 'USER_TURN_REQUIRED', '请求不属于当前主会话执行边界。');
  const boundary = agents.turnBoundaryOf?.(session)?.openTurnStartSeq;
  need(typeof session.eventAt === 'function' && typeof session.isOwnSeq === 'function' && Number.isSafeInteger(session.seq),
    'USER_SOURCE_UNAVAILABLE', '宿主未提供可核对的用户事件来源。');
  for (let seq = session.seq - 1; seq >= 0; seq--) {
    if (Number.isSafeInteger(boundary) && seq <= boundary) break;
    if (!session.isOwnSeq(seq)) continue;
    const event = session.eventAt(seq);
    if (event?.type === 'turn/end') break;
    if (event?.type !== 'user/message') continue;
    const data = event.data;
    if (['yunshu-task-board','yunshu-goal-notice'].includes(data?.source?.kind) || data?.source?.rpcId?.startsWith('ys-task:'))
      throw Object.assign(new Error('后台接续消息不能建立新的目标授权。'), {code:'MAIN_USER_REQUIRED'});
    if (data?.source?.kind !== 'user') continue;
    need(text(data.id), 'USER_SOURCE_UNAVAILABLE', '原用户消息缺少稳定编号。');
    return {sessionId:session.id, messageId:data.id, sourceSeq:seq};
  }
  throw Object.assign(new Error('当前回合没有可核对的真实用户消息。'), {code:'MAIN_USER_REQUIRED'});
}

import {goalBudgetView} from './goal-budget-view.mjs';
export function createGoalHost({ctx, engineFor, tasks, config = {}}) {
  need(ctx && typeof engineFor === 'function', 'BAD_HOST', 'Goal host dependencies are missing.');
  const lifetime = new AbortController(), admissions = new AbortController();
  const rows = new Map(), queues = new Map(), holds = new Map();
  const wakeReads = new Map(), scheduledScans = new Map();
  const supervisor = createGoalSupervisor({clock: config.clock ?? Date.now});
  const receipts=boardReceipts(config.boardReceiptDir);
  const clock = config.clock ?? Date.now;
  const driverFactory = config.driverFactory ?? createGoalNativeDriver;
  const nativeBudget = Object.fromEntries(resourceKeys.map(key => [key, config[key] === undefined ? defaults[key] : config[key]]));
  const wakePollMs = Number.isSafeInteger(config.wakePollMs) ? Math.max(0, config.wakePollMs) : 2000;
  const wakeProbeTimeoutMs = Number.isSafeInteger(config.wakeProbeTimeoutMs) ? Math.max(100, config.wakeProbeTimeoutMs) : 15000;
  let closed = false, wakeTimer = null, wakeBusy = false, wakeAgain = false;
  let closeRound = null, closeVerified = false;
  const open = () => need(!closed, 'HOST_CLOSED', '目标后台已关闭。');
  const errorCode = error => typeof error?.code === 'string' && /^[A-Z0-9_-]{1,80}$/u.test(error.code)
    ? error.code : 'GOAL_HOST_FAILED';
  const storeFor = (root,sharedEngineRoot) => createGoalLedgerStore({engineRoot:root, engineScope:root,sharedEngineRoot,
    clock:() => new Date(clock()).toISOString()});
  function remember(row, state, extra = {}) {
    try {
      supervisor.register(row.root, {objectiveId:row.id, sessionId:row.sessionId, workspace:row.workspace,
        runId:row.runId, status:state?.status ?? 'active', ownerEpoch:state?.ownerEpoch ?? 1,
        nextWakeAt:state?.wait?.until ?? null, nextProbeAt:row.nextProbeAt ?? null,
        inFlight:state?.operation?.id ?? null, lastError:row.lastError ?? null, ...extra});
    } catch (error) { row.lastError = errorCode(error); }
  }
  function forget(row) { try { supervisor.remove(row.root, row.id); } catch {} }
  async function settleRow(row, timeoutMs = config.drainTimeoutMs ?? 20000, finishCurrent = false) {
    row.draining = true;
    row.continue = false;
    if (row.timer) { clearImmediate(row.timer); row.timer = null; }
    // On close, give only the operation already reserved at the cutoff time to settle.
    // Explicit drain, retirement, and a missed deadline keep the existing force fence.
    if (!finishCurrent || !row.closeOperationId) row.controller.abort();
    const pending = row.inFlight;
    if (pending) {
      let deadline;
      try {
        await Promise.race([pending.catch(() => {}), new Promise(resolve => { deadline = setTimeout(resolve, timeoutMs); })]);
      } finally { clearTimeout(deadline); }
    }
    row.controller.abort();
    let state;
    try {
      const snapshot = row.store.read(row.id);
      if (row.inFlight) {
        // Never rewrite the authority log while the native writer may still be
        // committing. The next host must reconcile this operation first.
        remember(row, snapshot.state, {recovery:'drain-timeout'});
        return {objectiveId:row.id, drained:false, state:snapshot.state};
      }
      if (snapshot.state.operation) state = park(row, 'WRITER_DRAINED_WITH_UNCONFIRMED_OPERATION');
      else if (snapshot.state.status === 'active') state = park(row, 'WRITER_DRAINED');
      else state = snapshot.state;
      if (state?.status === 'succeeded' || state?.status === 'cancelled' || state?.status === 'failed_terminal') forget(row);
      else remember(row, state, {recovery:'drained'});
      return {objectiveId:row.id, drained:true, state};
    } catch (error) {
      row.lastError = errorCode(error); remember(row, null, {recovery:'drain-failed'});
      return {objectiveId:row.id, drained:false, error:row.lastError};
    }
  }
  function attachRow(env, agent, record, {recovery = false, wake} = {}) {
    const id=record.contract.objectiveId, prior=rows.get(id);
    if (prior && !prior.controller.signal.aborted && prior.agent===agent) return prior;
    const row={...env,id,runId:record.contract.source.rootRunId,sessionId:agent.session.id,agent,
      workspaceKey:keyFor(record.contract.source.projectRoot??env.workspace),grant:record.contract.authorizationRef,
      contractDigest:record.contract.contractDigest,controller:new AbortController(),
      timer:null,inFlight:null,continue:false,runner:null,lastError:null,draining:false,closeOperationId:null,
      nextProbeAt:null,frozenReadFence:null};
    rows.set(id,row);
    if (recovery && !record.state.operation && record.state.status!=='ready' &&
        !stopped.has(record.state.status) && !['waiting_budget','waiting_usage_reconciliation'].includes(record.state.status)) {
      try {
        env.store.update(id,{expectedVersion:record.state.version,ownerEpoch:record.state.ownerEpoch,
          contractDigest:record.contract.contractDigest,requestId:'takeover-'+sha([id,agent.session.id,record.state.version]),
          event:{type:'takeover',keepWait:record.state.wait?.reason!=='WRITER_DRAINED',at:clock()}});
        record=env.store.read(id);
      } catch (error) { row.lastError=errorCode(error); }
    }
    if (record.state.operation) holds.set(row.workspaceKey,{id,store:row.store});
    if (!stopped.has(record.state.status) && record.state.status!=='waiting_schedule' &&
        !(recovery && parked.has(record.state.status))) {
      const defaultWake=record.state.status==='waiting_usage_reconciliation'
        ? {kind:'usage',version:'recovery-'+sha([id,record.state.version])} : wake;
      schedule(row,defaultWake);
    }
    remember(row,record.state,{recovery:recovery?'recovered':'attached'});
    return row;
  }
  async function environment(agent,readOnly=false) {
    const api = await tasks, engine = engineFor({readOnly});
    need(engine && api && typeof api.scope === 'function', 'TASKS_UNAVAILABLE', '原工单服务尚未加载。');
    const rawRoot = api.scope(engine, agent.session);
    need(typeof rawRoot === 'string' && isAbsolute(rawRoot), 'BAD_ENGINE', '原账本需要绝对作用域。');
    const root = existsSync(rawRoot) ? realpathSync(rawRoot) : resolve(rawRoot);
    // The original task service puts each conversation under this trusted
    // engine's sessions directory. A session ID still owns its own ledger.
    const base=typeof engine==='string'?engine:engine.root;
    const shared=typeof base==='string'&&isAbsolute(base)&&
      keyFor(dirname(resolve(rawRoot)))===keyFor(join(resolve(base),'sessions')) ? base : undefined;
    const cwd = agent.session.header?.cwd;
    need(typeof cwd === 'string' && isAbsolute(cwd), 'WORKSPACE_REQUIRED', '原会话需要有效工作区。');
    const workspace = realpathSync(cwd);
    return {api, engine, root, workspace, store:existsSync(root) ? storeFor(root,shared) : null};
  }
  function view(record, row) {
    const {contract, state} = record;
    const window=contract.schedule?effectiveGoalSchedule(record):null;
    const resumable=window&&state.status==='paused_by_user'&&state.scheduleOutcome==='armed'&&!state.operation&&clock()<window.notBefore;
    const detail=passiveWaitDetail(state)??explainBusinessWait(contract.criteria,state.wait?.reason);
    return {title:contract.source.goal, acceptance:contract.source.acceptance,sessionId:contract.authorizationRef.sessionId, workspace:contract.scope.workspace,step:state.operation?.action?.kind??null,version:state.version,objectiveId:contract.objectiveId, runId:contract.source.rootRunId, status:state.status,
      contractRevision:contract.revision, completionScope:'workspace', overallComplete:false,
      budget:{...contract.budget, modelCallsMeaning:'native-model-invocations; not provider HTTP requests',
        tokenAndCostHardCap:false}, usage:state.usage, wait:detail?{...state.wait,detail}:state.wait,
      budgetView:goalBudgetView(record),pendingOperation:state.operation ? {id:state.operation.id, status:state.operation.status} : null,
       ...(window?{schedule:{kind:'once',...window,version:goalScheduleVersion(state),outcome:state.scheduleOutcome,
        ...(state.scheduleOutcome==='armed'?{cancelConfirmation:scheduleCancelConfirmation(contract.source.rootRunId,goalScheduleVersion(state))}:{}),
         ...(resumable?{resumeConfirmation:scheduleResumeConfirmation(contract.source.rootRunId,state.version,window)}:{})}}:{}),
       ...(contract.recurrence?{schedule:{...repeatPlanView(contract,state),
         ...(state.scheduleOutcome==='armed'?{cancelConfirmation:repeatCancelConfirmation(contract.source.rootRunId,state.repeat.version)}:{}),
         ...(state.status==='paused_by_user'&&state.scheduleOutcome==='armed'&&!state.operation?
           {resumeConfirmation:repeatResumeConfirmation(contract.source.rootRunId,state.repeat.version)}:{})}}:{}),
      background:row?.inFlight ? 'running' : row?.timer ? 'queued' : 'idle',
      ...(row?.lastError ? {reason:row.lastError} : {})};
  }
  function commit(row, event) {
    const snapshot = row.store.read(row.id);
    return row.store.update(row.id, {expectedVersion:snapshot.state.version, ownerEpoch:snapshot.state.ownerEpoch,
      contractDigest:snapshot.contract.contractDigest, event:{...event, at:clock()}});
  }
  function park(row, reason) {
    const snapshot = row.store.read(row.id);
    if (stopped.has(snapshot.state.status)) return snapshot.state;
    if (snapshot.state.status === 'ready') commit(row, {type:'start'});
    const state = row.store.read(row.id).state;
    // Host shutdown is not new evidence about a parked operation or its usage.
    if (state.operation && parked.has(state.status) && state.wait) return state;
    if (state.operation) return commit(row, {type:'operation_unknown', receiptProtocol:2, operationId:state.operation.id});
    if (state.status === 'active') return commit(row, {type:'waited', wait:{kind:'waiting_external', reason, wakeKind:'dependency'}});
    return state;
  }
  function live(row, context) {
    need(!row.controller.signal.aborted && (!closed || row.closeOperationId !== null), 'HOST_CLOSED', '后台执行已停止。');
    const agents = optionalService(ctx, 'agents');
    need(typeof agents?.get === 'function' && agents.get(row.agent.id) === row.agent && row.agent.session.id === row.sessionId,
      'ORIGINAL_SESSION_UNAVAILABLE', '原执行会话已经退出，等待原会话恢复。');
    need(keyFor(realpathSync(row.agent.session.header.cwd)) === keyFor(row.workspace),
      'WORKSPACE_CHANGED', '原会话工作区已变化，必须重新核对目标。');
    if(row.grant.kind!=='owner-panel')
      need(originalGrantEvent(row.agent.session,row.grant),'GRANT_SOURCE_CHANGED','原始用户授权来源已变化。');
    const currentRoot = realpathSync(row.api.scope(engineFor(), row.agent.session));
    need(keyFor(currentRoot) === keyFor(row.root), 'ENGINE_CHANGED', '原账本作用域已经变化。');
    const snapshot = row.store.read(row.id);
    if (closed) need(snapshot.state.operation?.id === row.closeOperationId &&
      (context?.operationId === undefined || context.operationId === row.closeOperationId),
      'HOST_CLOSED', '关闭期间只允许原在途操作完成。');
    need(snapshot.contract.contractDigest === row.contractDigest && same(snapshot.contract.authorizationRef, row.grant),
      'STALE_GRANT', '目标版本或授权已变化。');
     need(!snapshot.contract.schedule&&!snapshot.contract.recurrence||scheduledOwner(snapshot.contract,row.agent,row.workspace),
      'ORIGINAL_SESSION_UNAVAILABLE','定时只可在原主聊天及原工作区领取。');
    if(snapshot.state.scheduleChange||snapshot.state.scheduleResume||snapshot.contract.recurrence)need(scheduleGrantIntact(row.agent.session,snapshot),'GRANT_SOURCE_CHANGED','原主聊改期授权来源已变化。');
    const follow=followCriterion(snapshot.contract.criteria);
    if(follow?.method===businessMethods[1])need(row.grant.kind==='owner-panel' || userText(row.agent.session.eventAt(row.grant.sourceSeq)?.data?.content)===snapshot.contract.source.goal,'FOLLOWUP_GRANT_REQUIRED','原用户业务目标已变化。');
    else if(follow)need(row.grant.kind!=='owner-panel' && hasFollowLine(row.agent.session.eventAt(row.grant.sourceSeq)?.data?.content,follow),'FOLLOWUP_GRANT_REQUIRED','未找到原用户的后续工单授权。');
    if(row.grant.kind==='owner-panel')receipts.verify(...panelGrantArgs(row,snapshot.contract));
    if (context?.epoch !== undefined) need(snapshot.state.ownerEpoch === context.epoch, 'STALE_OWNER', '旧执行代际已经失效。');
    need(snapshot.state.status !== 'paused_by_user' && !stopped.has(snapshot.state.status), 'GOAL_STOPPED', '目标已停止。');
    return snapshot;
  }
  function guardedDriver(row) {
    const api = {...row.api};
    for (const name of ['nativeGoalSnapshot','nativeGoalExecute','nativeGoalCloseout','nativeGoalVerify','followSnapshot','executeFollow','repeatSnapshot','executeRepeat']) {
      if (typeof row.api[name] !== 'function') continue;
      api[name] = (...args) => { live(row); return row.api[name](...args); };
    }
    const driver = driverFactory({store:row.store, tasks:api, engine:row.engine, agent:row.agent,
      workReservation:{modelCalls:config.workModelCalls ?? 8, tokens:null, costUsd:null}, clock});
    const guarded = {...driver};
    for (const name of ['observe','choose','execute','verify','reconcile']) {
      if (typeof driver[name] !== 'function') continue;
      guarded[name] = (...args) => {
        live(row, name === 'execute' || name === 'verify' ? args[1] : undefined);
        return driver[name](...args);
      };
    }
    return guarded;
  }
  function diagnose(row, state) {
    const maintenance = ctx.get?.('yunshuControl')?.maintenance;
    if (typeof maintenance?.observeDiagnostic !== 'function') return;
    const reason = state?.wait?.reason ?? row.lastError;
    if (!reason || state?.status === 'succeeded' || passiveWaitDetail(state)) return;
    const code = /USAGE/iu.test(reason) ? 'USAGE_UNKNOWN' : /BUDGET/iu.test(reason) ? 'BUDGET_EXHAUSTED'
      : /RECEIPT|BINDING|EVIDENCE/iu.test(reason) ? 'INVALID_RECEIPT' : 'OTHER_ERROR';
    Promise.resolve().then(() => maintenance.observeDiagnostic({component:'goal', phase:'runtime', code, runId:row.runId}))
      .catch(() => ctx.logger?.warn?.('Goal diagnostic recording did not complete.'));
  }
  function otherWorkspaceHold(row) {
    const hold=holds.get(row.workspaceKey);
    if(!hold||hold.id===row.id)return false;
    // The old host row may be paused or detached. Only its durable settlement
    // releases the slot; an inaccessible ledger is not proof the work stopped.
    if(hold.store.read(hold.id).state.operation)return true;
    holds.delete(row.workspaceKey);
    return false;
  }

  function schedule(row, wake) {
    if (closed || row.timer || row.inFlight || rows.get(row.id) !== row) return;
    row.nextProbeAt = null;
    const enqueue = () => {
      row.timer = setImmediate(() => {
        row.timer = null;
        const prior = queues.get(row.workspaceKey) ?? Promise.resolve();
        const pending = prior.catch(() => {}).then(async () => {
          if (closed || rows.get(row.id) !== row || row.controller.signal.aborted) return;
          try {
            const current=live(row);
            if(wake?.basis && (wake.basis.version!==current.state.version || wake.basis.epoch!==current.state.ownerEpoch ||
                wake.basis.contract!==current.contract.contractDigest))return;
            if(current.state.status==='waiting_schedule'){
              const now=clock(),{notBefore,expiresAt}=effectiveGoalSchedule(current);
              if(now<notBefore)return;
              if(now>=expiresAt&&!current.contract.recurrence){
                // The original window expires without preparing a driver or a writer.
                row.store.update(row.id,{expectedVersion:current.state.version,ownerEpoch:current.state.ownerEpoch,
                  contractDigest:current.contract.contractDigest,event:{type:'schedule_due',at:now}});
                forget(row);return;
              }
            }
            if (otherWorkspaceHold(row)) { park(row, 'WORKSPACE_RECONCILIATION_REQUIRED'); return; }
            if(wake?.workspaceReleased && row.store.workspaceBlocked(row.id))return;
            const driver = guardedDriver(row);
            const runner = createGoalRunner({store:row.store, driver, clock, maxTicks:config.maxTicks ?? 8});
            row.runner = runner;
            const run = () => runner.start(row.id, {signal:row.controller.signal, admissionSignal:admissions.signal, ...(wake ? {wake} : {})});
            const agents = optionalService(ctx, 'agents');
            const state = typeof agents?.withInitiator === 'function'
              ? await agents.withInitiator(row.agent, run) : await run();
            if (state.operation) holds.set(row.workspaceKey,{id:row.id,store:row.store});
            else if (holds.get(row.workspaceKey)?.id === row.id) holds.delete(row.workspaceKey);
            if(wake?.workspaceReleased && row.lastError==='WORKSPACE_RECONCILIATION_REQUIRED')row.lastError=null;
            diagnose(row, state);
            // These waits have no user action to take now; explain them on demand instead of starting a chat turn.
            if(!closed&&parked.has(state.status)&&!passiveWaitDetail(state)&&row.api.reportBlockedGoal&&!row.blockNoticeSent){
              try{row.blockNoticeSent=await row.api.reportBlockedGoal(engineFor(),row.agent,row.runId);}
              catch{ctx.logger?.warn?.('原会话阻塞提醒尚未送达。');}
            } else if(state.status==='active')row.blockNoticeSent=false;
            if (state.status === 'succeeded' || state.status === 'cancelled' || state.status === 'failed_terminal') forget(row);
            else {
              row.nextProbeAt = state.wait && parked.has(state.status) && wakePollMs > 0
                ? clock() + wakePollMs : null;
              remember(row, state, {recovery:'running'});
            }
            row.continue = !closed && !row.draining && state.status === 'active';
          } catch (error) {
            row.lastError = errorCode(error);
            try {
              if (park(row, row.lastError)?.operation) holds.set(row.workspaceKey,{id:row.id,store:row.store});
            } catch { /* Authority remains unchanged on a stale/corrupt log. */ }
            diagnose(row);
            try { remember(row, row.store.read(row.id).state, {recovery:'error'}); } catch {}
          }
        });
        row.inFlight = pending;
        queues.set(row.workspaceKey, pending);
        pending.finally(() => {
          if (queues.get(row.workspaceKey) === pending) queues.delete(row.workspaceKey);
          row.inFlight = null;
          if (row.continue && !closed) { row.continue = false; schedule(row); }
        }).catch(() => {});
      });
    };
    const agents = optionalService(ctx, 'agents');
    if (typeof agents?.withoutInitiator === 'function') agents.withoutInitiator(enqueue);
    else enqueue();
  }
  async function boundedWakeRead(row,signal,read) {
    signal.throwIfAborted();
    // An adapter may ignore cancellation. Stop awaiting it, but keep its slot
    // until the actual read exits so a polling tick cannot duplicate it.
    const pending=Promise.resolve().then(()=>{
      signal.throwIfAborted();
      return read();
    }).finally(()=>{if(wakeReads.get(row.id)===pending)wakeReads.delete(row.id);});
    wakeReads.set(row.id,pending);
    let onAbort;
    try{
      const aborted=new Promise((_,reject)=>{
        onAbort=()=>reject(signal.reason);
        signal.addEventListener('abort',onAbort,{once:true});
        if(signal.aborted)onAbort();
      });
      const value=await Promise.race([pending,aborted]);
      signal.throwIfAborted(); // No expired read may schedule a wake or settlement.
      if(row.lastError==='GOAL_PROBE_TIMEOUT')row.lastError=null;
      return value;
    }finally{signal.removeEventListener('abort',onAbort);}
  }

  async function probeWake(row) {
    if (closed || row.draining || row.controller.signal.aborted || row.inFlight || row.timer || wakeReads.has(row.id)) return;
    let snapshot;
    try { snapshot = row.store.read(row.id); }
    catch (error) { row.lastError = errorCode(error); return; }
    const state = snapshot.state;
    if (!parked.has(state.status) || !state.wait) return;
    const now = clock();
    const basis={version:state.version,epoch:state.ownerEpoch,contract:snapshot.contract.contractDigest};
    const signalWake=(version,extra)=>schedule(row,{kind:state.wait.wakeKind,version,basis,...extra});
    if (state.wait.until !== null && now >= state.wait.until) {
      signalWake('timer-' + sha([row.id,basis,state.wait.until]));
      return;
    }
    if (state.status === 'waiting_budget' || state.status==='waiting_schedule') return;
    if (row.nextProbeAt !== null && row.nextProbeAt !== undefined && now < row.nextProbeAt) return;
    row.nextProbeAt = wakePollMs > 0 ? now + wakePollMs : null;
    const frozen=heldReservation(state);
    const signal = AbortSignal.any([row.controller.signal, AbortSignal.timeout(wakeProbeTimeoutMs)]);
    try {
      if(state.wait.reason==='WORKSPACE_RECONCILIATION_REQUIRED'&&!state.operation){
        live(row,{epoch:state.ownerEpoch});
        if(!otherWorkspaceHold(row)&&!row.store.workspaceBlocked(row.id))
          signalWake('workspace-released-'+sha([row.id,basis]),{workspaceReleased:true});
        return;
      }
      // Unchanged frozen bills need receipt probes, not a new supervisor write every poll.
      if(!frozen)remember(row, state, {recovery:'wake-probe'});
      let driver;
      try{driver=guardedDriver(row);}catch(error){if(!frozen)throw error;row.lastError=errorCode(error);}
      // A durable operation receipt may appear without changing the task phase.
      // Reconcile it before probing evidence so a late writer can settle exactly once.
      if (state.operation && typeof driver?.reconcile === 'function') {
        let outcome;
        try{outcome=await boundedWakeRead(row,signal,()=>driver.reconcile(state.operation,{contract:snapshot.contract,state,signal}));}
        catch(error){if(!frozen||signal.aborted)throw error;row.lastError=errorCode(error);}
        if (advancesGoalReceipt(outcome,state,snapshot.contract)) {
          const version='reconcile-' + sha(outcome);
          if(version!==state.wait.wakeVersion && version!==state.wait.lastWakeVersion){signalWake(version);return;}
          if(!frozen)return;
        }
      }
      if(frozen){
        // Facts changing cannot settle the original bill or release its reservation.
        if(signal.aborted||row.draining||row.timer||row.inFlight||rows.get(row.id)!==row)return;
        const key=sha([row.id,state.contractDigest,state.ownerEpoch,state.operation.id,state.version]);
        if(row.frozenReadFence!==key){
          const current=live(row,{epoch:state.ownerEpoch});
          if(current.state.version!==state.version||current.state.operation?.id!==state.operation.id)return;
          const disposition=row.store.probeFrozenRegistration(row.id,state,row.runId);
          // Cache only final dispositions for this exact fence. A busy lease is sampled again;
          // after restart, the ledger receipt, not this field, prevents duplicate work.
          if(['complete','inapplicable','conflict'].includes(disposition))row.frozenReadFence=key;
          if(disposition==='conflict')row.lastError='FROZEN_READ_RECEIPT_CONFLICT';
        }
        return;
      }
      if (state.status === 'waiting_usage_reconciliation') return;
      const observation = await boundedWakeRead(row,signal,()=>driver.observe({contract:snapshot.contract,state,signal}));
      const version = observation?.factsVersion;
      if (typeof version === 'string' && version.length > 0 &&
          version !== state.wait.wakeVersion && version !== state.wait.lastWakeVersion) {
        signalWake(version);
      }
    } catch (error) {
      if (error?.name === 'TimeoutError' && signal.aborted) row.lastError = 'GOAL_PROBE_TIMEOUT';
      else if (error?.name !== 'AbortError') row.lastError = errorCode(error);
    }
  }

  async function wakeCycle() {
    if (closed) return;
    // Keep one fresh scan when ticks overlap, never a backlog of old timer events.
    if (wakeBusy) { wakeAgain = true; return; }
    wakeBusy = true;
    try {
      do {
        wakeAgain = false;
        // An agent that already existed at startup may not have emitted an event.
        const agents = optionalService(ctx, 'agents');
        const listed = typeof agents?.list === 'function' ? agents.list() : [];
        if (Array.isArray(listed)) for (const agent of listed) {
          if (agent?.session?.id) await recoverForAgent(agent).catch(() => {});
        }
        for (const row of [...rows.values()]) await probeWake(row);
      } while (wakeAgain && !closed);
    } finally { wakeBusy = false; }
  }

  async function recoverAvailableAgents() {
    const agents = optionalService(ctx, 'agents');
    const listed = typeof agents?.list === 'function' ? agents.list() : [];
    if (!Array.isArray(listed)) return [];
    const results = [];
    for (const agent of listed) {
      if (!agent?.session?.id) continue;
      try { results.push(...await recoverForAgent(agent)); } catch (error) {
        ctx.logger?.warn?.('目标后台恢复暂未完成：' + (error?.message ?? error));
      }
    }
    return results;
  }

  async function retireFromHost(agent) {
    // A session ID can outlive its agent; disposal only owns the instance it names.
    const affected = [...rows.values()].filter(row => row.agent === agent);
    const finish=async row=>{
      const result=await settleRow(row);
      if(result.drained && rows.get(row.id)===row)rows.delete(row.id);
      return result;
    };
    await Promise.all(affected.map(async row => {
      if(row.retiring)return;
      row.retiring=true;
      const result=await finish(row);
      // A disposed session's callback is still owned by this host until it exits.
      // Keep its row visible to close and unavailable to replacement sessions.
      if(!result.drained&&row.inFlight)void row.inFlight.finally(async()=>{
        if(!closed&&rows.get(row.id)===row)await finish(row);
      }).catch(()=>{});
    }));
    return affected.map(row => row.id);
  }

  function goalCandidates(env) {
    const file=lstatSync(join(env.root,'ledger-v2.ndjson'),{bigint:true,throwIfNoEntry:false});
    if(!file?.isFile())return [];
    const stamp=[file.dev,file.ino,file.size,file.mtimeNs,file.ctimeNs].join(':');
    const cached=scheduledScans.get(env.root);
    if(cached?.stamp===stamp)return cached.rows;
    // The supervisor is a locator, not authority. Rebuild every unfinished goal
    // from the authoritative ledger so a crash between the two writes cannot hide
    // a long-running goal. This is one read-only scan per ledger change; with the
    // current snapshot reader it is O(F + G*F) (frames plus goals), amortized by
    // the file-stamp cache until another ledger event is committed.
    const snap=env.store.readSnapshot(),contracts=new Map();
    for(const frame of snap.frames)if(frame.op==='goal_contract')contracts.set(frame.run_id,frame.payload);
    const rows=[];
    for(const [objectiveId,payload] of contracts){
      try{
        const record=snap.read(objectiveId);
        if(!stopped.has(record.state.status))rows.push({objectiveId,sessionId:record.contract.authorizationRef.sessionId,
          workspace:record.contract.scope.workspace});
      }catch{ /* A corrupt or stale contract remains held; never attach it. */ }
    }
    scheduledScans.set(env.root,{stamp,rows});
    return rows;
  }

  async function recoverForAgent(agent) {
    if (closed || !agent?.session?.id) return [];
    const env=await environment(agent);
    if (closed || !env.store || optionalService(ctx,'agents')?.get(agent.id)!==agent) return [];
    const rootChat=isRootChat(agent.session);
    let indexed=[];
    try{indexed=supervisor.list(env.root);}
    catch(error){
      // A damaged projection is not authority; the original root chat can rebuild it from its ledger.
      if(error?.code!=='SUPERVISOR_CORRUPT'||!rootChat)throw error;
    }
    const candidates=new Map(indexed.map(row=>[row.objectiveId,row]));
    // A stale or missing locator must not hide an unfinished goal in the authoritative ledger.
    if(rootChat)for(const row of goalCandidates(env))
      candidates.set(row.objectiveId,row);
    const wanted=[...candidates.values()].filter(row=>row.sessionId===agent.session.id&&
      keyFor(row.workspace)===keyFor(env.workspace));
    const recovered=[];
    for (const meta of wanted) {
      if (rows.has(meta.objectiveId)) continue;
      try {
        const record=env.store.read(meta.objectiveId);
        // The supervisor only locates a candidate. Check the ledger owner before attaching or writing takeover.
        if(!contractOwner(record.contract,agent,env.workspace))continue;
        if(record.contract.schedule||record.contract.recurrence){
          if(!isRootChat(agent.session)||!scheduleGrantIntact(agent.session,record))continue;
        }else if(record.contract.authorizationRef.kind==='owner-panel'){
          if(!receipts.matches(...panelGrantArgs(env,record.contract)))continue;
        }else if(!originalGrantEvent(agent.session,record.contract.authorizationRef))continue;
        if (stopped.has(record.state.status)) { try { supervisor.remove(env.root,meta.objectiveId); } catch {} ; continue; }
        recovered.push(attachRow(env,agent,record,{recovery:true}));
      } catch (error) {
        try { supervisor.update(env.root,meta.objectiveId,{status:'held',lastError:errorCode(error),recovery:'corrupt'}); } catch {}
      }
    }
    return recovered;
  }

  async function draftFromChat(agent, {goal,acceptance,target='',runAt,deadline,recurrence}={}, signal) {
    open(); signal?.throwIfAborted();
    const user=directUser(ctx,agent);
    need([goal,acceptance].every(v=>text(v)&&v.length<=2000&&!v.includes('\0')),
      'INVALID_GOAL','请填写目标和验收标准（各不超过 2000 字）。');
    goal=goal.trim(); acceptance=acceptance.trim();
    let scheduleDraft,recurrenceDraft;
    if(runAt!==undefined||deadline!==undefined){
      need(isRootChat(agent.session),'MAIN_USER_REQUIRED','只在原主聊天登记定时计划。');
      scheduleDraft=parseScheduleWindow(runAt,deadline,clock());
    }
    if(recurrence!==undefined){
      need(runAt===undefined&&deadline===undefined,'INVALID_SCHEDULE','单次定时与周期规则不能同时登记。');
      need(isRootChat(agent.session),'MAIN_USER_REQUIRED','只在原主聊天登记周期计划。');
      recurrenceDraft=validateRecurrenceRule(recurrence);
      makeRecurringSchedule(recurrenceDraft);
    }
    const env=await environment(agent);
    signal?.throwIfAborted(); open();
    need(same(directUser(ctx,agent),user),'USER_TURN_CHANGED','主聊天用户回合已经变化。');
    // The original ready ticket holds the draft. Do not register execution authority or attach a runner.
    const requestId=uuidFor(canonical([user.sessionId,user.messageId,'goal-draft',goal,acceptance,target,
      ...(scheduleDraft?[scheduleDraft]:[]),...(recurrenceDraft?[recurrenceDraft]:[])]));
    const draft={requestId,goal,acceptance,target,modules:[],draftOrigin:user};
    if(scheduleDraft||recurrenceDraft)need(typeof env.api.draftScheduled==='function','TASKS_UNAVAILABLE','任务台尚未支持计划草案。');
    const ticket=scheduleDraft||recurrenceDraft?await env.api.draftScheduled(env.engine,agent,{...draft,...(scheduleDraft?{scheduleDraft}:{}),...(recurrenceDraft?{recurrenceDraft}:{})},signal):
      await env.api.action(env.engine,agent,'create',draft,signal);
    const current=await environment(agent);
    signal?.throwIfAborted();
    const source=current.store.source(ticket.id);
    return {accepted:true,status:'draft',runId:ticket.id,objectiveId:source.objectiveId,
      executionAuthorized:false,confirmation:'开始 '+ticket.id,nextAction:'start',overallComplete:false,
      ...(scheduleDraft?scheduleDraftView(ticket.id,scheduleDraft):{}),
      ...(recurrenceDraft?{schedule:{kind:'recurring',rule:recurrenceDraft,...makeRecurringSchedule(recurrenceDraft),outcome:'draft'},confirmation:recurrenceConfirmation(ticket.id,recurrenceDraft),nextAction:'enable_repeat'}:{})};
  }
  async function startFromChat(agent, input, signal) {
    return start(agent,input,signal,()=>directUser(ctx,agent));
  }
  async function startOnceFromChat(agent,{runId}={},signal){
    need(isRootChat(agent.session)&&typeof runId==='string'&&runId.length>0,'SCHEDULE_CONFIRMATION_REQUIRED','请提供原主聊天的定时草案工单号。');
    return start(agent,{runId,deliveryLevel:'workspace'},signal,()=>directUser(ctx,agent),undefined,true);
  }
  async function startRepeatFromChat(agent,{runId}={},signal){
    need(isRootChat(agent.session)&&typeof runId==='string'&&runId.length>0,'RECURRENCE_CONFIRMATION_REQUIRED','请提供原主聊天的周期草案工单号。');
    return start(agent,{runId,deliveryLevel:'workspace'},signal,()=>directUser(ctx,agent),undefined,false,true);
  }
  function owner(agent){
    need(ctx.invocation?.peer?.principal?.kind==='owner'&&agent?.session?.id&& !['subagent','background'].includes(agent.session.header?.origin)&&optionalService(ctx,'agents')?.get(agent.id)===agent,'OWNER_REQUIRED','请在原桌面主会话操作。');
  }
  async function boardAction(agent,p,signal){
    owner(agent);signal?.throwIfAborted();
    if(p.operation==='create'){
      need(boardId(p.requestId)&&[p.goal,p.acceptance].every(v=>text(v)&&v.length<=2000&&!v.includes('\0')),'INVALID_GOAL','请填写目标和验收标准（各不超过 2000 字）。');
      const ref={kind:'owner-panel',sessionId:agent.session.id,requestId:p.requestId};
      return start(agent,{goal:p.goal.trim(),acceptance:p.acceptance.trim(),deliveryLevel:'workspace'},signal,()=>{owner(agent);return ref;});
    }
    need(['pause','resume'].includes(p.operation),'INVALID_ACTION','未知目标操作。');
    const env=await environment(agent),r=env.store?.read(p.objectiveId);
    need(r&&inGoalScope(r.contract,agent,env.workspace),'WRONG_SESSION','请在创建此目标的会话操作。');
     need(!r.contract.schedule&&!r.contract.recurrence,'SCHEDULE_CHAT_REQUIRED','定时计划请回原主聊天办理，面板只读。');
    need(r.state.version===p.version,'STALE_GOAL','目标状态已变化，请重新打开目标后操作。');
    if(p.operation==='pause')return pause(agent,p,()=>owner(agent),signal);
    need(r.state.status==='paused_by_user','NOT_PAUSED','目标不在暂停状态。');
    // Resume the original grant; the owner click does not replace the contract or expand its budget.
    return start(agent,{runId:r.contract.source.rootRunId,deliveryLevel:'workspace'},signal,()=>{owner(agent);return r.contract.authorizationRef;},r.state.version);
  }
  function hasFollowLine(content,follow){
    return (Array.isArray(content)?content.filter(p=>p?.type==='text').map(p=>p.text).join('\n'):String(content??'')).split(/\r?\n/u).includes(consentLine(follow));
  }
  function hasBackupGrantLine(content,grant){
    const lines=(Array.isArray(content)?content.filter(p=>p?.type==='text').map(p=>p.text).join('\n'):String(content??'')).split(/\r?\n/u);
    return lines.some(line=>{
      if(!line.startsWith('备用授权：'))return false;
      try{return same(JSON.parse(line.slice('备用授权：'.length)),grant);}catch{return false;}
    });
  }
  function bindBackupGrant(raw,user){
    need(raw&&typeof raw==='object'&&!Array.isArray(raw)&&raw.stages&&typeof raw.stages==='object',
      'NATIVE_BACKUP_GRANT_REQUIRED','备用授权需要在原主聊提供分阶段授权 JSON。');
    return { ...raw, sourceMessageId:user.messageId, sessionId:user.sessionId, sourceSeq:user.sourceSeq };
  }
  async function start(agent,input,signal,admit,expectedVersion,once=false,repeat=false){
    open();signal?.throwIfAborted();const user=admit();
    const rawBackupGrant=input.nativeBackupGrant;
    const backupGrantInput=rawBackupGrant&&user.kind!=='owner-panel'?bindBackupGrant(rawBackupGrant,user):rawBackupGrant;
    const pinned=expectedVersion===undefined?captureRoutes(optionalService(ctx,'yunshuControl')?.taskWorkers):null;
    const pinnedBackups=expectedVersion===undefined&&backupGrantInput?captureBackupRoutes(optionalService(ctx,'yunshuControl')?.taskWorkers):null;
    need(input?.deliveryLevel === 'workspace', 'DELIVERY_LEVEL_REQUIRED', '此入口仅推进明确的工作区交付，不代表安装、账号或实际使用已完成。');
    const content=user.kind==='owner-panel'?null:agent.session.eventAt(user.sourceSeq)?.data?.content;
    const words=userText(content);
    if(rawBackupGrant)need(user.kind!=='owner-panel'&&hasBackupGrantLine(content,rawBackupGrant),
      'NATIVE_BACKUP_GRANT_REQUIRED','备用成员、用途和上限必须出现在原主聊的“备用授权：{...}”行中。');
    need(once||repeat||!/^(?:启用|取消)(?:定时|周期)(?:\s|$)/u.test(words),'SCHEDULE_ENABLE_REQUIRED','请用对应计划入口，不会即时启动工单。');
    input=bindBusiness(input,{ownerPanel:user.kind==='owner-panel',content,same});
    const follow=input.criteria && followCriterion(input.criteria);
    if(follow && follow.method!==businessMethods[1]) {
      const content=agent.session.eventAt(user.sourceSeq)?.data?.content;
      need(user.kind!=='owner-panel' && !input.runId && !input.target && !input.modules?.length &&
        typeof input.acceptance==='string' && input.acceptance.split(/\r?\n/u).includes(consentLine(follow)) &&
        hasFollowLine(content,follow), 'FOLLOWUP_GRANT_REQUIRED','后续工单需要原用户消息和验收约定中同一条明确的后续任务、文件和预期摘要。');
    }
    let env = await environment(agent);
    let runId = input.runId;
    if (!runId) {
      const frames=env.store?new LedgerV2(join(env.root,'ledger-v2.ndjson')).frames:[];
      need(user.kind==='owner-panel'||!frames.some(f=>f.op==='new'&&same(f.payload.panel?.draftOrigin??null,user)),
        'DRAFT_CONFIRMATION_REQUIRED','这一轮已经只登记了工单；不能通过新建另一单开始执行。');
      need(text(input.goal) && text(input.acceptance), 'GOAL_REQUIRED', '新目标需要原始目标和验收标准。');
      const requestId = user.kind==='owner-panel'?uuidFor(canonical(user)):uuidFor(canonical([user.sessionId, user.messageId, input.goal, input.acceptance, input.target ?? '', input.modules ?? []]));
      const created = await env.api.action(env.engine, agent, 'create', {requestId, goal:input.goal,
        acceptance:input.acceptance, target:input.target ?? '', modules:input.modules ?? []}, lifetime.signal);
      runId = created.id;
      env = await environment(agent);
    }
    signal?.throwIfAborted(); open();
    // Recheck admission after asynchronous ticket creation, before recording authority.
    need(same(admit(), user), 'USER_TURN_CHANGED', '主聊天用户回合已经变化。');
    need(env.store, 'MISSING_TICKET', '原始工单尚未创建。');
    const source = env.store.source(runId);
    if(user.kind==='owner-panel'&&!input.runId)need(source.source.goal===input.goal&&source.source.acceptance===input.acceptance,'REQUEST_CHANGED','同一提交编号不能更改目标或验收标准。');
    let record;
    try { record = env.store.read(source.objectiveId); }
    catch (error) { if (error.code !== 'MISSING_CONTRACT') throw error; }
    if(record){
      need(record.contract.authorizationRef.sessionId===agent.session.id,'MISSING_TICKET','当前会话没有该目标工单。');
      need(contractOwner(record.contract,agent,env.workspace),'WORKSPACE_CHANGED','原会话工作区已变化，必须重新核对目标。');
    }
    let scheduleDraft,recurrenceDraft;
    if(input.runId){
      const frames=new LedgerV2(join(env.root,'ledger-v2.ndjson'),{readOnly:true}).frames;
      const first=frames.find(f=>f.run_id===runId&&f.op==='new');
      const draft=first?.payload.panel?.draftOrigin;
      scheduleDraft=first?.payload.panel?.scheduleDraft;
      recurrenceDraft=first?.payload.panel?.recurrenceDraft;
      need(!(scheduleDraft&&recurrenceDraft),'INVALID_SCHEDULE','单次定时和周期计划不能同时存在。');
      need(repeat?Boolean(recurrenceDraft):once?Boolean(scheduleDraft):!scheduleDraft&&!recurrenceDraft&&!record?.contract.schedule&&!record?.contract.recurrence,
        'SCHEDULE_ENABLE_REQUIRED','请使用与计划类型对应的启用入口。');
      if(once){
        need(scheduleDraft&&draft&&user.sessionId===draft.sessionId&&user.sourceSeq>draft.sourceSeq&&
          user.messageId!==draft.messageId&&words===scheduleConfirmation(runId,scheduleDraft),
          'SCHEDULE_CONFIRMATION_REQUIRED','请在原主聊天下一条消息确认同一工单和完整时间窗口。');
        if(record){
          need(same(record.contract.schedule,scheduleDraft),'STALE_CONTRACT','原计划已变，不能替换时间。');
          return {accepted:true,...view(record,rows.get(source.objectiveId))};
        }
        need(source.source.planRev===null&&clock()<scheduleDraft.notBefore,'SCHEDULE_DRAFT_STALE',
          '目标已更改或执行时刻已到，请重新登记定时草案。');
      }else if(repeat){
        need(recurrenceDraft&&draft&&user.sessionId===draft.sessionId&&user.sourceSeq>draft.sourceSeq&&
          user.messageId!==draft.messageId&&words===recurrenceConfirmation(runId,recurrenceDraft),
          'RECURRENCE_CONFIRMATION_REQUIRED','请在原主聊天下一条消息确认同一工单和完整周期规则。');
        if(record){
          need(same(record.contract.recurrence,recurrenceDraft),'STALE_CONTRACT','原周期计划已变，不能替换规则。');
          return {accepted:true,...view(record,rows.get(source.objectiveId))};
        }
        need(source.source.planRev===null&&clock()<recurrenceDraft.anchor,'RECURRENCE_DRAFT_STALE','目标已更改或周期起点已到，请重新登记周期草案。');
      }else if(draft&&!record){
        const started=new Set(frames.filter(f=>f.op==='goal_contract').map(f=>f.payload.rootRunId));
        const pending=frames.filter(f=>f.op==='new'&&f.payload.panel?.draftOrigin?.sessionId===user.sessionId&&!started.has(f.run_id));
        const confirms=words==='开始 '+runId || (pending.length===1&&pending[0].run_id===runId&&['开始刚才那单','开始刚才那单。'].includes(words));
        need(user.sessionId===draft.sessionId && user.sourceSeq>draft.sourceSeq &&
        user.messageId!==draft.messageId && confirms,
        'DRAFT_CONFIRMATION_REQUIRED','请在原主聊天另发一条：开始 '+runId);
      }
    }
    const criteria = input.criteria ?? record?.contract.criteria ?? [{id:'delivery', description:source.source.acceptance,
      required:true, method:'reviewed-delivery', environment:env.workspace}];
    const budget = input.budget ?? record?.contract.budget ?? nativeBudget;
    const scope = {workspace:env.workspace, effects:['workspace.write']};
    const nativeRoutes=record?record.contract.nativeRoutes:pinned;
    const nativeBackups=record?record.contract.nativeBackups:(backupGrantInput?pinnedBackups??undefined:undefined);
    const nativeBackupGrant=record?record.contract.nativeBackupGrant:backupGrantInput;
    if(user.kind==='owner-panel'){
      if(input.runId)receipts.verify(env,user,source,criteria,budget,scope,nativeRoutes,nativeBackups,nativeBackupGrant);
      else receipts.record(env,user,source,criteria,budget,scope,nativeRoutes,nativeBackups,nativeBackupGrant);
    }
    const prior=rows.get(source.objectiveId);
    if(record&&user.kind==='owner-panel'&&!input.runId)return {accepted:true,...view(record,prior)};
    need(!prior?.retiring,'GOAL_WRITER_DRAIN_PENDING','旧会话的原写入尚未排空，仅保留原工单待核对。');
    if(expectedVersion!==undefined)need(record?.state.version===expectedVersion&&record?.state.status==='paused_by_user','STALE_GOAL','目标状态已变化。');
    if (record) {
      need(same(record.contract.criteria, criteria) && same(record.contract.budget, budget) && same(record.contract.scope, scope),
        'RUN_MIGRATION_REQUIRED', '现有目标不能通过重新启动变更验收、预算或范围。');
      if (record.state.status === 'paused_by_user') {
        env.store.update(source.objectiveId, {expectedVersion:record.state.version, ownerEpoch:record.state.ownerEpoch,
          contractDigest:record.contract.contractDigest, requestId:'resume-' + sha([user,record.state.version]), event:{type:'start', resume:true, at:clock()}});
        record = env.store.read(source.objectiveId);
      }
    } else record = env.store.register({rootRunId:runId, requestId:'host-' + sha(user),
      expectedSourceDigest:source.sourceDigest, criteria, scope, authorizationRef:user, budget,nativeRoutes,
      ...(nativeBackups?{nativeBackups}:{}),...(nativeBackupGrant?{nativeBackupGrant}:{}),
      ...(scheduleDraft?{schedule:scheduleDraft}:{}),...(recurrenceDraft?{recurrence:recurrenceDraft}:{} )});
    if (prior && !prior.controller.signal.aborted && prior.agent === agent) {
      if (!stopped.has(record.state.status)) schedule(prior, record.state.wait
        ? {kind:record.state.wait.wakeKind, version:'user-' + sha(user)} : undefined);
      return {accepted:true, ...view(record, prior)};
    }
    if (prior) { await settleRow(prior); open(); }
    const row = attachRow(env, agent, record, {wake:record.state.wait
      ? {kind:record.state.wait.wakeKind, version:'user-' + sha(user)} : undefined});
    return {accepted:true, ...view(env.store.read(source.objectiveId), row)};
  }
  function petRows(root,header) {
    // Only scoped, native-session directories supplied by the existing companion reader.
    // A supervisor row is a locator, not authority to read a different workspace.
    let workspace,index,snapshot;
    try {
      const pinned=[supervisor.pathFor(root),join(root,'ledger-v2.ndjson')];
      if(pinned.some(path=>{
        const file=lstatSync(path,{throwIfNoEntry:false});
        return !file?.isFile()||file.nlink!==1||realpathSync.native(path)!==path;
      }))return [];
      workspace=realpathSync(header.cwd);
      index=supervisor.list(root).filter(meta=>meta.sessionId===header.id&&keyFor(meta.workspace)===keyFor(workspace));
      if(!index.length)return [];
      snapshot=storeFor(root).readSnapshot();
    } catch { return []; } // One offline or damaged session must not hide the others.
    const result=[];
    for (const meta of index) {
      try {
        const {contract,state}=snapshot.read(meta.objectiveId);
        if(contract.authorizationRef.sessionId!==header.id||keyFor(contract.scope.workspace)!==keyFor(workspace)||
          contract.source.rootRunId!==meta.runId||state.status==='cancelled')continue;
        // Unclaimed schedules belong in Plans, not in the companion's task activity.
        if((contract.schedule||contract.recurrence)&&state.scheduleOutcome==='armed')continue;
        const phase=state.status==='succeeded'?'reported':state.status==='paused_by_user'?'paused':
          parked.has(state.status)||state.status==='failed_terminal'?'blocked':state.status==='ready'?'ready':null;
        // Progress of active work is owned by the original role ticket, not the goal's reservation.
        if(!phase)continue;
        const reconciliation=contract.schedule||contract.recurrence?({
          unknown:'原操作结果待核对，无需重试。',
          usage_unknown:'原用量待核对，无需重试。',
        })[state.operation?.status]:null;
        const passive=reconciliation??passiveWaitDetail(state);
        result.push({sessionId:header.id,runId:meta.runId,title:contract.source.goal,phase,
          needsUser:!passive&&['blocked','paused'].includes(phase),
          reason:waitingForAccounting(state)?'等待渠道用量计量，无需重试。':passive??(state.operation?'原调用尚待核对。':state.wait?'到原工单查看等待原因。':null),
          updatedAt:new Date(state.updatedAt||Date.now()).toISOString()});
      } catch {} // Unknown/invalid ledger row is not a status or an action.
    }
    return result;
  }

  // The board reads the authoritative state for originals already in its page.
  // The compact home read does not need long-term goal projections.
  function planRows(root,agent,ids,{includeLong=false,complete=false}={}) {
    if(!isRootChat(agent.session)||!ids.length&&(!complete||!lstatSync(join(root,'ledger-v2.ndjson'),{throwIfNoEntry:false})))return new Map();
    const wanted=new Set(ids),workspace=realpathSync(agent.session.header.cwd);
    const snap=storeFor(realpathSync(root)).readSnapshot();
    const contracts=new Map(),drafts=new Map(),rows=new Map();
    for(const frame of snap.frames){
      if(frame.op==='goal_contract'&&(complete||wanted.has(frame.payload.rootRunId)))contracts.set(frame.payload.rootRunId,frame);
      if(frame.op==='new'&&(complete||wanted.has(frame.run_id))&&frame.payload.panel?.draftOrigin)drafts.set(frame.run_id,frame);
    }
    // A full plan list must distinguish missing projections from an empty original journal.
    const requireVisible=runId=>need(wanted.has(runId),'PLAN_PROJECTION_UNAVAILABLE','暂时无法读取计划原单。');
    for(const [runId,draft] of drafts){
      if(draft.payload.panel.draftOrigin?.sessionId!==agent.session.id)continue;
       const schedule=draft.payload.panel.scheduleDraft,repeat=draft.payload.panel.recurrenceDraft;
      const frame=contracts.get(runId);
       if(frame||(!schedule&&!repeat&&!includeLong))continue;
      requireVisible(runId);
       rows.set(runId,schedule?{kind:'once',...schedule,status:'draft',outcome:'draft'}:repeat?{kind:'recurring',rule:repeat,status:'draft',outcome:'draft',nextPeriod:recurrenceWindow(repeat,repeat.anchor),recentPeriods:[]}:
        {kind:'long',status:'draft',goal:draft.payload.goal});
    }
    for(const [runId,frame] of contracts){
       const kind=frame.payload.schedule?'once':frame.payload.recurrence?'recurring':'long';
       if(kind==='once'?!drafts.get(runId)?.payload.panel.scheduleDraft||
         drafts.get(runId).payload.panel.draftOrigin.sessionId!==agent.session.id:kind==='recurring'?!drafts.get(runId)?.payload.panel.recurrenceDraft||
         drafts.get(runId).payload.panel.draftOrigin.sessionId!==agent.session.id:!includeLong)continue;
      if(!scheduledOwner(frame.payload,agent,workspace))continue;
      requireVisible(runId);
      try{
        const record=snap.read(frame.run_id);
        const {contract,state}=record;
        if(contract.source.rootRunId!==runId||!scheduledOwner(contract,agent,workspace))continue;
        if(kind==='long'){
          rows.set(runId,{kind,status:state.status,goal:contract.source.goal,
            ...(state.operation?{operationKind:state.operation.action.kind,operationStatus:state.operation.status}:{})});
        }else if(kind==='recurring'){
          rows.set(runId,repeatPlanView(contract,state));
        }else{
          const {notBefore,expiresAt}=effectiveGoalSchedule(record);
          rows.set(runId,{kind,notBefore,expiresAt,outcome:state.scheduleOutcome,status:state.status,
            ...(state.operation?.status?{operationStatus:state.operation.status}:{})});
        }
      }catch{rows.set(runId,{kind,status:'held'});}
    }
    return rows;
  }
  async function statusForPanel(agent,{objectiveId}={}) {
    const env = await environment(agent,true);
    if (!env.store) return objectiveId ? {objectiveId, status:'not-found', completionScope:'workspace', overallComplete:false}
      : {completionScope:'workspace', overallComplete:false, goals:[]};
    const snap=env.store.readSnapshot(),frames=snap.frames;
    const ids = objectiveId ? [objectiveId] : [...new Set(frames
      .filter(frame => frame.op === 'goal_contract').map(frame => frame.run_id))].slice(-50);
    const active=new Set(frames.filter(f=>f.op==='goal_contract').map(f=>f.payload.rootRunId));
    const drafts=frames.filter(f=>f.op==='new'&&f.payload.panel?.draftOrigin?.sessionId===agent.session.id&&
      (!f.payload.panel.scheduleDraft&&!f.payload.panel.recurrenceDraft||isRootChat(agent.session))&&!active.has(f.run_id)).map(f=>({
      objectiveId:deriveObjectiveId({engineScope:env.root,rootRunId:f.run_id,newFrameHash:f.hash}),runId:f.run_id,title:f.payload.goal,status:'draft',
      executionAuthorized:false,confirmation:'开始 '+f.run_id,overallComplete:false,
      ...(f.payload.panel.scheduleDraft?scheduleDraftView(f.run_id,f.payload.panel.scheduleDraft):{}),
      ...(f.payload.panel.recurrenceDraft?{schedule:{kind:'recurring',rule:f.payload.panel.recurrenceDraft,...makeRecurringSchedule(f.payload.panel.recurrenceDraft),outcome:'draft'},confirmation:recurrenceConfirmation(f.run_id,f.payload.panel.recurrenceDraft),nextAction:'enable_repeat'}:{})}));
    if(objectiveId&&drafts.some(d=>d.objectiveId===objectiveId))return drafts.find(d=>d.objectiveId===objectiveId);
    const latest=new Map();
    for(const frame of frames)if(frame.op==='goal_contract')latest.set(frame.run_id,frame.payload);
    const goals = ids.flatMap(id => {
      const payload=latest.get(id);
      if(payload&&!inGoalScope(payload,agent,env.workspace))return [];
      try {
        return [view(snap.read(id),rows.get(id))];
      }
      catch (error) { return {objectiveId:id, status:'held', reason:errorCode(error), completionScope:'workspace', overallComplete:false}; }
    });
    return objectiveId ? goals[0]??{objectiveId,status:'not-found',completionScope:'workspace',overallComplete:false} :
      {completionScope:'workspace', overallComplete:false, goals:[...goals,...drafts]};
  }
  async function rescheduleOnceFromChat(agent,{runId,scheduleVersion,runAt,deadline}={},signal){
    open();signal?.throwIfAborted();
    const user=directUser(ctx,agent);
    need(isRootChat(agent.session),'MAIN_USER_REQUIRED','只在原主聊天改期。');
    need(/^r-ui-[a-f0-9-]{36}$/u.test(runId??'')&&Number.isSafeInteger(scheduleVersion)&&scheduleVersion>0,
      'INVALID_SCHEDULE','请提供原工单号和当前定时版本。');
    // The preview opens only a read environment; both preview and commit re-read the same journal.
    const env=await environment(agent,true);
    signal?.throwIfAborted();open();
    need(same(directUser(ctx,agent),user),'USER_TURN_CHANGED','主聊天用户回合已经变化。');
    need(env.store,'MISSING_TICKET','当前会话没有该定时计划。');
    const {objectiveId}=env.store.source(runId);
    const record=env.store.read(objectiveId),{contract,state}=record;
    need(contract.schedule&&scheduledOwner(contract,agent,env.workspace),'MISSING_TICKET','当前会话没有该定时计划。');
    need(scheduleGrantIntact(agent.session,record),'GRANT_SOURCE_CHANGED','原定时授权来源已变化。');
    const row=rows.get(objectiveId),now=clock(),current=goalScheduleVersion(state),prior=state.scheduleChange;
    const words=userText(agent.session.eventAt(user.sourceSeq)?.data?.content);
    if(prior&&same(prior.source,user)&&scheduleVersion===current-1&&runAt===iso(prior.window.notBefore)&&
      deadline===iso(prior.window.expiresAt)&&words===scheduleRescheduleConfirmation(runId,scheduleVersion,prior.window))return view(record,row);
    need(scheduleVersion===current,'STALE_SCHEDULE','定时版本已变。先查询原单，再确认当前计划。');
    const existing=effectiveGoalSchedule(record);
    need(state.status==='waiting_schedule'&&state.scheduleOutcome==='armed'&&!state.operation&&now<existing.expiresAt,
      'SCHEDULE_NOT_MOVABLE','只可改期尚未领取、未暂停且未过期的计划。');
    const window=parseScheduleWindow(runAt,deadline,now);
    need(!same(window,existing),'UNCHANGED_SCHEDULE','新时间窗与当前时间窗相同。');
    const confirmation=scheduleRescheduleConfirmation(runId,scheduleVersion,window);
    if(words!==confirmation)return {status:'confirmation_required',runId,objectiveId,scheduleVersion,
      currentWindow:{runAt:iso(existing.notBefore),deadline:iso(existing.expiresAt)},
      proposedWindow:{runAt,deadline},confirmation};
    // A claim, pause or competing change that wins the same ledger CAS prevents the change.
    env.store.update(objectiveId,{expectedVersion:state.version,ownerEpoch:state.ownerEpoch,contractDigest:contract.contractDigest,
      event:{type:'schedule_rescheduled',scheduleVersion,source:user,window,at:now}});
    const next=env.store.read(objectiveId);
    if(row)remember(row,next.state);
    return view(next,row);
  }
  async function resumeOnceFromChat(agent,{runId,pauseVersion}={},signal){
    open();signal?.throwIfAborted();
    const user=directUser(ctx,agent);
    need(isRootChat(agent.session),'MAIN_USER_REQUIRED','只在原主聊天恢复定时。');
    need(/^r-ui-[a-f0-9-]{36}$/u.test(runId??'')&&Number.isSafeInteger(pauseVersion)&&pauseVersion>0,
      'INVALID_SCHEDULE','请提供原定时工单号和当前暂停版本。');
    const env=await environment(agent,true);
    signal?.throwIfAborted();open();
    need(same(directUser(ctx,agent),user),'USER_TURN_CHANGED','主聊天用户回合已经变化。');
    need(env.store,'MISSING_TICKET','当前会话没有该定时计划。');
    const {objectiveId}=env.store.source(runId),record=env.store.read(objectiveId),{contract,state}=record;
    need(contract.schedule&&scheduledOwner(contract,agent,env.workspace),'MISSING_TICKET','当前会话没有该定时计划。');
    need(scheduleGrantIntact(agent.session,record),'GRANT_SOURCE_CHANGED','原定时授权来源已变化。');
    const row=rows.get(objectiveId),prior=state.scheduleResume;
    if(prior&&prior.pauseVersion===pauseVersion&&same(prior.source,user))return view(record,row);
    need(state.version===pauseVersion,'STALE_GOAL','定时状态已变化，请查询同一工单。');
    need(state.status==='paused_by_user'&&state.scheduleOutcome==='armed'&&!state.operation,
      'SCHEDULE_NOT_RESUMABLE','只可恢复尚未领取的原计划；已领取的先核对原操作。');
    const now=clock(),window=effectiveGoalSchedule(record);
    need(now<window.notBefore,'SCHEDULE_RESUME_WINDOW_PASSED','原时间已到，不补跑。需要执行时请另约未来时间。');
    const confirmation=scheduleResumeConfirmation(runId,pauseVersion,window);
    need(userText(agent.session.eventAt(user.sourceSeq)?.data?.content)===confirmation,
      'SCHEDULE_RESUME_CONFIRMATION_REQUIRED','请在原主聊天明确回复：'+confirmation);
    need(!row?.inFlight&&!row?.retiring,'GOAL_WRITER_DRAIN_PENDING','原任务仍在排空，暂不恢复。');
    env.store.update(objectiveId,{expectedVersion:pauseVersion,ownerEpoch:state.ownerEpoch,contractDigest:contract.contractDigest,
      event:{type:'schedule_resumed',source:user,pauseVersion,at:now}});
    // A previous pause stopped the old row. Only the current original session can attach this new wake.
    if(row){row.controller.abort();if(row.timer)clearImmediate(row.timer);}
    const next=env.store.read(objectiveId);
    return view(next,attachRow(env,agent,next));
  }
  async function cancelOnceFromChat(agent,{runId}={},signal){
    open();signal?.throwIfAborted();
    const user=directUser(ctx,agent);
    need(isRootChat(agent.session)&&/^r-ui-[a-f0-9-]{36}$/u.test(runId??''),
      'SCHEDULE_CANCEL_CONFIRMATION_REQUIRED','请在原主聊天按当前工单的取消提示回复。');
    const words=userText(agent.session.eventAt(user.sourceSeq)?.data?.content);
    need(words==='取消定时 '+runId||words.startsWith('取消定时 '+runId+' '),
      'SCHEDULE_CANCEL_CONFIRMATION_REQUIRED','请在原主聊天按当前工单的取消提示回复。');
    const env=await environment(agent);
    signal?.throwIfAborted();open();
    need(same(directUser(ctx,agent),user),'USER_TURN_CHANGED','主聊天用户回合已经变化。');
    need(env.store,'MISSING_TICKET','当前会话没有该定时计划。');
    const {objectiveId}=env.store.source(runId);
    const record=env.store.read(objectiveId),{contract,state}=record;
    need(contract.schedule&&scheduledOwner(contract,agent,env.workspace),'MISSING_TICKET','当前会话没有该定时计划。');
    const version=goalScheduleVersion(state),confirmation=scheduleCancelConfirmation(runId,version);
    need(words===confirmation,'SCHEDULE_CANCEL_CONFIRMATION_REQUIRED','请在原主聊天明确回复：'+confirmation);
    if(state.scheduleOutcome==='cancelled')return view(record,rows.get(objectiveId));
    const now=clock();
    // A delayed expiry tick must not let a late cancel replace the original deadline outcome.
    need(state.scheduleOutcome!=='expired'&&
      !(state.status==='waiting_schedule'&&now>=effectiveGoalSchedule(record).expiresAt),
      'SCHEDULE_EXPIRED','原计划的执行窗口已结束，不能再取消。');
    need(state.scheduleOutcome==='armed'&&!state.operation,'SCHEDULE_ALREADY_CLAIMED',
      '计划已领取；先查询原单与在途结果，不能当作未派发取消。');
    // No await between reading the fence and committing the cancellation.
    env.store.update(objectiveId,{expectedVersion:state.version,ownerEpoch:state.ownerEpoch,contractDigest:contract.contractDigest,
      event:{type:'schedule_cancelled',source:user,at:now,...(version>1?{scheduleVersion:version}:{})}});
    const row=rows.get(objectiveId);
    if(row){
      row.controller.abort();
      if(row.timer){clearImmediate(row.timer);row.timer=null;}
      forget(row);
    }
    return view(env.store.read(objectiveId),row);
  }
  async function pauseFromChat(agent, {objectiveId}, signal) {
    return pause(agent,{objectiveId},()=>directUser(ctx,agent),signal);
  }
  async function repeatEdit(agent,{runId,scheduleVersion,recurrence}={},signal,type){
    open();signal?.throwIfAborted();const user=directUser(ctx,agent);
    need(isRootChat(agent.session)&&/^r-ui-[a-f0-9-]{36}$/u.test(runId??'')&&Number.isSafeInteger(scheduleVersion),
      'INVALID_RECURRENCE','请提供原主聊周期工单号与当前规则版本。');
    const env=await environment(agent,true);signal?.throwIfAborted();open();
    need(same(directUser(ctx,agent),user),'USER_TURN_CHANGED','主聊天用户回合已经变化。');
    need(env.store,'MISSING_TICKET','当前会话没有该周期计划。');
    const {objectiveId}=env.store.source(runId),record=env.store.read(objectiveId),{contract,state}=record;
    need(contract.recurrence&&scheduledOwner(contract,agent,env.workspace),'MISSING_TICKET','当前会话没有该周期计划。');
    need(scheduleGrantIntact(agent.session,record),'GRANT_SOURCE_CHANGED','原周期授权来源已变化。');
    const row=rows.get(objectiveId),words=userText(agent.session.eventAt(user.sourceSeq)?.data?.content),r=state.repeat;
    const prior=type==='repeat_changed'?r.change:type==='repeat_resumed'?r.resume:r.cancel;
    if(prior&&same(prior.source,user)&&prior.requestVersion===scheduleVersion)return view(record,row);
    need(scheduleVersion===r.version,'STALE_SCHEDULE','周期规则版本已变化。');
    need(!state.operation&&!state.reservation&&state.scheduleOutcome==='armed','RECURRENCE_IN_FLIGHT','本期尚未核清，先暂停并核对原单。');
    let rule,confirmation;
    if(type==='repeat_changed'){
      rule=validateRecurrenceRule(recurrence);need(rule.anchor>clock(),'INVALID_RECURRENCE','改期规则需要未来起点。');
      need(state.status==='waiting_schedule','RECURRENCE_NOT_MOVABLE','只可改期等待中的周期。');
      confirmation=repeatChangeConfirmation(runId,scheduleVersion,rule);
    }else if(type==='repeat_resumed'){
      need(state.status==='paused_by_user','RECURRENCE_NOT_PAUSED','周期并未暂停。');
      need(!row?.inFlight&&!row?.retiring,'GOAL_WRITER_DRAIN_PENDING','原操作仍在排空。');
      need(recurrenceWindow(repeatRule(contract,state),clock()+1),'RECURRENCE_ENDED','该周期没有未来期次。');
      confirmation=repeatResumeConfirmation(runId,scheduleVersion);
    }else confirmation=repeatCancelConfirmation(runId,scheduleVersion);
    if(words!==confirmation)return {status:'confirmation_required',runId,objectiveId,scheduleVersion,
      currentRule:repeatRule(contract,state),...(rule?{proposedRule:rule}:{}),confirmation};
    env.store.update(objectiveId,{expectedVersion:state.version,ownerEpoch:state.ownerEpoch,contractDigest:contract.contractDigest,
      event:{type,scheduleVersion,source:user,...(rule?{rule}:{}),at:clock()}});
    if(row){row.controller.abort();if(row.timer){clearImmediate(row.timer);row.timer=null;}}
    const next=env.store.read(objectiveId);
    if(type==='repeat_cancelled'){if(row)forget(row);return view(next,row);}
    return view(next,attachRow(env,agent,next));
  }
  const changeRepeatFromChat=(agent,input,signal)=>repeatEdit(agent,input,signal,'repeat_changed');
  const resumeRepeatFromChat=(agent,input,signal)=>repeatEdit(agent,input,signal,'repeat_resumed');
  const cancelRepeatFromChat=(agent,input,signal)=>repeatEdit(agent,input,signal,'repeat_cancelled');
  async function pause(agent,{objectiveId,version},admit,signal){
    signal?.throwIfAborted(); open(); const user=admit();
    const env = await environment(agent);
    // Before accepting the pause, an interrupted request must not revoke the existing writer.
    signal?.throwIfAborted(); open(); need(same(admit(),user),'USER_TURN_CHANGED','主聊天用户回合已经变化。');
    need(env.store, 'MISSING_TICKET', '当前会话没有目标工单。');
    const record = env.store.read(objectiveId), row = rows.get(objectiveId);
    need(inGoalScope(record.contract,agent,env.workspace),'MISSING_TICKET','当前会话没有该目标工单。');
    if(version!==undefined)need(record.state.version===version,'STALE_GOAL','目标状态已变化。');
    row?.controller.abort();
    if (row?.timer) { clearImmediate(row.timer); row.timer = null; }
    if (!stopped.has(record.state.status)) {
      if (row?.runner) await row.runner.pause(objectiveId);
      else {
        let settled = false;
        for (let attempt = 0; attempt < 3 && !settled; attempt++) {
          const fresh = env.store.read(objectiveId);
          if (stopped.has(fresh.state.status)) break;
          try {
            env.store.update(objectiveId, {expectedVersion:fresh.state.version, ownerEpoch:fresh.state.ownerEpoch,
              contractDigest:fresh.contract.contractDigest, event:{type:'pause', at:clock()}});
            settled = true;
          } catch (error) { if (!['VERSION_CONFLICT','STALE_OWNER','ENGINE_BUSY'].includes(error.code)) throw error; }
        }
        need(stopped.has(env.store.read(objectiveId).state.status), 'PAUSE_CONFLICT', '暂停遇到并发更新，请核对当前目标。');
      }
    }
    return {...view(env.store.read(objectiveId), row), cancellation:'requested; writer settlement is not implied'};
  }
  async function drainRows(timeoutMs, finishCurrent) {
    const results=await Promise.all([...rows.values()].map(row=>settleRow(row,timeoutMs,finishCurrent)));
    return {drained:results.every(row=>row.drained),results};
  }
  function drain(options = {}) {
    return drainRows(Number.isSafeInteger(options.timeoutMs)?options.timeoutMs:undefined, false);
  }
  if (wakePollMs > 0) {
    wakeTimer = setInterval(() => void wakeCycle(), wakePollMs);
    wakeTimer.unref?.();
    void recoverAvailableAgents();
  }
  function close() {
    if(closeRound)return closeRound;
    if(closeVerified)return Promise.resolve({closed:true,drainVerified:true,pending:0});
    // Stop admissions synchronously, before capturing which durable operations may finish.
    // A queued task or an observer without a reservation cannot become an admitted writer.
    if (!closed) {
      closed=true;
      admissions.abort();
      for (const row of rows.values()) {
        if (!row.inFlight || row.controller.signal.aborted) continue;
        try { row.closeOperationId = row.store.read(row.id).state.operation?.id ?? null; }
        catch { /* If the ledger cannot prove the reservation, keep the force fence. */ }
      }
    }
    if (wakeTimer) { clearInterval(wakeTimer); wakeTimer = null; }
    closeRound=Promise.resolve().then(async()=>{
      lifetime.abort();
      const result=await drainRows(undefined, true);
      closeVerified=result.drained;
      return {closed:true,drainVerified:result.drained,pending:result.results.filter(row=>!row.drained).length,results:result.results};
    }).finally(()=>{closeRound=null;});
    return closeRound;
  }
  return {boardAction,draftFromChat,startFromChat,startOnceFromChat,startRepeatFromChat,changeRepeatFromChat,resumeRepeatFromChat,cancelRepeatFromChat,rescheduleOnceFromChat,resumeOnceFromChat,cancelOnceFromChat,statusFromChat:statusForPanel,statusForPanel,planRows,pauseFromChat,recoverFromHost:recoverForAgent,
    recoverAvailableAgents,retireFromHost,petRows,drain,close,wakeNow:wakeCycle};
}
