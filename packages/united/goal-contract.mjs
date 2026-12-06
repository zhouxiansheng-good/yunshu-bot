/**
 * Pure projections of United's existing authority log. No files, workers or
 * model tools are opened here. Contract registration and verifier observations
 * are trusted host-adapter inputs: a model saying `independent: true` is not an
 * authorization or a real observation. Callers must preserve that boundary.
 */
import {validRoutes,validBackupRoutes,sameRoute,stages,backupPurpose} from './goal-member-route.mjs';
import { createHash } from 'node:crypto';
import {businessMethods,businessCriteria,validField,panelAcceptance} from './goal-business.mjs';
import {followMethod,followCriterion,consentLine} from './goal-followup.mjs';
import { posix, win32 } from 'node:path';
import { canonical, digestRequest } from './task-engine/bin/ledger-v2.mjs';
import { validateRecurrenceRule } from './goal-recurrence.mjs';

export class GoalContractError extends Error {
  constructor(code, message) { super(message); this.name = 'GoalContractError'; this.code = code; }
}
const need = (ok, code, message) => { if (!ok) throw new GoalContractError(code, message); };
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const sha = value => createHash('sha256').update(canonical(value), 'utf8').digest('hex');
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
export const boardId=id=>typeof id==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
const positive = value => Number.isSafeInteger(value) && value > 0;
const text = (value, max = 2000) => typeof value === 'string' && value.trim().length > 0 &&
  value.length <= max && !value.includes('\0');
