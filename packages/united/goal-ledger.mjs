// Internal host API, deliberately not a model tool. Authorization references and
// verifier observations must originate in their existing trusted host adapters.
// Goal contracts and runtime events share United's original authority log; they
// use their own run_id so the legacy ticket reducer never sees unknown goal ops.
import { closeSync, existsSync, openSync, realpathSync, unlinkSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { LedgerV2, canonical, digestRequest } from './task-engine/bin/ledger-v2.mjs';
import { projectGoalContract, projectGoalSource, validateGoalContract } from './goal-contract.mjs';
import {heldReservation,prepareFrozenRegistration,compareFrozenRegistration,frozenRegistrationNote} from './goal-frozen-registration.mjs';
import { initialGoalRun, reduceGoalRun } from './goal-runner.mjs';

const need = (ok, code, message) => {
  if (!ok) throw Object.assign(new Error(message), {code});
};
const requestPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const objectivePattern = /^objective-[a-f0-9]{64}$/u;
const workspaceKey = path => process.platform==='win32' ? path.toLowerCase() : path;
const projectKey = contract => workspaceKey(contract.source.projectRoot ?? contract.scope.workspace);
const sessionKey = /^[a-f0-9]{64}$/u;
function workspaceHold(cause) {
  return Object.assign(new Error('同一工作区还有未结算的原操作，不能发起新的写入或核验。', {cause}),
    {code:'WORKSPACE_RECONCILIATION_REQUIRED'});
}
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

function serializable(value) {
  const seen = new Set();
  function visit(node) {
    if (node === null || typeof node === 'string' || typeof node === 'boolean') return;
    if (typeof node === 'number') { need(Number.isFinite(node), 'BAD_EVENT', 'Nonfinite event number.'); return; }
    need((plain(node) || Array.isArray(node)) && !seen.has(node), 'BAD_EVENT', 'Event must be an acyclic JSON value.');
    seen.add(node);
    for (const child of Object.values(node)) visit(child);
    seen.delete(node);
  }
  visit(value);
  need(Buffer.byteLength(canonical(value)) <= 256 * 1024, 'BAD_EVENT', 'Goal event is too large.');
}

export function createGoalLedgerStore({engineRoot, engineScope, sharedEngineRoot, clock = () => new Date().toISOString()}) {
  need(typeof engineRoot === 'string' && isAbsolute(engineRoot) && existsSync(engineRoot),
    'BAD_ENGINE', 'Use the existing absolute United data root.');
  need(typeof engineScope === 'string' && engineScope.length > 0 && engineScope.length <= 4096,
    'BAD_SCOPE', 'Goal authority needs the original session/workspace scope.');
  // Must be the same data root used by united.mjs, not the installed code root.
  const root = realpathSync(engineRoot), file = join(root, 'ledger-v2.ndjson'), lock = join(root, '.united.lock');
  const shared = sharedEngineRoot === undefined ? null : realpathSync(sharedEngineRoot);
  const sessions = shared === null ? null : join(shared,'sessions');
  if (sessions) need(workspaceKey(dirname(root)) === workspaceKey(sessions) && sessionKey.test(basename(root)),
    'BAD_ENGINE', '原账本不在当前引擎的会话目录内。');
  function timestamp() {
    const at = clock();
    need(typeof at === 'string' && Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === at,
      'BAD_CLOCK', 'Goal events need a canonical ISO timestamp.');
    return at;
  }

  function locked(work) {
    let fd;
    try { fd = openSync(lock, 'wx'); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      throw Object.assign(new Error('United is already committing; retry this observation later.'), {code:'ENGINE_BUSY'});
    }
    try {
      // LedgerV2 caches frames. Reload under the shared lock for every mutation.
      const result = work(new LedgerV2(file));
      need(!result || typeof result.then !== 'function', 'ASYNC_TRANSACTION', 'Do not await work while holding the United lock.');
      return result;
    } finally { closeSync(fd); unlinkSync(lock); }
  }

  function load(ledger, objectiveId, scope = engineScope) {
    need(objectivePattern.test(objectiveId), 'BAD_OBJECTIVE', 'Invalid objective identity.');
    const contracts = ledger.framesOf(objectiveId).filter(frame => frame.op === 'goal_contract');
    const latest = contracts.at(-1);
    need(latest, 'MISSING_CONTRACT', 'No authoritative contract for this objective.');
    const contract = projectGoalContract({engineScope:scope, rootRunId:latest.payload.rootRunId, frames:ledger.frames});
    need(contract.objectiveId === objectiveId && contract.state === 'configured', 'BAD_BINDING', 'Contract objective mismatch.');
    let state = initialGoalRun(contract);
    for (const frame of ledger.framesOf(objectiveId)) {
      if (frame.op !== 'goal_run') continue;
      const p = frame.payload;
      // A new contract never silently resets previous costs or revives work.
      // Migration/drain is a separate, not yet enabled host operation.
      need(p.contractDigest === contract.contractDigest, 'STALE_RUN', 'An existing run needs explicit contract migration and writer reconciliation.');
      need(p.objectiveId === objectiveId && p.previousVersion === state.version && p.ownerEpoch === state.ownerEpoch,
        'RUN_CORRUPT', 'Goal runtime event order is inconsistent.');
      // Untagged frames authenticate the original floating-point decision. Never re-price them.
      need(p.budgetMath === undefined || p.budgetMath === 2 || p.budgetMath === 3 && p.event?.type === 'operation_result', 'RUN_CORRUPT', 'Unrecognized budget arithmetic.');
      const next = reduceGoalRun(state, p.event, {contract,budgetMath:p.budgetMath});
      need(next.version === state.version + 1 && next.contractDigest === contract.contractDigest &&
        digestRequest(next) === p.stateDigest, 'RUN_CORRUPT', 'Goal runtime replay does not match its committed digest.');
      state = next;
    }
    return {contract, state};
  }

  function source(rootRunId) {
    return projectGoalSource({engineScope, rootRunId, frames:new LedgerV2(file).frames});
  }

  function register(input) {
    need(plain(input) && requestPattern.test(input.requestId), 'BAD_REQUEST', 'Contract registration needs a stable host request ID.');
    serializable(input);
    return locked(ledger => {
      const projected = projectGoalSource({engineScope, rootRunId:input.rootRunId, frames:ledger.frames});
      need(input.expectedSourceDigest === projected.sourceDigest, 'STALE_SOURCE', 'The goal changed; observe the current original ticket first.');
      const objectiveId = projected.objectiveId;
      const priorContracts = ledger.framesOf(objectiveId).filter(frame => frame.op === 'goal_contract');
      const opId = 'goal-contract:' + objectiveId + ':' + input.requestId;
      const replay = ledger.findByOp(opId);
      const payload = {objectiveId, rootRunId:input.rootRunId, sourceDigest:projected.sourceDigest,
        revision:replay ? replay.payload.revision : priorContracts.length + 1,
        criteria:input.criteria, scope:input.scope, authorizationRef:input.authorizationRef, budget:input.budget,
        ...(Object.hasOwn(input,'nativeRoutes')?{nativeRoutes:input.nativeRoutes}:{}),
        ...(Object.hasOwn(input,'nativeBackups')?{nativeBackups:input.nativeBackups}:{}),
        ...(Object.hasOwn(input,'nativeBackupGrant')?{nativeBackupGrant:input.nativeBackupGrant}:{}),
         ...(Object.hasOwn(input,'schedule')?{schedule:input.schedule}:{}),
         ...(Object.hasOwn(input,'recurrence')?{recurrence:input.recurrence}:{})};
      if (replay) {
        need(replay.run_id === objectiveId && replay.op === 'goal_contract' &&
          digestRequest(replay.payload) === digestRequest(payload), 'DIGEST_CONFLICT', 'The registration request ID was reused for a different contract.');
        return load(ledger, objectiveId);
      }
      need(!ledger.framesOf(objectiveId).some(frame => frame.op === 'goal_run'),
        'RUN_MIGRATION_REQUIRED', 'Drain and migrate an existing run before changing its contract.');
      // Validate before append: malformed contracts must never poison the log.
      const validated = validateGoalContract({source:projected, payload, previousContracts:priorContracts, engineScope});
      const frame = ledger.commit({runId:objectiveId, opId, op:'goal_contract', payload:validated, at:timestamp()}).frame;
      const contract = projectGoalContract({engineScope, rootRunId:input.rootRunId, frames:ledger.frames, contractFrame:frame});
      return {contract, state:initialGoalRun(contract)};
    });
  }

  function read(objectiveId) { return load(new LedgerV2(file), objectiveId); }

  function workspaceBlockedIn(ledger, contract, rootOfLedger = root) {
    // The supervisor and host queue are not durable authority. Pause and
    // restart can both leave a reserved operation without a running row.
    const issued=new Set(),contracts=new Map(),roots=new Map();
    for(const frame of ledger.frames){
      if(frame.op==='new')roots.set(frame.run_id,frame.payload.panel?.projectRoot);
      if(frame.op==='goal_contract')contracts.set(frame.run_id,frame.payload);
      if(frame.op==='goal_run'&&frame.payload.event?.type==='operation_prepared')issued.add(frame.run_id);
    }
    for(const id of issued){
      if(rootOfLedger===root && id===contract.objectiveId)continue;
      const binding=contracts.get(id), path=roots.get(binding?.rootRunId) ?? binding?.scope?.workspace;
      need(typeof path==='string' && isAbsolute(path),'RUN_CORRUPT','原写入缺少有效项目绑定。');
      if(workspaceKey(path)!==projectKey(contract))continue;
      const scope=rootOfLedger===root?engineScope:rootOfLedger;
      if(load(ledger,id,scope).state.operation)return true;
    }
    return false;
  }
  function siblingBlocked(contract) {
    if(!sessions)return false;
    try {
      need(realpathSync(sessions)===sessions,'BAD_ENGINE','会话目录不能重定向。');
      for(const name of readdirSync(sessions)) {
        if(!sessionKey.test(name))continue;
        const dir=join(sessions,name);
        if(workspaceKey(dir)===workspaceKey(root))continue;
        const st=lstatSync(dir,{throwIfNoEntry:false});
        if(!st)continue;
        need(st.isDirectory()&&!st.isSymbolicLink()&&realpathSync(dir)===dir,'BAD_ENGINE','发现重定向的原会话目录。');
        const path=join(dir,'ledger-v2.ndjson'), entry=lstatSync(path,{throwIfNoEntry:false});
        if(!entry)continue;
        need(entry.isFile()&&!entry.isSymbolicLink()&&entry.nlink===1,'BAD_ENGINE','原会话账本不是独立文件。');
        if(workspaceBlockedIn(new LedgerV2(path,{readOnly:true}),contract,dir))return true;
      }
      return false;
    } catch(error) { throw workspaceHold(error); }
  }
  function withProjectAdmission(contract, work) {
    if(!shared)return work();
    // The desktop carrier supplies this builtin. United's standalone reads
    // and original CLI commands still import under Node 20 without SQLite.
    const DatabaseSync=process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
    need(typeof DatabaseSync==='function','WORKSPACE_GATE_UNAVAILABLE','当前宿主无法核验项目写权，未派工。');
    const dir=join(shared,'goal-admission-locks');
    try { mkdirSync(dir); } catch(error) { if(error.code!=='EEXIST')throw error; }
    need(realpathSync(dir)===dir,'BAD_ENGINE','项目写权目录不能重定向。');
    const path=join(dir,digestRequest(projectKey(contract))+'.sqlite');
    const entry=lstatSync(path,{throwIfNoEntry:false});
    need(!entry||entry.isFile()&&!entry.isSymbolicLink()&&entry.nlink===1,'BAD_ENGINE','项目写权锁不是独立文件。');
    // This DB stores no authority or task data. Its OS lock is released if the
    // process dies; the synced original ledger still holds any issued operation.
    const db=new DatabaseSync(path);
    try {
      db.exec('PRAGMA busy_timeout=200; BEGIN IMMEDIATE;');
    } catch(error) {
      db.close();
      if(error.errcode===5)throw workspaceHold(error); // SQLITE_BUSY
      throw error;
    }
    try { return work(); } finally { db.close(); }
  }
  function workspaceBlocked(objectiveId) {
    const ledger=new LedgerV2(file,{readOnly:true});
    const {contract}=load(ledger,objectiveId);
    return workspaceBlockedIn(ledger,contract)||siblingBlocked(contract);
  }

  function update(objectiveId, {expectedVersion, ownerEpoch, contractDigest, event, requestId} = {}) {
    need(plain(event), 'BAD_EVENT', 'A typed runtime event is required.');
    serializable(event);
    need(requestId === undefined || requestPattern.test(requestId), 'BAD_REQUEST', 'Invalid runtime request ID.');
    return locked(ledger => {
      const {contract, state} = load(ledger, objectiveId);
      need(contractDigest === contract.contractDigest, 'STALE_CONTRACT', 'Runtime contract revision is no longer current.');
      const opId = 'goal-run:' + objectiveId + ':' + (requestId ?? 'version-' + expectedVersion);
      const replay = ledger.findByOp(opId);
      if (replay) {
        need(replay.run_id === objectiveId && replay.op === 'goal_run' &&
          replay.payload.previousVersion === expectedVersion &&
          replay.payload.contractDigest === contractDigest && replay.payload.ownerEpoch === ownerEpoch &&
          digestRequest(replay.payload.event) === digestRequest(event),
          'DIGEST_CONFLICT', 'The runtime request ID was reused for another operation.');
        return state;
      }
      need(Number.isSafeInteger(expectedVersion) && expectedVersion === state.version,
        'VERSION_CONFLICT', 'Observe the current goal version before committing.');
      need(Number.isSafeInteger(ownerEpoch) && ownerEpoch === state.ownerEpoch,
        'STALE_OWNER', 'A superseded owner cannot commit this goal.');
      // Version the frame, not the request: retrying an old request ID keeps its original digest.
      // V2 frames ignored additional usage fields; only a V3 result may spend an explicit exact carry.
      const carry=event.type==='operation_result'&&event.usage!=null&&Object.hasOwn(event.usage,'costUsdExact');
      const budgetMath=carry?3:['operation_prepared','operation_result'].includes(event.type)?2:undefined;
      const next = reduceGoalRun(state, event, {contract,budgetMath});
      need(next.version === state.version + 1 && next.contractDigest === contract.contractDigest &&
        next.ownerEpoch >= state.ownerEpoch, 'BAD_TRANSITION', 'Goal transition violated its authority fence.');
      const payload = {objectiveId, contractDigest, previousVersion:state.version, ownerEpoch, event, ...(budgetMath?{budgetMath}:{}), stateDigest:digestRequest(next)};
      const commit=()=>{
        ledger.commit({runId:objectiveId, opId, op:'goal_run', payload, at:timestamp()});
        return next;
      };
      if(event.type==='operation_prepared'&&next.operation)return withProjectAdmission(contract,()=>{
        if(workspaceBlockedIn(ledger,contract)||siblingBlocked(contract))throw workspaceHold();
        return commit();
      });
      return commit();
    });
  }

  function quietTicket(runId){
    // Refuse links, a live owner, or a pause. Never traverse asset paths or touch a role lease.
    const a=join(root,'runs'),b=join(a,runId);
    try{for(const p of [a,b]){const st=lstatSync(p,{throwIfNoEntry:false});if(!st?.isDirectory()||st.isSymbolicLink())return false;}
    return !['role-owner.json','paused-by-owner.json'].some(n=>lstatSync(join(b,n),{throwIfNoEntry:false}));
    }catch(e){if(['EACCES','EPERM','EBUSY','ENOTDIR','ENOENT'].includes(e.code))return false;throw e;}
  }
  function attemptFrozenRegistration(id,fence,expectedRun){
    if(!heldReservation(fence))return {status:'stale'};
    // Periodic probes need not claim the kernel lock just to wait for another owner.
    // The trusted row's run is checked again under lock before deriving any packet.
    if(expectedRun!==undefined){
      if(typeof expectedRun!=='string'||!/^r-[a-zA-Z0-9-]{1,120}$/u.test(expectedRun))return {status:'stale'};
      if(!quietTicket(expectedRun)||lstatSync(lock,{throwIfNoEntry:false}))return {status:'deferred'};
    }
    return locked(ledger=>{
      const record=load(ledger,id),s=record.state,run=record.contract.source.rootRunId;
      if(s.version!==fence.version||s.ownerEpoch!==fence.ownerEpoch||s.contractDigest!==fence.contractDigest||
         s.operation?.id!==fence.operation.id||!heldReservation(s)||(expectedRun!==undefined&&run!==expectedRun))return {status:'stale'};
      if(!quietTicket(run))return {status:'deferred'};
      const job=prepareFrozenRegistration(ledger,record);
      // The input must precede the frozen operation. A later registration cannot make it eligible.
      if(!job)return {status:'inapplicable'};
      if(ledger.findByOp(job.dispatch.id))return {status:frozenRegistrationNote(ledger,record)?'complete':'conflict'};
      const receipt=compareFrozenRegistration(job);
      if(!receipt)return {status:'inapplicable'};
      if(!quietTicket(run))return {status:'deferred'};
      const frame=ledger.commit({runId:id,op:'goal_side_read',opId:job.dispatch.id,payload:{dispatch:job.dispatch,receipt},at:timestamp()}).frame;
      return {status:'complete',frame};
    });
  }
  function runFrozenRegistration(id,fence){return attemptFrozenRegistration(id,fence).frame??null;}
  function probeFrozenRegistration(id,fence,run){
    try{return attemptFrozenRegistration(id,fence,run).status;}
    catch(e){if(e?.code==='ENGINE_BUSY')return 'deferred';throw e;}
  }
  // The panel reads all displayed rows from one verified chain. No writer lock or recovery.
  function readSnapshot(){const ledger=new LedgerV2(file,{readOnly:true});return {frames:ledger.frames,read:id=>{const r=load(ledger,id);return {...r,frozenRead:frozenRegistrationNote(ledger,r)};}};}
  return {source, register, read, update, readSnapshot,workspaceBlocked,runFrozenRegistration,probeFrozenRegistration};
}