const identifier = value => text(value, 80) && /^[a-zA-Z][a-zA-Z0-9._:-]*$/u.test(value);
const copy = value => JSON.parse(JSON.stringify(value));
function keys(value, expected, code, label) {
  need(plain(value) && Object.keys(value).length === expected.length &&
    expected.every(key => Object.hasOwn(value, key)), code, label + ' has missing or unexpected fields.');
}
function jsonValue(value, seen = new Set(), depth = 0) {
  need(depth <= 64, 'INVALID_LEDGER', 'Authority data is too deeply nested.');
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number') { need(Number.isFinite(value), 'INVALID_LEDGER', 'Nonfinite authority number.'); return; }
  need((Array.isArray(value) || plain(value)) && !seen.has(value), 'INVALID_LEDGER', 'Authority frames must be acyclic JSON.');
  seen.add(value);
  for (const child of Object.values(value)) jsonValue(child, seen, depth + 1);
  seen.delete(value);
}
function checkedFrames(frames) {
  need(Array.isArray(frames), 'INVALID_LEDGER', 'Pass the complete United authority frames.');
  let previous = '';
  for (let index = 0; index < frames.length; index++) {
    const frame = frames[index];
    jsonValue(frame);
    need(plain(frame) && frame.seq === index + 1 && frame.prev_hash === previous && hex(frame.hash) &&
      text(frame.run_id, 128) && text(frame.op, 80) && plain(frame.payload),
    'INVALID_LEDGER', 'Authority frame order or identity is invalid.');
    const {hash, ...body} = frame;
    need(createHash('sha256').update(previous + canonical(body), 'utf8').digest('hex') === hash &&
      frame.req_digest === digestRequest({op:frame.op, payload:frame.payload}),
    'INVALID_LEDGER', 'Authority frame digest does not match its content.');
    previous = hash;
  }
  return frames;
}
function checkAddress(engineScope, rootRunId) {
  need(text(engineScope, 4096) && typeof rootRunId === 'string' && /^r-[a-zA-Z0-9-]{1,120}$/u.test(rootRunId),
    'INVALID_SOURCE', 'A goal needs its original engine scope and root ticket.');
}
export function deriveObjectiveId({engineScope, rootRunId, newFrameHash} = {}) {
  checkAddress(engineScope, rootRunId);
  need(hex(newFrameHash), 'INVALID_SOURCE', 'The root new frame hash is required.');
  return 'objective-' + sha([engineScope, rootRunId, newFrameHash]);
}
function panelEdit(payload) {
  if (!text(payload.action_id, 300) || !Array.isArray(payload.evidence) ||
      !payload.evidence.includes('task-action:' + payload.action_id)) return null;
  let edit = payload.panelEdit;
  // Preserve the explicitly recognized R33 source semantics, not arbitrary prose.
  if (!edit && payload.problem?.startsWith('用户从任务台修改了任务目标：') &&
      payload.change?.startsWith('保留原始目标证据，并将后续方案调整为：')) {
    edit = {type:'goal', value:payload.change.slice('保留原始目标证据，并将后续方案调整为：'.length)};
  } else if (!edit && payload.problem?.startsWith('用户从任务台修改步骤 ') &&
      payload.change?.startsWith('后续执行步骤改为：')) {
    edit = {type:'step', stepId:payload.problem.slice('用户从任务台修改步骤 '.length),
      value:payload.change.slice('后续执行步骤改为：'.length)};
  }
  if (!edit) return null;
  if (edit.type === 'goal') keys(edit, ['type','value'], 'INVALID_SOURCE', 'Panel goal edit');
  else if (edit.type === 'step') {
    keys(edit, ['type','stepId','value'], 'INVALID_SOURCE', 'Panel step edit');
    need(text(edit.stepId, 160), 'INVALID_SOURCE', 'Panel step identity is missing.');
  } else throw new GoalContractError('INVALID_SOURCE', 'Unknown panel edit type.');
  need(text(edit.value, edit.type === 'goal' ? 2000 : 4500) && positive(payload.rev),
    'INVALID_SOURCE', 'Panel edit content or revision is invalid.');
  return copy(edit);
}
function sourceDigest(source) {
  // Ordinary dispatch/receive and strategy notes do not revise the contract.
  // A panel edit, including a later reversion, is a distinct source version.
  const {planRev, ...binding} = source;
  return sha({schema:1, ...binding});
}
function projectSource(engineScope, rootRunId, frames) {
  const own = frames.filter(frame => frame.run_id === rootRunId);
  const first = own[0], payload = first?.payload;
  need(first?.op === 'new' && own.filter(frame => frame.op === 'new').length === 1 &&
    text(payload.goal) && text(payload.acceptance) && text(payload.goal_id, 100) && positive(payload.goal_rev),
  'INVALID_SOURCE', 'The original root new frame and its frozen acceptance are required.');
  const target = payload.panel?.target ?? '', modules = payload.panel?.modules ?? [], projectRoot = payload.panel?.projectRoot ?? null;
  need(typeof target === 'string' && target.length <= 500 && !target.includes('\0') &&
    (projectRoot === null || (text(projectRoot, 2048) && (posix.isAbsolute(projectRoot) || win32.isAbsolute(projectRoot)))) &&
    Array.isArray(modules) && modules.length <= 8 && modules.every(identifier) && new Set(modules).size === modules.length,
  'INVALID_SOURCE', 'The original target or module binding is invalid.');
  const source = {engineScope, rootRunId, goalId:payload.goal_id, goalRev:payload.goal_rev, planRev:null,
    goal:payload.goal, acceptance:payload.acceptance, target, projectRoot, modules:copy(modules),
    newFrame:{seq:first.seq, hash:first.hash}, panelRevisions:[],
    ...(Object.hasOwn(payload.panel??{},'scheduleDraft')?{scheduleDraft:validateGoalSchedule(payload.panel.scheduleDraft)}:{}),
    ...(Object.hasOwn(payload.panel??{},'recurrenceDraft')?{recurrenceDraft:validateRecurrenceRule(payload.panel.recurrenceDraft)}:{}),};
  for (const frame of own) {
    if (frame.op !== 'revise') continue;
    need(positive(frame.payload.rev), 'INVALID_SOURCE', 'Plan revision is invalid.');
    source.planRev = frame.payload.rev;
    const edit = panelEdit(frame.payload);
    if (!edit) continue;
    source.panelRevisions.push({seq:frame.seq, hash:frame.hash, revision:frame.payload.rev, panelEdit:edit});
    if (edit.type === 'goal') source.goal = edit.value;
  }
  return {state:'unconfigured', objectiveId:deriveObjectiveId({engineScope, rootRunId, newFrameHash:first.hash}),
    revision:null, sourceDigest:sourceDigest(source), contractDigest:null, source, criteria:[],
    scope:null, authorizationRef:null, budget:null};
}
export function projectGoalSource({engineScope, rootRunId, frames} = {}) {
  checkAddress(engineScope, rootRunId);
  return projectSource(engineScope, rootRunId, checkedFrames(frames));
}
export function validateGoalSchedule(schedule) {
  keys(schedule,['notBefore','expiresAt'],'INVALID_CONTRACT','One-shot schedule');
  const {notBefore,expiresAt}=schedule;
  need(positive(notBefore)&&positive(expiresAt)&&notBefore<expiresAt&&expiresAt<=8640000000000000,
    'INVALID_CONTRACT','A one-shot schedule needs an ordered UTC millisecond window.');
  return {notBefore,expiresAt};
}

function normalizedPayload(payload) {
  const hasRoutes=plain(payload)&&Object.hasOwn(payload,'nativeRoutes');
  const hasBackups=plain(payload)&&Object.hasOwn(payload,'nativeBackups');
  const hasBackupGrant=plain(payload)&&Object.hasOwn(payload,'nativeBackupGrant');
  const hasSchedule=plain(payload)&&Object.hasOwn(payload,'schedule');
  const hasRecurrence=plain(payload)&&Object.hasOwn(payload,'recurrence');
  if(hasRoutes)need(validRoutes(payload.nativeRoutes),'INVALID_CONTRACT','Invalid native primary member bindings.');
  if(hasBackups){
    need(hasRoutes&&validBackupRoutes(payload.nativeBackups),'INVALID_CONTRACT','Invalid named native backup bindings.');
    need(stages.every(stage=>payload.nativeBackups[stage].length===0||payload.nativeRoutes[stage]!==null),
      'INVALID_CONTRACT','A named native backup needs a current primary route.');
    for(const stage of Object.keys(payload.nativeBackups)){
      const primary=payload.nativeRoutes[stage];
      need(payload.nativeBackups[stage].every(route=>!primary||!sameRoute(primary,route)),
        'INVALID_CONTRACT','A named native backup must differ from its primary member.');
    }
  }
  need(!hasBackups||hasBackupGrant,'INVALID_CONTRACT','Named native backups require an original-chat grant.');
  if(hasBackupGrant){
    need(hasBackups,'INVALID_CONTRACT','A native backup grant needs named backup routes.');
    keys(payload.nativeBackupGrant,['sourceMessageId','sessionId','sourceSeq','stages'],'INVALID_CONTRACT','Native backup grant');
    const grant=payload.nativeBackupGrant;
    need(text(grant.sourceMessageId,160)&&text(grant.sessionId,160)&&Number.isSafeInteger(grant.sourceSeq)&&grant.sourceSeq>=0,
      'INVALID_CONTRACT','Native backup grant source is invalid.');
    need(payload.authorizationRef?.kind!=='owner-panel'&&grant.sourceMessageId===payload.authorizationRef?.messageId&&
      grant.sessionId===payload.authorizationRef?.sessionId&&grant.sourceSeq===payload.authorizationRef?.sourceSeq,
      'INVALID_CONTRACT','Native backup grant must bind the original chat user event.');
    keys(grant.stages,stages,'INVALID_CONTRACT','Native backup grant stages');
    let calls=0,tokens=0,cost=0;
    for(const stage of stages){
      const rows=grant.stages[stage];
      need(Array.isArray(rows)&&rows.length===payload.nativeBackups[stage].length,'INVALID_CONTRACT','Native backup grant and routes must align.');
      rows.forEach((row,index)=>{
        keys(row,['memberId','connectionStamp','provider','adapter','purpose','maxCalls','maxTokens','maxCostUsd'],'INVALID_CONTRACT','Native backup grant item');
        const grantRoute={memberId:row.memberId,connectionStamp:row.connectionStamp,provider:row.provider,adapter:row.adapter};
        need(text(row.memberId,200)&&text(row.connectionStamp,200)&&text(row.provider,200)&&['claude','codex'].includes(row.adapter)&&
          sameRoute(grantRoute,payload.nativeBackups[stage][index])&&row.purpose===backupPurpose(stage)&&positive(row.maxCalls)&&
          (row.maxTokens===null||positive(row.maxTokens))&&
          (row.maxCostUsd===null||typeof row.maxCostUsd==='number'&&Number.isFinite(row.maxCostUsd)&&row.maxCostUsd>0),
          'INVALID_CONTRACT','Native backup grant purpose or limit is invalid.');
        need(row.maxCalls<=payload.budget.maxModelCalls&&
          (payload.budget.maxTokens===null||row.maxTokens!==null&&row.maxTokens<=payload.budget.maxTokens)&&
          (payload.budget.maxCostUsd===null||row.maxCostUsd!==null&&row.maxCostUsd<=payload.budget.maxCostUsd),
          'INVALID_CONTRACT','Native backup grant exceeds the goal budget.');
        calls+=row.maxCalls;if(row.maxTokens!==null)tokens+=row.maxTokens;if(row.maxCostUsd!==null)cost+=row.maxCostUsd;
      });
    }
    need(calls<=payload.budget.maxModelCalls&&
      (payload.budget.maxTokens===null||tokens<=payload.budget.maxTokens)&&
      (payload.budget.maxCostUsd===null||cost<=payload.budget.maxCostUsd),
      'INVALID_CONTRACT','Native backup grant aggregate limit exceeds the goal budget.');
  }
  keys(payload, ['objectiveId','rootRunId','sourceDigest','revision','criteria','scope','authorizationRef','budget',...(hasRoutes?['nativeRoutes']:[]),...(hasBackups?['nativeBackups']:[]),...(hasBackupGrant?['nativeBackupGrant']:[]),...(hasSchedule?['schedule']:[]),...(hasRecurrence?['recurrence']:[])],
    'INVALID_CONTRACT', 'Goal contract');
  need(typeof payload.objectiveId === 'string' && /^objective-[a-f0-9]{64}$/u.test(payload.objectiveId) &&
    typeof payload.rootRunId === 'string' && /^r-[a-zA-Z0-9-]{1,120}$/u.test(payload.rootRunId) &&
    hex(payload.sourceDigest) && positive(payload.revision), 'INVALID_CONTRACT', 'Invalid goal contract identity or revision.');
  need(Array.isArray(payload.criteria) && payload.criteria.length > 0 && payload.criteria.length <= 64,
    'INVALID_CONTRACT', 'A contract needs one to 64 explicit criteria.');
  const ids = new Set();
  for (const criterion of payload.criteria) {
    const business=businessMethods.includes(criterion?.method);
    const boundFile = ['reviewed-file-sha256',followMethod,...businessMethods].includes(criterion?.method);
    keys(criterion, ['id','description','required','method','environment',...(boundFile?['artifact']:[])], 'INVALID_CONTRACT', 'Criterion');
    if(business){
      keys(criterion.artifact,['path','field','equals'],'INVALID_CONTRACT','JSON field condition');
      need(validField(criterion.artifact),'INVALID_CONTRACT','Unsupported JSON field condition.');
    } else if (boundFile) {
      keys(criterion.artifact,['path','sha256'],'INVALID_CONTRACT','Reviewed file');
      const {path,sha256}=criterion.artifact;
      need(text(path,500) && !/[\\:\x00-\x1f\x7f]/u.test(path) &&
        path.split('/').every(part=>part && part!=='.' && part!=='..') && hex(sha256),
        'INVALID_CONTRACT','Expected a workspace-relative delivery path and a lowercase SHA256.');
    }
    need(identifier(criterion.id) && !ids.has(criterion.id) && text(criterion.description) &&
      typeof criterion.required === 'boolean' && text(criterion.method, 160) && text(criterion.environment, 500),
    'INVALID_CONTRACT', 'Criterion identity, method or environment is invalid.');
    ids.add(criterion.id);
  }
  need(payload.criteria.some(criterion => criterion.required), 'INVALID_CONTRACT', 'At least one criterion must be required.');
  const follow=followCriterion(payload.criteria);
  if(follow)need(payload.criteria.every(c=>c.environment==='current-workspace'||c.environment===payload.scope?.workspace),'INVALID_CONTRACT','Milestones must use the same workspace.');
  keys(payload.scope, ['workspace','effects'], 'INVALID_CONTRACT', 'Goal scope');
  const {workspace, effects} = payload.scope;
  need(text(workspace, 4096) && !/[\x00-\x1f]/u.test(workspace) &&
    (posix.isAbsolute(workspace) || win32.isAbsolute(workspace) && win32.parse(workspace).root !== '\\') &&
    Array.isArray(effects) && effects.length <= 32 && effects.every(identifier) && new Set(effects).size === effects.length,
  'INVALID_CONTRACT', 'Scope needs an absolute workspace and distinct effect identifiers.');
  if(payload.authorizationRef?.kind==='owner-panel'){
    keys(payload.authorizationRef,['kind','sessionId','requestId'],'INVALID_CONTRACT','Desktop authorization');
    need(text(payload.authorizationRef.sessionId,160)&&boardId(payload.authorizationRef.requestId),'INVALID_CONTRACT','Invalid owner panel reference.');
  }else{
  keys(payload.authorizationRef, ['sessionId','messageId','sourceSeq'], 'INVALID_CONTRACT', 'Authorization reference');
  const authorization = payload.authorizationRef;
  need(text(authorization.sessionId, 160) && text(authorization.messageId, 160) &&
    Number.isSafeInteger(authorization.sourceSeq) && authorization.sourceSeq >= 0,
  'INVALID_CONTRACT', 'Authorization must reference the original host user event.');
  }
  need(!(hasSchedule&&hasRecurrence),'INVALID_CONTRACT','单次定时与周期计划不能同时绑定。');
  if(hasSchedule){
    validateGoalSchedule(payload.schedule);
    need(payload.authorizationRef.kind!=='owner-panel','INVALID_CONTRACT','A one-shot schedule requires original chat authority.');
  }
  if(hasRecurrence){
    validateRecurrenceRule(payload.recurrence);
    need(payload.authorizationRef.kind!=='owner-panel','INVALID_CONTRACT','周期计划需要原主聊天授权。');
  }
  keys(payload.budget, ['maxAttempts','maxModelCalls','maxTokens','maxCostUsd'], 'INVALID_CONTRACT', 'Goal budget');
  const budget = payload.budget;
  // Null means this dimension is not metered here; it never grants Infinity or
  // bypasses the existing driver's admission, run limits or provider policy.
  need(positive(budget.maxAttempts) && positive(budget.maxModelCalls) &&
    (budget.maxTokens === null || positive(budget.maxTokens)) &&
    (budget.maxCostUsd === null || typeof budget.maxCostUsd === 'number' && Number.isFinite(budget.maxCostUsd) && budget.maxCostUsd > 0),
  'INVALID_CONTRACT', 'Explicit finite attempt/call limits and valid resource limits are required.');
  return copy(payload);
}
export function validateGoalContract({source, payload, previousContracts = [], engineScope} = {}) {
  need(plain(source) && plain(source.source) && source.source.engineScope === engineScope &&
    source.sourceDigest === sourceDigest(source.source) &&
    source.objectiveId === deriveObjectiveId({engineScope, rootRunId:source.source.rootRunId, newFrameHash:source.source.newFrame?.hash}),
  'INVALID_SOURCE', 'Use the current authoritative source projection.');
  need(Array.isArray(previousContracts), 'INVALID_CONTRACT', 'Pass ordered prior contract frames.');
  let workspace = null, previousSeq = 0;
  for (let index = 0; index < previousContracts.length; index++) {
    const frame = previousContracts[index], old = normalizedPayload(frame?.payload);
    need(frame.op === 'goal_contract' && frame.run_id === source.objectiveId &&
      Number.isSafeInteger(frame.seq) && frame.seq > previousSeq && old.revision === index + 1 &&
      old.objectiveId === source.objectiveId && old.rootRunId === source.source.rootRunId,
    'INVALID_CONTRACT', 'Contract history has a different binding or nonconsecutive revision.');
    if (workspace !== null) need(old.scope.workspace === workspace, 'INVALID_CONTRACT', 'Root workspace cannot change between contracts.');
    workspace = old.scope.workspace; previousSeq = frame.seq;
  }
  const value = normalizedPayload(payload);
  if(source.source.scheduleDraft)
    need(canonical(value.schedule)===canonical(source.source.scheduleDraft),'INVALID_CONTRACT','启用的窗口必须与已冻结的定时草案一致。');
  if(source.source.recurrenceDraft)
    need(canonical(value.recurrence)===canonical(source.source.recurrenceDraft),'INVALID_CONTRACT','启用的周期规则必须与已冻结的草案一致。');
  const next=followCriterion(value.criteria);
  const business=value.criteria.some(c=>businessMethods.includes(c.method));
  if(business)need(!source.source.target && !source.source.modules?.length &&
    (source.source.goal===source.source.acceptance || value.authorizationRef.kind==='owner-panel' && source.source.acceptance===panelAcceptance) && canonical(value.criteria)===canonical(businessCriteria(source.source.goal)),
    'INVALID_CONTRACT','业务条件必须完整对应原用户目标。');
  else if(next)need(value.authorizationRef.kind!=='owner-panel' && !source.source.target && !source.source.modules?.length &&
    source.source.acceptance.split(/\r?\n/u).includes(consentLine(next)),'INVALID_CONTRACT','Follow-up is not bound to the original ticket acceptance.');
  need(value.objectiveId === source.objectiveId && value.rootRunId === source.source.rootRunId,
    'INVALID_CONTRACT', 'Contract belongs to a different original goal.');
  need(value.sourceDigest === source.sourceDigest, 'STALE_CONTRACT', 'The original goal source changed; register its current version explicitly.');
  need(value.revision === previousContracts.length + 1, 'INVALID_CONTRACT', 'Contract revision must advance exactly once.');
  if (workspace !== null) need(value.scope.workspace === workspace, 'INVALID_CONTRACT', 'Root workspace cannot change between contracts.');
  return value;
}
export function projectGoalContract({engineScope, rootRunId, frames, contractFrame} = {}) {
  const projected = projectGoalSource({engineScope, rootRunId, frames});
  const history = frames.filter(frame => frame.op === 'goal_contract' &&
    (frame.run_id === projected.objectiveId || frame.payload?.objectiveId === projected.objectiveId));
  if (!history.length) {
    need(contractFrame === undefined, 'INVALID_CONTRACT', 'The supplied contract frame is not authoritative.');
    return projected;
  }
  const latest = history.at(-1);
  if (contractFrame !== undefined) need(canonical(contractFrame) === canonical(latest),
    'INVALID_CONTRACT', 'Only the latest authoritative contract frame can be selected.');
  const previous = [];
  for (const frame of history) {
    // Validate each historical contract against the root as it existed then.
    const atRegistration = projectSource(engineScope, rootRunId, frames.slice(0, frame.seq));
    validateGoalContract({source:atRegistration, payload:frame.payload, previousContracts:previous, engineScope});
    need(frame.run_id === projected.objectiveId, 'INVALID_CONTRACT', 'Contract event must use its objective run identity.');
    previous.push(frame);
  }
  const payload = validateGoalContract({source:projected, payload:latest.payload, previousContracts:history.slice(0, -1), engineScope});
  return {...projected, state:'configured', objectiveId:payload.objectiveId, revision:payload.revision,
    contractDigest:sha({engineScope, ...payload}), criteria:payload.criteria, scope:payload.scope,
    authorizationRef:payload.authorizationRef, budget:payload.budget,...(Object.hasOwn(payload,'nativeRoutes')?{nativeRoutes:payload.nativeRoutes}:{}),...(Object.hasOwn(payload,'nativeBackups')?{nativeBackups:payload.nativeBackups}:{}),...(Object.hasOwn(payload,'nativeBackupGrant')?{nativeBackupGrant:payload.nativeBackupGrant}:{}),
     ...(Object.hasOwn(payload,'schedule')?{schedule:payload.schedule}:{}),
     ...(Object.hasOwn(payload,'recurrence')?{recurrence:payload.recurrence}:{})};
}
function observation(value, ids) {
  keys(value, ['criterionId','contractDigest','status','kind','evidenceRefs','verifier'], 'INVALID_EVIDENCE', 'Observation');
  need(ids.has(value.criterionId) && hex(value.contractDigest) && ['pass','fail','unknown'].includes(value.status) &&
    ['real','simulated'].includes(value.kind) && Array.isArray(value.evidenceRefs) && value.evidenceRefs.length <= 64,
  'INVALID_EVIDENCE', 'Observation identity, status or evidence kind is invalid.');
  for (const ref of value.evidenceRefs) {
    keys(ref, ['uri','sha256'], 'INVALID_EVIDENCE', 'Evidence reference');
    need(text(ref.uri, 4096) && hex(ref.sha256), 'INVALID_EVIDENCE', 'Evidence needs an immutable reference and SHA-256.');
  }
  keys(value.verifier, ['independent','id'], 'INVALID_EVIDENCE', 'Verifier');
  need(typeof value.verifier.independent === 'boolean' && text(value.verifier.id, 160),
    'INVALID_EVIDENCE', 'A trusted host verifier identity is required.');
  return value;
}
export function evaluateGoalEvidence(contract, observations) {
  need(plain(contract) && contract.state === 'configured' && plain(contract.source) && hex(contract.contractDigest),
    'INVALID_CONTRACT', 'Evaluate a complete current contract projection.');
  const payload = normalizedPayload({objectiveId:contract.objectiveId, rootRunId:contract.source.rootRunId,
    sourceDigest:contract.sourceDigest, revision:contract.revision, criteria:contract.criteria, scope:contract.scope,
    authorizationRef:contract.authorizationRef, budget:contract.budget,...(Object.hasOwn(contract,'nativeRoutes')?{nativeRoutes:contract.nativeRoutes}:{}),...(Object.hasOwn(contract,'nativeBackups')?{nativeBackups:contract.nativeBackups}:{}),...(Object.hasOwn(contract,'nativeBackupGrant')?{nativeBackupGrant:contract.nativeBackupGrant}:{}),
      ...(Object.hasOwn(contract,'schedule')?{schedule:contract.schedule}:{}),
      ...(Object.hasOwn(contract,'recurrence')?{recurrence:contract.recurrence}:{})});
  need(contract.sourceDigest === sourceDigest(contract.source) &&
    contract.objectiveId === deriveObjectiveId({engineScope:contract.source.engineScope,
      rootRunId:contract.source.rootRunId, newFrameHash:contract.source.newFrame?.hash}) &&
    contract.contractDigest === sha({engineScope:contract.source.engineScope, ...payload}),
    'INVALID_CONTRACT', 'Contract projection content no longer matches its binding.');
  need(Array.isArray(observations), 'INVALID_EVIDENCE', 'Pass host-adapter observations as an ordered array.');
  const ids = new Set(contract.criteria.map(criterion => criterion.id)), latest = new Map();
  for (const value of observations) { observation(value, ids); latest.set(value.criterionId, value); }
  const criteria = contract.criteria.map(criterion => {
    const value = latest.get(criterion.id), reasons = [];
    if (!value) reasons.push('missing-observation');
    else {
      if (value.contractDigest !== contract.contractDigest) reasons.push('stale-contract');
      if (value.kind !== 'real') reasons.push('simulated-evidence');
      if (!value.verifier.independent) reasons.push('verifier-not-independent');
      if (!value.evidenceRefs.length) reasons.push('missing-evidence');
      if (value.status === 'unknown') reasons.push('unknown-result');
      if (value.status === 'fail') reasons.push('criterion-failed');
    }
    const status = reasons.length === 0 ? 'pass' : value?.status === 'fail' &&
      value.contractDigest === contract.contractDigest && value.kind === 'real' && value.verifier.independent &&
      value.evidenceRefs.length ? 'fail' : 'unknown';
    return {id:criterion.id, required:criterion.required, status, reasons,
      evidenceRefs:copy(value?.evidenceRefs ?? [])};
  });
  const missing = criteria.filter(criterion => criterion.required && criterion.status !== 'pass')
    .map(criterion => ({criterionId:criterion.id, reasons:[...criterion.reasons]}));
  // Eligibility is evidence qualification, never a succeeded event. The host
  // still owns independent final verification, authority and runtime fences.
  // This pure function cannot read artifacts: its trusted adapter must verify
  // live hashes, environment/method and freshness against the current contract.
  return {eligible:missing.length === 0, contractDigest:contract.contractDigest, criteria, missing};
}


