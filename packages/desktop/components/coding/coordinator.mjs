/** Yunshu delegates coding; the selected agent owns the code changes. */
import { nativeFailure,notifySignal,transportSignal } from '../system/channel-failure-signal.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, readdirSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createLedger } from './vendor/dsh-codex-peer/lib/ledger.js';
import { locateCodex } from './vendor/dsh-codex-peer/lib/locate.js';
import { runPeerRequest } from './vendor/dsh-codex-peer/lib/execute.js';
import { workspaceBackend } from './vendor/dsh-codex-peer/lib/windows-workspace.js';
import { commandReceipts } from './command-evidence.mjs';
import { recoverWriterCheckReceipts } from './native-command-journal.mjs';
import { auditCacheEntries } from './scoped-removals.mjs';
import { projectTarget, absentAtDispatch, writerScopeChanges, normalizeDirectoryRenames, normalizeDirectoryCreates, directoryOperationBaseline, directoryIdentity } from './scaffold-scope.mjs';
import { createStageWorktree, removeUnusedStage, requireCleanGitRoot, requireGitHead, requireStageWorktree } from './stage.mjs';
import { probeRelay } from './relay-auth.mjs';
import { channelIssue } from '../system/channel-status.mjs';
import { claudeHome, locateClaude, probeClaudeRelay } from './claude-relay.mjs';
import { runClaudeRequest } from './claude-runner.mjs';
import * as handoff from './handoff-release.mjs';
import * as wire from './handoff-wire.mjs';
import { UnitedCodingBridge } from './united-bridge.mjs';
import { candidatePublication, observeProgress, progressView, progressFingerprint, PROGRESS_CAPABILITIES } from './progress.mjs';
import { prepareVerification, runVerification, readVerificationReceipt } from './verification-process.mjs';
import { implementationAttempt, artifactAttempt, bindImplementation, bindVerifiedArtifact, spentTokens, diagnosisAttempt, diagnosisHold, cumulativeArtifact } from './attempts.mjs';
import { hasWriterRecord, writerHold, writerBinding, prepareWriter, runWriter, readWriterEvidence, terminalBinding, recordFencedResult, freshImplementationHashes } from './writer-authority.mjs';
import { assertSharedRulesSnapshot, composeAgentSystemPrompt, rulesBinding, sameRulesBinding } from '../persona/shared/community-rules.mjs';
import {captureRoleContext,sameRoleInputs} from './role-context.mjs';
import {nativeSource} from './creative-review-identity.mjs';


const PREAMBLE = [
  'You are the selected coding executor for Yunshu Bot. Yunshu coordinates and verifies; it does not write code.',
  'Work only in the named workspace and file scope. Do not treat your final message as proof of completion.',
  'Report exact changed files, checks run, native session and remaining issues. Never invent test results.',
  'Do not read Yunshu memory, DSH profiles or credentials unless the task explicitly requires them.',
].join('\n');
const FRESH_DISPATCH = Symbol('fresh-dispatch-validated-under-original-lock');
const CODEX_EXECUTOR_RULES = '你是云舒共同体的执行协作者。只按当前工单合同在允许的工作区和文件范围内执行；不把最终答复当作完成证据；按实际改动和真实检查结果回报。';

function hash(value) { return createHash('sha256').update(value).digest('hex'); }
function fileHash(path) {
  if (!existsSync(path)) return null;
  if (!statSync(path).isFile()) throw new TypeError('expected file is not regular: ' + path);
  return hash(readFileSync(path));
}
function atomicJson(path, value) {
  const temporary = path + '.' + process.pid + '.' + Math.random().toString(16).slice(2) + '.new';
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', 'utf8');
  renameSync(temporary, path);
}
// Call only with readWriterEvidence's bound native result. These are observed
// facts, not a terminal attempt status or permission to verify/promote/replay.
function settledWriterObservation(evidence, attempt) {
  const response = evidence.result?.response, outcome = response?.outcome;
  if (response?.kind !== 'run' || !outcome
    || !['completed', 'failed', 'aborted', 'timeout'].includes(outcome.status)) return null;
  const known = !attempt.fresh || outcome.fresh?.providerOutcomeKnown === true;
  const observation = { runId: outcome.runId ?? null,
    nativeSessionId: attempt.fresh ? null : outcome.threadId ?? null,
    resumedNativeSessionId: attempt.fresh ? null : outcome.resumedThreadId ?? null,
    runnerStatus: outcome.status, outcomeKnown: known,
    usage: outcome.usage ?? null, costUsd: outcome.costUsd ?? null };
  if (attempt.fresh) {
    observation.fresh = { ...attempt.fresh, ...outcome.fresh, providerOutcomeKnown: known };
    if (!known) observation.fresh.reason ??= 'fresh-provider-outcome-unknown';
    else if (!Object.hasOwn(outcome.fresh, 'reason')) delete observation.fresh.reason;
  }
  return observation;
}
function copyAtomically(source, target) {
  mkdirSync(dirname(target), { recursive: true });
  const temporary = join(dirname(target), '.' + basename(target) + '.yunshu-' + randomUUID() + '.new');
  try {
    copyFileSync(source, temporary);
    renameSync(temporary, target);
  } finally {
    if (existsSync(temporary)) rmSync(temporary);
  }
}
function requiredText(value, field, limit = 8000) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit)
    throw new TypeError(field + ' must be nonempty text of at most ' + limit + ' characters');
  return value.trim();
}
function inside(parent, target) {
  const part = relative(parent, target);
  return part === '' || (part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part));
}
function canonicalPath(path) {
  let current = resolve(path);
  const pending = [];
  for (;;) {
    try { lstatSync(current); return resolve(realpathSync(current), ...pending); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const parent = dirname(current);
    if (parent === current) throw new Error('cannot resolve state directory');
    pending.unshift(basename(current));
    current = parent;
  }
}
function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(name + ' must be a positive integer');
  return value;
}
function expectedFiles(cwd, value, allowEmpty = false) {
  if (!Array.isArray(value) || (!allowEmpty && value.length < 1) || value.length > 32)
    throw new TypeError('expectedFiles must contain 1–32 relative file paths');
  const files = [...new Set(value.map(item => requiredText(item, 'expected file', 240)))];
  for (const name of files) {
    const path = resolve(cwd, name);
    if (isAbsolute(name) || name.split(/[\\/]/).some(part => part === '..' || part === '.git')
      || name.includes('\0') || name.includes(':') || !inside(cwd, path))
      throw new TypeError('expected file escapes workspace: ' + name);
    if (existsSync(path) && !inside(cwd, realpathSync(path)))
      throw new TypeError('expected file symlink escapes workspace: ' + name);
  }
  assertTargetPaths(cwd, files);
  return files;
}
function assertTargetPaths(cwd, files) {
  for (const name of files) {
    let part = cwd;
    for (const component of relative(cwd, resolve(cwd, name)).split(sep)) {
      part = join(part, component);
      let stat;
      try { stat = lstatSync(part); }
      catch (error) { if (error.code === 'ENOENT') break; throw error; }
      if (stat.isSymbolicLink()) throw new TypeError('expected file traverses symlink: ' + name);
    }
  }
}
// A content hash alone cannot distinguish a planned file from a hard-link alias.
export function unaliasedWriterTargets(cwd,files) {
  assertTargetPaths(cwd,files);
  return files.every(name=>{
    const stat=lstatSync(resolve(cwd,name),{throwIfNoEntry:false});
    return !stat||stat.isFile()&&stat.nlink===1;
  });
}
function snapshot(cwd, files, removableDirs=[]) {
  assertTargetPaths(cwd, files);
  return Object.fromEntries(files.map(name => {
    const path=resolve(cwd,name);
    // Directory state is a typed marker in the existing artifact hash contract.
    return [name, removableDirs.includes(name) && lstatSync(path,{throwIfNoEntry:false})?.isDirectory()
      ? hash('yunshu-declared-directory-v1') : fileHash(path)];
  }));
}

// Scan every workspace entry, including ignored files. Hash ordinary source-sized files;
// metadata-fingerprint large assets so a repository of models/media is still auditable.
export function workspaceSnapshot(cwd, maxFiles, maxHashBytes, hashFileLimit, skipRootGit = false) {
  const entries = new Map();
  const stack = [cwd];
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let files = 0, bytes = 0;
  while (stack.length) {
    const dir = stack.pop();
    for (const child of readdirSync(dir, { withFileTypes: true })) {
      if (skipRootGit && dir === cwd && child.name === '.git') continue;
      const path = join(dir, child.name);
      const name = relative(cwd, path).split(sep).join('/');
      const stat = lstatSync(path, { bigint: true });
      if (stat.isDirectory()) { entries.set(name, 'dir'); stack.push(path); continue; }
      if (++files > maxFiles) throw new Error('scope audit file limit exceeded');
      if (stat.isSymbolicLink()) { entries.set(name, 'link:' + readlinkSync(path)); continue; }
      if (!stat.isFile()) { entries.set(name, 'special:' + stat.mode); continue; }
      if (stat.size > BigInt(hashFileLimit)) {
        entries.set(name, `large:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`);
        continue;
      }
      bytes += Number(stat.size);
      if (bytes > maxHashBytes) throw new Error('scope audit hash byte limit exceeded');
      const digest = createHash('sha256');
      const fd = openSync(path, 'r');
      try {
        for (let count; (count = readSync(fd, buffer, 0, buffer.length, null)) > 0;)
          digest.update(buffer.subarray(0, count));
      } finally { closeSync(fd); }
      entries.set(name, 'file:' + digest.digest('hex'));
    }
  }
  return entries;
}

export function scopeFingerprint(entries) {
  return hash(JSON.stringify([...entries].sort(([a], [b]) => a.localeCompare(b))));
}

function scopeChanges(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])].filter(name => before.get(name) !== after.get(name)).sort();
}

function allowedPaths(cwd, files, operations = {}) {
  const allowed = new Set();
  for (const file of files) {
    const parts = relative(cwd, resolve(cwd, file)).split(sep);
    for (let n = 1; n <= parts.length; n++) allowed.add(parts.slice(0, n).join('/'));
  }
  for (const row of operations.directoryRenames ?? []) {
    allowed.add(row.from); allowed.add(row.to);
  }
  for (const dir of operations.directoryCreates ?? []) allowed.add(dir);
  return allowed;
}
function probeLogin(executable, context = {}) {
  const result = spawnSync(executable, ['login', 'status'], {
    encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CODEX_HOME: context.codexHome },
  });
  const output = String(result.stdout ?? '') + '\n' + String(result.stderr ?? '');
  if (/not logged in/i.test(output)) return { ready: false, reason: 'not-logged-in' };
  if (result.status !== 0) return { ready: false, reason: 'login-probe-failed' };
  if (/logged in/i.test(output)) return { ready: true, reason: 'logged-in' };
  return { ready: false, reason: 'login-status-unknown' };
}
function summary(record, mode = record.recoveryMode ?? 'observe') {
  const last = implementationAttempt(record), active = artifactAttempt(record);
  const diagnosis = diagnosisAttempt(record);
  const used = spentTokens(record);
  const rankPhase=record.rankDelivery?.phase;
  const rankStatus={failed:'verification-failed',verified:'verified-awaiting-promotion',applying:'promotion-needs-reconciliation',promoted:'promoted'}[rankPhase];
  return {
    ticketId: record.ticketId, provider: record.provider, status: rankStatus ?? record.status,
    united: record.united ?? null,
    cwd: record.cwd, workspaceMode: record.workspaceMode ?? 'direct',
    stagePath: record.stage?.path ?? null, sharedRules: record.contractSnapshot?.sharedRules ?? null,
    runCount: record.runs.length, runId: last?.runId ?? null,
    writerAuthority: record.writerAuthority ? { generation: record.writerAuthority.generation,
      attemptId: record.writerAuthority.attemptId, status: record.writerAuthority.status,
      terminal: record.writerAuthority.terminal ?? null } : null,
    lastImplementationAttemptId: last?.attemptId ?? null, activeArtifactAttemptId: active?.attemptId ?? null,
    ...(record.initialProbe ? {initialProbe:{phase:record.initialProbe.phase,requestSha256:record.initialProbe.binding.requestSha256,
      providerOutcomeKnown:record.initialProbe.providerOutcomeKnown===true,publication:candidatePublication(record.initialProbe),automaticReplay:false}} : {}),
    ...(record.rankDelivery ? {rankDelivery:{phase:record.rankDelivery.phase,checkId:record.rankDelivery.receipt?.checkId,
      lastCheckPassed:record.rankDelivery.receipt?.result==='passed',promotionRecorded:record.rankDelivery.phase==='promoted',liveRechecked:false}} : {}),
    ...(last?.fresh ? {freshExecution:structuredClone(last.fresh)} : {}),
    diagnosis: diagnosis ? { attemptId: diagnosis.attemptId, status: diagnosis.status,
      sourceImplementationAttemptId: diagnosis.sourceImplementationAttemptId, sourceCheckId: diagnosis.sourceCheckId,
      responseId: diagnosis.responseId ?? null, inputSha256: diagnosis.inputSha256, requestSha256: diagnosis.requestSha256,
      requestCount: diagnosis.requestCount, requestedModel: diagnosis.requestedModel, reportedModel: diagnosis.reportedModel ?? null,
      outcomeKnown: diagnosis.outcomeKnown, usage: diagnosis.usage, reason: diagnosis.reason,
      scopeUnchanged: diagnosis.scopeUnchanged, proposal: diagnosis.proposal ?? null,
      proposalSha256: diagnosis.proposal ? hash(JSON.stringify(diagnosis.proposal)) : null, automaticAction: 'none' } : null,
    nativeSessionId: last?.nativeSessionId ?? null, usage: last?.usage ?? null,
    costUsd: last?.costUsd ?? null,
    changedFiles: last?.changedFiles ?? [],
    artifactFiles: last?.artifactFiles ?? null, verification: handoff.marked(record) && record.verification ? {
      status:record.verification.status, checkId:record.verification.checkId??null,
      exitCode:record.verification.exitCode??null, reason:record.verification.reason??null,
      passedChecks:record.verification.handoff?.checks??null, liveRechecked:false,
    } : record.verification ?? null,
    scopeAudit: record.scopeAudit ?? 'not-run', outOfScope: record.outOfScope ?? [],
    scopeAuditCoverage: { entries: 'all', sha256UpToBytes: record.auditHashFileLimit ?? null,
      largerFiles: 'size, mtime, ctime and inode' },
    promotion: record.promotion ?? null, reason: rankStatus ? 'rank-recorded-'+rankPhase : record.reason ?? null,
    reconciliation: record.reconciliation ?? (['running', 'outcome-unknown'].includes(record.verification?.status)
      ? { required: true, reason: 'verification-process-tree-unconfirmed' } : null),
    recovery: progressView(record, { mode }),
    tokenBudget: { limit: record.tokenBudget ?? null, used,
      remaining: used === null || record.tokenBudget == null ? null
        : Math.max(0, record.tokenBudget - used), enforcement: 'before-next-run-only' },
  };
}

import { AsyncLocalStorage } from 'node:async_hooks';
import { bindings,workerAdapter,workerEligibility,profiles as workerProfiles,roleCandidates as configuredRoleWorkers } from '../system/worker-profiles.mjs';
export class CodingCoordinator {
  #connection=new AsyncLocalStorage();
  get peer(){return this.#connection.getStore()?.peer??this.basePeer;}
  get claude(){return this.#connection.getStore()?.claude??this.baseClaude;}
  withConnections(fn){
    if(!this.directory || this.#connection.getStore() || this.#dispatchProfile!=='standard'||this.#initialLoopback||this.#wire)return fn();
    return this.#connection.run(bindings(this.directory,this.basePeer,this.baseClaude),fn);
  }
  async prepareReadOnlyCommandPeer(executable, cwd, signal) {
    const peer = this.peer;
    if (process.platform !== 'win32' || this.runner !== runPeerRequest) return peer;
    const env = {...process.env, CODEX_HOME:peer.config.codexHome};
    const backend = await workspaceBackend(executable, peer.config, cwd, env, signal, 'read-only');
    return {...peer, config:{...peer.config, extraArgs:[...(peer.config.extraArgs ?? []), '-c', backend]}};
  }
  routeFor(provider){return this.#connection.getStore()?.routes[provider];}
  // Desktop R42 could exit during ESM linking, before any Codex process existed.
  // Only the bound native receipt can distinguish this from a lost model response.
  writerFailedToLoad(record) {
    const authority = record?.writerAuthority;
    const previous = record && implementationAttempt(record);
    if (this.#dispatchProfile !== 'standard' || record?.provider !== 'codex' ||
        record.status !== 'failed' || record.scopeAudit !== 'passed' || writerHold(record) ||
        previous?.runId || previous?.nativeSessionId || previous?.cancellationRequested ||
        previous?.changedFiles?.length !== 0 || !authority) return false;
    try {
      const { receipt, result } = readWriterEvidence(this.stateDir, authority);
      if (result || receipt.receiptSha256 !== authority.terminal.sha256 ||
          !receipt.assignedBeforeResume || receipt.reason !== 'failed' || receipt.rootExitCode !== 1 ||
          receipt.outputFiles['stdout.log'].bytes !== 0 || receipt.outputFiles['stderr.log'].bytes > 16384) return false;
      const stderr = readFileSync(join(authority.container.directory, 'stderr.log'));
      const importer = join(dirname(authority.container.writer.workerPath), 'vendor', 'dsh-codex-peer', 'lib', 'config.js');
      return hash(stderr) === receipt.outputFiles['stderr.log'].sha256 &&
        stderr.toString('utf8').split(/\r?\n/).includes(
          "Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@deepseek-ai/schemastery' imported from " + importer);
    } catch { return false; }
  }
  providerCheck(provider,probe){
    const row=this.routeFor(provider);
    const cfg=provider==='codex'?this.peer.config:this.claude;
    if(row!==undefined && !row?.enabled)return {available:false,executable:null,ready:false,reason:row?'channel-disabled':'channel-not-selected'};
    const cli=provider==='codex'?this.locate(cfg):this.claudeLocate(cfg);
    const available=cli.available && (!row?.executable || resolve(cli.path)===resolve(row.executable));
    if (row?.mode==='api' && !row.model)
      return {available,executable:available?cli.path:null,ready:false,reason:'worker-model-not-selected'};
    const auth=probe && available?(cfg.channelRef?{ready:true,reason:'relay-configured-unverified'}:
      provider==='codex'?this.authProbe(cli.path,{codexHome:cfg.codexHome}):this.claudeProbe(cfg.home,cli.path)):null;
    return {available,executable:available?cli.path:null,ready:auth?.ready??false,
      reason:!available?'cli-not-found':auth?.reason??'cli-found; auth-not-probed'};
  }
  // Operator configuration, never a ticket/tool argument. The ordinary writer has no
  // attested filesystem role. A blind trial must not fall through to that transport.
  #dispatchProfile;
  #initialLoopback;
  #rankDelivery;
  #handoff;
  #wire;
  #blindHold(ticketId) {
    return { ticketId, reason: 'blind-trial-not-admitted', missing: ['writer-role-attestation',
      'model-input-attestation', 'unknown-code-grader-isolation'] };
  }
  constructor(options = {}) {
    this.#dispatchProfile = Object.hasOwn(options, 'dispatchProfile') ? options.dispatchProfile : 'standard';
    if (!['standard', 'blind-trial'].includes(this.#dispatchProfile)) throw new TypeError('invalid dispatchProfile');
    this.enabled = options.enabled === true;
    this.sharedRulesProvider = typeof options.sharedRulesProvider === 'function' ? options.sharedRulesProvider : null;
    this.sharedRulesRequired = options.sharedRulesRequired === true;
    // Isolated host only. This configuration must never turn normal tool dispatch into a probe.
    this.#initialLoopback = options.initialTicketLoopback == null ? null : structuredClone(options.initialTicketLoopback);
    this.#rankDelivery = options.rankDelivery === 'rank-list-v1';
    if (options.rankDelivery != null && (!this.#rankDelivery || !this.#initialLoopback || !this.enabled || !options.unitedRoot))
      throw new TypeError('rank delivery requires an enabled, explicitly configured isolated host');
    this.stateDir = resolve(options.stateDir ?? join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'yunshu', 'coding'));
    this.united = options.unitedRoot ? new UnitedCodingBridge({ root: options.unitedRoot, cli: options.unitedCli,
      auditHandoff: record => handoff.requireQualification(this,this.#handoff,record),
      auditWriter: record => {
        try {
          this.assertMutationOwner(record.ticketId);
          if (JSON.stringify(this.readTicket(record.ticketId)) !== JSON.stringify(record)) return false;
          return readWriterEvidence(this.stateDir, record.writerAuthority).receipt.receiptSha256 === record.writerAuthority.terminal.sha256;
        }
        catch { return false; }
      }, auditSource: record => {
        if (!record.promotion?.sourceScopeFingerprint || !record.stage) return false;
        requireGitHead(record.cwd, record.stage.head);
        const now = workspaceSnapshot(record.cwd, this.maxAuditFiles, this.maxAuditBytes, this.auditHashFileLimit, true);
        return scopeFingerprint(now) === record.promotion.sourceScopeFingerprint;
      } }) : null;
    this.allowedRoots = (options.allowedRoots ?? []).map(root => realpathSync(root));
    const localDefault=options.handoffRelease && !options.runner && !options.claudeRunner && options.handoffWire===undefined;
    if(localDefault){
      // Validate the controller, including its interpreter, before using its profile reader.
      handoff.hostPolicy(options.handoffRelease,this);
      this.#wire=wire.localCodexProfile(options.handoffRelease.python);
    } else this.#wire=options.handoffWire ? wire.configure(options.handoffWire) : null;
    this.#handoff = handoff.hostPolicy(options.handoffRelease, this, this.#wire);
    if(this.#wire && (!this.#handoff || options.runner || options.claudeRunner || this.#dispatchProfile !== 'standard' || this.#initialLoopback)) throw Error('wire-requires-exclusive-enrolled-host');
    if (this.#handoff && !this.#wire && (this.#dispatchProfile !== 'standard' || this.#initialLoopback || !options.runner || options.runner === runPeerRequest))
      throw new TypeError('handoff isolated rehearsal requires its scripted writer');
    this.maxRunsPerTicket = positiveInteger(options.maxRunsPerTicket ?? 2, 'maxRunsPerTicket');
    this.maxTaskTextChars = positiveInteger(options.maxTaskTextChars ?? 6000, 'maxTaskTextChars');
    this.defaultTokenBudget = options.defaultTokenBudget == null ? null
      : positiveInteger(options.defaultTokenBudget, 'defaultTokenBudget');
    this.maxAuditFiles = positiveInteger(options.maxAuditFiles ?? 100000, 'maxAuditFiles');
    this.maxAuditBytes = positiveInteger(options.maxAuditBytes ?? 2 * 1024 * 1024 * 1024, 'maxAuditBytes');
    this.auditHashFileLimit = positiveInteger(options.auditHashFileLimit ?? 64 * 1024, 'auditHashFileLimit');
    this.runner = options.runner ?? runPeerRequest;
    this.locate = options.locate ?? locateCodex;
    this.authMode = options.authMode ?? 'auto';
    if (!['auto', 'relay', 'login'].includes(this.authMode)) throw new TypeError('Unknown Codex authentication mode');
    this.authProbe = options.authProbe ?? ((executable, context) => {
      if (this.authMode === 'login') return probeLogin(executable, context);
      const relay = probeRelay(context.codexHome);
      return this.authMode === 'auto' && ['official-provider', 'relay-config-unavailable'].includes(relay.reason)
        ? probeLogin(executable, context) : relay;
    });
    const claudeMaxBudgetUsd = options.claudeMaxBudgetUsd ?? null;
    if (claudeMaxBudgetUsd !== null && (typeof claudeMaxBudgetUsd !== 'number' || !Number.isFinite(claudeMaxBudgetUsd)
      || claudeMaxBudgetUsd <= 0))
      throw new TypeError('claudeMaxBudgetUsd must be a positive finite number');
    this.baseClaude = { path: options.claudePath ?? '', claudePath: options.claudePath ?? '', home: claudeHome(options.claudeHome),
      model: options.claudeModel ?? '', maxBudgetUsd: claudeMaxBudgetUsd,
      runTimeoutMs: options.runTimeoutMs ?? 900000 };
    this.claudeLocate = options.claudeLocate ?? locateClaude;
    this.claudeProbe = options.claudeProbe ?? ((home,executable)=>{
      const relay=probeClaudeRelay(home);
      if(relay.ready || !['relay-provider-not-configured','relay-settings-unavailable'].includes(relay.reason))return relay;
      try{
        const reply=spawnSync(executable,['auth','status','--json'],{env:{...process.env,CLAUDE_CONFIG_DIR:home},encoding:'utf8',windowsHide:true,timeout:4000});
        if(reply.status===0 && JSON.parse(reply.stdout).loggedIn===true)return {ready:true,reason:'client-authenticated'};
      }catch{}
      return relay;
    });
    this.claudeRunner = options.claudeRunner ?? runClaudeRequest;
    this.roleProviderOrder = {
      plan: ['claude', 'codex'], execute: ['codex'], review: ['claude', 'codex'],
      ...(options.roleProviderOrder ?? {}),
    };
    this.resilience = null;
    this.checkTimeoutMs = positiveInteger(options.checkTimeoutMs ?? 120000, 'checkTimeoutMs');
    this.recoveryMode = options.recoveryMode ?? 'observe';
    if (!['off', 'observe'].includes(this.recoveryMode))
      throw new TypeError('recoveryMode must be off or observe; enforce is not implemented');
    this.busy = new Map();
    this.mutationOwners = new Map();
    this.checksBusy = new Map();
    this.verificationRunner = options.verificationRunner ?? runVerification;
    this.writerRunner = options.writerRunner ?? runWriter;
    // Explicit source-level API only; the six DSH tools do not expose diagnose.
    // Never discover provider credentials from HOME, process.env or ticket data.
    this.diagnosisSettings = options.diagnosisSettings ? structuredClone(options.diagnosisSettings) : null;
    this.diagnosisOptions = options.diagnosisOptions ? structuredClone(options.diagnosisOptions) : {};
    this.freshSettingsFile = options.freshSettingsFile ?? null;
    this.freshOptions = structuredClone(options.freshOptions ?? {});
    this.basePeer = {
      config: {
        codexPath: options.codexPath ?? '',
        codexHome: resolve(options.codexHome || process.env.CODEX_HOME || join(homedir(), '.codex')),
        stateDir: join(this.stateDir, 'codex-peer'), model: options.model ?? '',
        defaultMode: 'implement', defaultSandbox: 'workspace-write',
        runTimeoutMs: options.runTimeoutMs ?? 45 * 60_000,
        runIdleTimeoutMs: options.runIdleTimeoutMs ?? 15 * 60_000,
        callTimeoutMs: options.runTimeoutMs ?? 900000,
        maxAnswerBytes: 12000, progressKeepLines: 200, terminateGraceMs: 5000,
        extraArgs: [], promptPreamble: PREAMBLE, workspaceDir: '',
      },
      ledger: createLedger({ dir: join(this.stateDir, 'codex-peer') }),
    };
  }

  sharedRulesFor(agent, supplied) {
    if (supplied !== undefined) return assertSharedRulesSnapshot(supplied);
    if (!this.sharedRulesProvider) {
      if (this.sharedRulesRequired) throw new Error('shared-rules-unavailable');
      return null;
    }
    const snapshot = this.sharedRulesProvider(agent);
    if (!snapshot) throw new Error('shared-rules-unavailable');
    return assertSharedRulesSnapshot(snapshot);
  }
  status(probe = true) { return this.withConnections(()=>this.connectionStatus(probe)); }
  roleWorkers(role) {
    if(this.directory?.config)return configuredRoleWorkers(this.directory.config(),role,{enabledOnly:true});
    return (this.roleProviderOrder[role]??[]).map(provider=>({provider,id:provider,name:provider}));
  }
  roleCandidates(role){return this.roleWorkers(role).map(row=>row.id);}
  // Never promote the first *available* member to the owner's configured primary.
  configuredRoleOrder(role){return this.directory?.config?configuredRoleWorkers(this.directory.config(),role).map(row=>row.id):this.roleCandidates(role);}
  withWorker(worker,fn){
    if(!this.directory || this.#dispatchProfile!=='standard'||this.#initialLoopback||this.#wire)return fn();
    return this.#connection.run(bindings(this.directory,this.basePeer,this.baseClaude,worker),fn);
  }
  roleChoices(role,status){return this.roleWorkers(role).map(worker=>{
    const adapter=workerAdapter(worker),check=status.workers?.[worker.id]??status.providers?.[adapter]??{};
    return {...check,provider:worker.provider,adapter,workerId:worker.id,workerName:worker.name,worker};
  }).filter(x=>x.ready);}
  providerForRole(role,status=this.status(true)){return {...(this.roleChoices(role,status)[0]??{provider:null}),candidates:this.roleCandidates(role)};}
  connectionStatus(probe) {
    if (this.#dispatchProfile === 'blind-trial') {
      const held = this.#blindHold(null);
      // Being stopped by policy says nothing about installation or account readiness.
      const provider = { available: null, ready: false, reason: held.reason };
      return { enabled: this.enabled, dispatchProfile: 'blind-trial', admitted: false, reason: held.reason,
        missing: held.missing, providers: { codex: { ...provider }, claude: { ...provider },
          deepseek: { available: false, reason: 'coding-session-adapter-not-integrated' } },
        activeTickets: [...this.busy.keys()], unitedConfigured: Boolean(this.united),
        ...(this.resilience ? { resilience: this.resilience.status() } : {}) };
    }
    const providers={
        codex:{...this.providerCheck('codex',probe),authMode:this.peer.config.channelRef?'api':this.authMode},
        claude:{...this.providerCheck('claude',probe),authMode:this.claude.channelRef?'api':'relay',cliBudgetUsd:this.claude.maxBudgetUsd},
    };
    const workers=Object.create(null);
    for(const worker of workerProfiles(this.directory?.config?.()??{})){
      const adapter=workerAdapter(worker);
      workers[worker.id]=this.routeFor(adapter)?.stamp===worker.stamp?providers[adapter]:this.withWorker(worker,()=>this.providerCheck(adapter,probe));
    }
    return {enabled:this.enabled,providers,workers,
      activeTickets: [...this.busy.keys()], unitedConfigured: Boolean(this.united),
      ...(this.resilience ? { resilience: this.resilience.status() } : {}),
      maxRunsPerTicket: this.maxRunsPerTicket,
      recovery: { ...PROGRESS_CAPABILITIES, mode: this.recoveryMode },
      maxTaskTextChars: this.maxTaskTextChars, defaultTokenBudget: this.defaultTokenBudget,
      tokenBudgetEnforcement: 'before-next-run-only',
    };
  }

  ticketPath(ticketId) {
    if (typeof ticketId !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(ticketId))
      throw new TypeError('ticketId must be 8–80 letters, digits, _ or -');
    return join(this.stateDir, 'tickets', ticketId + '.json');
  }
  readTicket(ticketId) {
    const path = this.ticketPath(ticketId);
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  }
  // A read-only observation for the owner. This does not bind another writer,
  // spend a turn, or imply an authorization that dispatch can consume.
  inspectWriterHandoff(task,memberId) {
    return this.#inspectWriterHandoff(task,memberId,null).view;
  }
  // The panel selects no worker itself. Project only the successor that could
  // be applied here, or the exact already-consumed writer's readback status.
  listWriterHandoff(task,agent) {
    const held=reason=>({eligible:false,reason});
    if(!this.enabled||this.#dispatchProfile!=='standard'||this.#wire||this.#handoff||this.#initialLoopback||!this.directory?.config)
      return held('writer-handoff-scope-unsupported');
    const ticketId='role-'+task.runId,path=this.ticketPath(ticketId);
    const stat=lstatSync(path,{throwIfNoEntry:false});
    if(!stat?.isFile()||stat.nlink!==1)return held('original-writer-record-unavailable');
    const record=this.readTicket(ticketId),q=record?.writerHandoff,contract=record?.contractSnapshot;
    if(q?.status==='applied'){
      const a=record.writerAuthority,last=implementationAttempt(record);
      if(q.schema!==1||q.originalBinding!==task.originalBinding||!contract||
        record.cwd!==this.resolveWorkspace(task.projectRoot,{agent})||record.ticketId!==ticketId||
        contract.goal!==task.goal||contract.acceptance!==task.acceptance||hash(JSON.stringify(contract))!==record.contractHash||
        q.toMemberId!==record.memberId||q.successorGeneration!==a?.generation||
        q.successorAttemptId!==a?.attemptId||q.successorAttemptId!==last?.attemptId||q.basis!==a?.identity?.handoffBasis)
        return held('writer-handoff-receipt-unavailable');
      const members=workerProfiles(this.directory.config()).filter(row=>row.id===q.toMemberId&&row.stamp===record.memberStamp);
      const writerStatus=a.status==='running'?'pending':
        this.readAppliedWriterHandoff(task,agent)?'readback-ready':'held';
      return {...held('writer-handoff-already-applied'),toMemberId:q.toMemberId,
        toMemberName:members.length===1?members[0].name:q.toMemberId,generation:a.generation,writerStatus};
    }
    const confirmation=q?.schema===1&&q.status==='confirmed'&&q.originalBinding===task.originalBinding?q:null;
    const {view,member}=this.#inspectWriterHandoff(task,confirmation?.toMemberId,null,confirmation);
    if(!view.eligible)return view;
    if(confirmation&&confirmation.basis!==view.basis)return held('writer-handoff-basis-changed');
    if(!this.#writerHandoffLocalConnection(member))return held('writer-handoff-explicit-local-connection-required');
    if(record.runs.length>=Math.min(record.effectiveMaxRuns??2,this.maxRunsPerTicket))return held('run-limit-reached');
    const limit=record.tokenBudget??this.defaultTokenBudget;
    if(limit!==null){
      const used=spentTokens(record);
      if(used===null||used>=limit)return held(used===null?'token-usage-unknown':'token-budget-reached');
    }
    if(!this.#writerHandoffRoleContext(task,agent,record))return held('writer-handoff-execution-context-changed');
    return {...view,toMemberName:member.name};
  }
  readAppliedWriterHandoff(task,agent) {
    const ticketId='role-'+task.runId,path=this.ticketPath(ticketId);
    const locked=()=>this.busy.has(ticketId)||existsSync(path+'.lock')||existsSync(path+'.reconcile.lock');
    if(!this.enabled||this.#dispatchProfile!=='standard'||this.#wire||this.#handoff||this.#initialLoopback||locked())return null;
    try{
      const stat=lstatSync(path,{throwIfNoEntry:false});
      if(!stat?.isFile()||stat.nlink!==1)return null;
      const bytes=readFileSync(path),r=JSON.parse(bytes),q=r.writerHandoff,a=r.writerAuthority,c=r.contractSnapshot;
      if(!c||r.ticketId!==ticketId||r.writerPolicy!==1||r.provider!=='codex'||r.stage||r.workspaceMode!=='direct'||
        c.workspaceMode!=='direct'||r.scopeAudit!=='passed'||r.reconciliation?.required||writerHold(r)||
        q?.schema!==1||q.status!=='applied'||!q.originalBinding||q.originalBinding!==task.originalBinding||
        a.generation!==q.successorGeneration||a.generation!==q.generation+1||a.attemptId!==q.successorAttemptId||
        a.identity.handoffBasis!==q.basis||a.identity.memberId!==q.toMemberId||q.toMemberId!==r.memberId||a.identity.memberStamp!==r.memberStamp||
        q.fromWriter?.identity.ticketId!==ticketId||q.fromWriter?.generation!==q.generation||
        r.runs.length!==2||r.runs[0].attemptId!==q.fromWriter.attemptId||
        c.goal!==task.goal||c.acceptance!==task.acceptance||hash(JSON.stringify(c))!==r.contractHash)return null;
      const cwd=this.resolveWorkspace(task.projectRoot,{agent});
      const files=expectedFiles(cwd,task.plan.files),last=implementationAttempt(r);
      if(r.cwd!==cwd||c.cwd!==cwd||JSON.stringify(files)!==JSON.stringify(r.files)||
        JSON.stringify(files)!==JSON.stringify(c.files)||!unaliasedWriterTargets(cwd,files)||
        last.status!=='completed'||last.runnerStatus!=='completed'||last.outcomeKnown!==true||last.cancellationRequested||
        !this.#writerHandoffRoleContext(task,agent,r))return null;
      const first=readWriterEvidence(this.stateDir,q.fromWriter);
      if(first.result||first.receipt.reason!=='failed'||first.receipt.rootExitCode!==1||
        first.receipt.receiptSha256!==q.fromWriter.terminal?.sha256)return null;
      const {receipt,result,input}=readWriterEvidence(this.stateDir,a),outcome=result?.response?.outcome;
      if(receipt.reason!=='completed'||receipt.receiptSha256!==a.terminal.sha256||
        result?.response?.kind!=='run'||outcome?.status!=='completed'||!outcome.runId||!outcome.threadId||
        outcome.runId!==last.runId||outcome.threadId!==last.nativeSessionId||outcome.answer!==last.answer||
        !input.config.writerHandoffWorkspace?.rootIdentity||
        input.config.writerHandoffWorkspace.rootIdentity!==directoryIdentity(cwd,'.'))return null;
      const hashes=snapshot(cwd,files),artifact=cumulativeArtifact(r);
      if(!artifact.files.length||files.some(f=>!hashes[f]||hashes[f]!==last.after[f])||
        locked()||!readFileSync(path).equals(bytes))return null;
      const members=workerProfiles(this.directory?.config?.()).filter(m=>m.id===r.memberId);
      const member=members.length===1&&members[0].enabled&&members[0].stamp===r.memberStamp&&members[0].provider==='codex'?members[0]:null;
      const source=member&&nativeSource(task.runId,{workerId:r.memberId,connectionStamp:r.memberStamp,
        provider:'codex',adapter:'codex'},last.runId,last.nativeSessionId);
      const evidence={provider:'codex',adapter:'codex',workerId:r.memberId,workerName:member?.name??r.memberId,
        ...(source?{nativeSource:source}:{}),
        runId:last.runId,sessionId:last.nativeSessionId,text:last.answer,
        files:files.map(path=>({path,sha256:hashes[path]})),commands:[],checks:[],
        ...(c.roleContext??{}),writerHandoff:{generation:a.generation,attemptId:a.attemptId,
          terminalSha256:receipt.receiptSha256,originalBinding:q.originalBinding}};
      return {...evidence,digest:hash(JSON.stringify(evidence))};
    }catch{return null;} // An unprovable local receipt is never projected as completed.
  }
  #writerHandoffLocalConnection(member) {
    if(!isAbsolute(member.executable??'')||!isAbsolute(member.home??''))return null;
    try{
      const executable=realpathSync(member.executable),home=realpathSync(member.home);
      return statSync(executable).isFile()&&statSync(home).isDirectory()?{executable,home}:null;
    }catch(error){
      if(error.code!=='ENOENT'&&error.code!=='ENOTDIR')throw error;
      return null;
    }
  }
  #writerHandoffRoleContext(task,agent,record) {
    const {stamp}=captureRoleContext(this,record.cwd,agent),frozen=record.contractSnapshot.roleContext;
    return (task.plan.decisionVersion??null)===stamp.decisionVersion&&
      (task.plan.roleContextRev!==1||sameRoleInputs(task.plan,stamp))&&
      (frozen?sameRoleInputs(frozen,stamp):stamp.decisionVersion===null&&!stamp.sharedRules);
  }
  #inspectWriterHandoff(task,memberId,owner,confirmation=null) {
    const denied=reason=>({view:{eligible:false,reason}});
    const plan=task.plan;
    if(!this.enabled||this.#dispatchProfile!=='standard'||this.#wire||this.#handoff||this.#initialLoopback||!this.directory?.config||
      !plan?.files?.length||plan.requiresCommands||
      ['checks','channels','removeFiles','removeEmptyDirs','directoryRenames','directoryCreates'].some(k=>plan[k]?.length))
      return denied('writer-handoff-scope-unsupported');
    const ticketId='role-'+task.runId,path=this.ticketPath(ticketId);
    const locked=()=>this.busy.has(ticketId)||existsSync(path+'.reconcile.lock')||
      (owner?this.mutationOwners.get(ticketId)?.owner!==owner:existsSync(path+'.lock'));
    if(locked())return denied('original-writer-busy');
    if(owner)this.assertMutationOwner(ticketId);
    const stat=lstatSync(path,{throwIfNoEntry:false});
    if(!stat?.isFile()||stat.nlink!==1)return denied('original-writer-record-unavailable');
    const bytes=readFileSync(path),record=JSON.parse(bytes),contract=record?.contractSnapshot;
    const {writerHandoff,...original}=record;
    if(confirmation?JSON.stringify(confirmation)!==JSON.stringify(writerHandoff):Object.hasOwn(record,'writerHandoff'))
      return denied('writer-handoff-already-confirmed');
    let cwd,files;
    try{
      cwd=this.resolveWorkspace(task.projectRoot,{agent:{session:{header:{cwd:task.sessionCwd}}}});
      files=expectedFiles(cwd,plan.files);
    }catch{return denied('original-workspace-unavailable');}
    if(record?.ticketId!==ticketId||record.cwd!==cwd||record.workspaceMode!=='direct'||record.stage||
      !contract||contract.cwd!==cwd||contract.workspaceMode!=='direct'||contract.scaffoldTarget||
      contract.united||contract.objectiveContext||contract.checkProgram||contract.checkArgs?.length||
      contract.directoryRenames?.length||contract.directoryCreates?.length||
      contract.goal!==task.goal||contract.acceptance!==task.acceptance||hash(JSON.stringify(contract))!==record.contractHash||
      JSON.stringify(contract.files)!==JSON.stringify(files)||JSON.stringify(record.files)!==JSON.stringify(files))
      return denied('original-writer-contract-changed');
    if(record.writerPolicy!==1||writerHold(record)||record.reconciliation?.required)
      return denied('original-writer-evidence-pending');
    const attempt=record.runs.at(0);
    // Stopped does not mean that no provider was called. Only the attested
    // pre-invocation loader failure is understood by this first inspection.
    if(record.runs.length!==1||attempt?.requestedNativeSessionId||!this.writerFailedToLoad(record))
      return denied('original-writer-impact-unproven');
    const old=record.writerAuthority;
    const readMembers=()=>{
      const config=this.directory.config(),rows=configuredRoleWorkers(config,'execute');
      const at=rows.findIndex(row=>row.id===record.memberId),from=rows[at];
      const to=at<0?null:rows.slice(at+1).find(row=>workerEligibility(row,'execute',plan).allowed);
      if(!from?.stamp||from.stamp!==record.memberStamp||from.mode!=='local'||workerAdapter(from)!==record.provider||
        !to?.stamp||(memberId!==undefined&&to.id!==memberId)||to.mode!=='local'||workerAdapter(to)!==record.provider||
        workerProfiles(config).filter(row=>row.id===from.id||row.id===to.id).length!==2)return null;
      return {from:from.id,fromStamp:from.stamp,to,connection:hash(JSON.stringify(to))};
    };
    const members=readMembers();
    if(!members)return denied('named-backup-not-matched');
    let observed,rootIdentity;
    try{
      const {input}=readWriterEvidence(this.stateDir,old);
      const before=new Map(input.scopeEntries);
      const canHash=map=>[...map.values()].every(value=>value==='dir'||/^file:[a-f0-9]{64}$/u.test(value));
      rootIdentity=directoryIdentity(cwd,'.');
      const now=workspaceSnapshot(cwd,this.maxAuditFiles,this.maxAuditBytes,record.auditHashFileLimit);
      observed=scopeFingerprint(now);
      if(!rootIdentity||rootIdentity!==directoryIdentity(cwd,'.')||!unaliasedWriterTargets(cwd,files)||!canHash(before)||!canHash(now)||
        scopeFingerprint(before)!==observed||old.identity.scopeHash!==observed||attempt.workspaceScopeFingerprint!==observed)
        return denied('original-workspace-version-changed');
    }catch{return denied('original-workspace-version-unproven');}
    if(locked()||!readFileSync(path).equals(bytes)||JSON.stringify(readMembers())!==JSON.stringify(members))
      return denied('original-writer-observation-stale');
    if(owner)this.assertMutationOwner(ticketId);
    const view={eligible:true,reason:'ready-for-owner-confirmation',fromMemberId:members.from,toMemberId:members.to.id,
      generation:old.generation,basis:hash(JSON.stringify([hash(JSON.stringify(original)),members.from,members.fromStamp,
        members.connection,rootIdentity,observed,old.terminal.sha256,task.originalBinding??null]))};
    return {view,member:members.to,rootIdentity,observed};
  }
  // The confirmation and original writer share the same atomic ticket record.
  // There is intentionally no consumer of this receipt in ordinary dispatch.
  confirmWriterHandoff(task,memberId,basis,currentOriginal) {
    const held=reason=>({confirmed:false,reason});
    const ticketId='role-'+task.runId;
    if(typeof basis!=='string'||!/^[a-f0-9]{64}$/u.test(basis))return held('writer-handoff-basis-invalid');
    if(!lstatSync(this.ticketPath(ticketId),{throwIfNoEntry:false})?.isFile())
      return held('original-writer-record-unavailable');
    const release=this.acquireTicketLock(ticketId,'confirm-writer-handoff');
    if(!release)return held('original-writer-busy');
    try{
      const result=row=>({confirmed:true,reason:'owner-confirmation-recorded',fromMemberId:row.fromMemberId,
        toMemberId:row.toMemberId,generation:row.generation,basis:row.basis});
      const record=this.readTicket(ticketId),prior=record?.writerHandoff,originalBinding=task.originalBinding??null;
      if(prior){
        this.assertMutationOwner(ticketId);
        if(currentOriginal&&currentOriginal()!==true)return held('original-ticket-changed');
        return prior.schema===1&&prior.status==='confirmed'&&prior.basis===basis&&prior.originalBinding===originalBinding&&
          prior.toMemberId===memberId&&prior.fromMemberId===record.memberId&&prior.generation===record.writerAuthority?.generation&&
          !writerHold(record)?result(prior):held('writer-handoff-already-confirmed');
      }
      const {view:inspect}=this.#inspectWriterHandoff(task,memberId,release.owner);
      if(!inspect.eligible)return held(inspect.reason);
      if(inspect.basis!==basis)return held('writer-handoff-basis-changed');
      if(currentOriginal&&currentOriginal()!==true)return held('original-ticket-changed');
      const receipt={schema:1,status:'confirmed',fromMemberId:inspect.fromMemberId,toMemberId:inspect.toMemberId,
        generation:inspect.generation,basis,originalBinding};
      this.mutationOwners.get(ticketId).handoffConfirmation=receipt;
      this.saveTicket({...this.readTicket(ticketId),writerHandoff:receipt});
      return result(receipt);
    }finally{release();}
  }
  async applyWriterHandoff(task,memberId,basis,{agent,signal,currentOriginal}={}) {
    const ticketId='role-'+task.runId,held=reason=>({applied:false,ticketId,reason});
    signal?.throwIfAborted();
    if(!agent?.session||!signal||typeof currentOriginal!=='function'||!(/^[a-f0-9]{64}$/u.test(task.originalBinding??''))||
      typeof basis!=='string'||!(/^[a-f0-9]{64}$/u.test(basis)))return held('writer-handoff-basis-invalid');
    const stat=lstatSync(this.ticketPath(ticketId),{throwIfNoEntry:false});
    if(!stat?.isFile()||stat.nlink!==1)return held('original-writer-record-unavailable');
    // Use the existing implementation lock and native Job. A new generation
    // without the consumed receipt is not a valid publication.
    const release=this.acquireTicketLock(ticketId,'implement');
    if(!release)return held('original-writer-busy');
    try{
      this.assertMutationOwner(ticketId);
      const record=this.readTicket(ticketId),q=record?.writerHandoff;
      if(q?.status==='applied')return held('writer-handoff-already-applied');
      if(q?.schema!==1||q.status!=='confirmed'||q.originalBinding!==task.originalBinding||q.basis!==basis||
        q.toMemberId!==memberId||q.fromMemberId!==record.memberId||q.generation!==record.writerAuthority?.generation)
        return held('writer-handoff-confirmation-missing');
      const original=record.contractSnapshot;
      const inspect=()=>this.#inspectWriterHandoff(task,memberId,release.owner,q);
      const first=inspect();
      if(!first.view.eligible)return held(first.view.reason);
      if(first.view.basis!==basis)return held('writer-handoff-basis-changed');
      const member=first.member;
      const local=this.#writerHandoffLocalConnection(member);
      if(!local)return held('writer-handoff-explicit-local-connection-required');
      const {executable,home}=local;
      const auth={receipt:q,member,first,executable,home,current:()=>{
        signal.throwIfAborted();
        if(currentOriginal()!==true)return 'original-ticket-changed';
        const next=inspect();
        if(!next.view.eligible)return next.view.reason;
        if(next.view.basis!==basis)return 'writer-handoff-basis-changed';
        if(!this.#writerHandoffRoleContext(task,agent,record))return 'writer-handoff-execution-context-changed';
        return null;
      }};
      const status=auth.current();
      if(status)return held(status);
      this.mutationOwners.get(ticketId).handoffApplication=auth;
      const result=await this.withWorker(member,()=>this.dispatchLocked({
        ticketId,provider:record.provider,resume:true,attemptId:'handoff-'+basis,followup:'按原工单及验收接任。',
        projectRoot:record.cwd,expectedFiles:original.files,goal:original.goal,deliverable:original.deliverable,
        acceptance:original.acceptance,workspaceMode:'direct'
      },{agent,signal,roleContext:original.roleContext},null,auth));
      const resolved=this.readTicket(ticketId)?.writerHandoff;
      if(resolved?.status!=='applied')return held(result.reason??'writer-handoff-not-started');
      return {applied:true,ticketId,reason:'writer-handoff-applied',toMemberId:memberId,
        generation:resolved.successorGeneration,attemptId:resolved.successorAttemptId,
        status:result.status??'outcome-unknown'};
    }finally{release();}
  }
  // Re-evaluate a completed pre-scaffold attempt without changing its signed
  // contract, original audit or workspace. Called only on explicit resume.
  recheckScaffold(record,task,cwd,files) {
    const attempt=implementationAttempt(record), contract=record.contractSnapshot;
    const target=projectTarget(task.target,task.plan.files);
    if(!target || task.plan.removeFiles?.length || task.plan.removeEmptyDirs?.length || task.plan.directoryRenames?.length || task.plan.directoryCreates?.length || contract?.scaffoldTarget || record.workspaceMode!=='direct' ||
      !contract || record.ticketId!=='role-'+task.id || record.cwd!==cwd || contract.cwd!==cwd ||
      contract.goal!==task.goal || contract.acceptance!==task.acceptance || contract.workspaceMode!=='direct' ||
      hash(JSON.stringify(contract))!==record.contractHash || JSON.stringify(contract.files)!==JSON.stringify(files) ||
      record.writerPolicy!==1 || writerHold(record) || record.runs.length!==1 ||
      record.status!=='scope-violation' || record.reason!=='out-of-scope-changes' ||
      attempt?.status!=='completed' || attempt.runnerStatus!=='completed' || !attempt.outcomeKnown ||
      attempt.cancellationRequested || !record.outOfScope?.length || !attempt.after) return null;
    let evidence;
    try { evidence=readWriterEvidence(this.stateDir,record.writerAuthority); }
    catch { throw Error('原执行的本机回执无法核实，不能重复启动初始化；请核对当前文件并建核验单。'); }
    const observed=settledWriterObservation(evidence,attempt), before=new Map(evidence.input.scopeEntries);
    if(observed?.runnerStatus!=='completed' || observed.runId!==attempt.runId || observed.nativeSessionId!==attempt.nativeSessionId ||
      evidence.receipt.receiptSha256!==record.writerAuthority.terminal.sha256 ||
      scopeFingerprint(before)!==record.writerAuthority.identity.scopeHash || !absentAtDispatch(before,target))return null;
    const now=workspaceSnapshot(cwd,this.maxAuditFiles,this.maxAuditBytes,record.auditHashFileLimit);
    const mismatched=files.filter(name=>!(now.get(name)??'').startsWith('file:') && !(now.get(name)??'').startsWith('large:') && Boolean(attempt.after[name]));
    if(!mismatched.length) {
      const actual=snapshot(cwd,files);
      mismatched.push(...files.filter(name=>actual[name]!==attempt.after[name]));
    }
    if(mismatched.length)
      throw Error('交付文件与旧回执不符：'+mismatched.slice(0,5).join('、')+'。请核对后建立核验单。');
    if(scopeFingerprint(now)!==attempt.workspaceScopeFingerprint)
      throw Error('原执行结束后工作区快照已经变化，不能沿用旧回执。请核对「'+target+'」的现存文件并建立核验单。');
    const allowed=allowedPaths(cwd,files),changed=scopeChanges(before,now);
    const oldViolations=changed.filter(name=>!allowed.has(name));
    if(!oldViolations.length || JSON.stringify(oldViolations)!==JSON.stringify(record.outOfScope))return null;
    const audit=writerScopeChanges(changed,before,now,allowed,target);
    if(audit.outOfScope.length)return null;
    const commands=recoverWriterCheckReceipts({input:evidence.input,outcome:evidence.result.response.outcome,
      attempt,checks:task.plan.checks??[],acceptance:task.acceptance,cwd});
    return {createdDirs:audit.createdDirs,commands};
  }
  ticketStatus(ticketId) {
    const record = this.readTicket(ticketId);
    return record ? { ...summary(record, this.recoveryMode), recovery: progressView(record,
      { mode: this.recoveryMode, locallyRunning: this.busy.has(ticketId) }),
      mutationLocked: existsSync(this.ticketPath(ticketId) + '.lock') || existsSync(this.ticketPath(ticketId) + '.reconcile.lock') }
      : { ticketId, status: 'not-found', mutationLocked: existsSync(this.ticketPath(ticketId) + '.lock')
        || existsSync(this.ticketPath(ticketId) + '.reconcile.lock') };
  }
  saveTicket(record) {
    const member=this.#connection.getStore()?.routes?.[record.provider];
    if(member&&!record.memberId&&!existsSync(this.ticketPath(record.ticketId))){record.memberId=member.id;record.memberStamp=member.stamp;}
    mkdirSync(join(this.stateDir, 'tickets'), { recursive: true });
    const path = this.ticketPath(record.ticketId), tx = this.mutationOwners.get(record.ticketId);
    const current = existsSync(path) ? readFileSync(path) : null;
    const priorRecord = current && JSON.parse(current.toString('utf8'));
    const protectedRecord = hasWriterRecord(record) || Object.hasOwn(record,'writerHandoff') ||
      (priorRecord && (hasWriterRecord(priorRecord)||Object.hasOwn(priorRecord,'writerHandoff')));
    if (Object.hasOwn(record,'initialProbe') || (priorRecord && Object.hasOwn(priorRecord,'initialProbe'))) {
      this.assertMutationOwner(record.ticketId);
      const prior = priorRecord;
      if (tx.owner.operation !== 'initial-loopback' || protectedRecord || !record.initialProbe ||
          (!prior ? record.initialProbe.phase !== 'intent' : prior.initialProbe?.phase !== 'intent' ||
           !['observed','unknown','stale'].includes(record.initialProbe.phase) ||
           JSON.stringify(prior.initialProbe.binding) !== JSON.stringify(record.initialProbe.binding)))
        throw Error('initial-ticket-publication-fenced');
      atomicJson(path, record);
      tx.expectedHash = hash(Buffer.from(JSON.stringify(record,null,2)+'\n'));
      return;
    }
    if (!protectedRecord) { atomicJson(path, record); return; }
    // The wx mutation claim serializes cooperating processes; comparison and
    // atomic publication occur under that same owner. Not an OS CAS against an
    // arbitrary same-user editor writing outside this protocol.
    try {
      if (!tx || record.writerPolicy !== 1) throw new Error('writer-owner-or-policy-required');
      const owner = JSON.parse(readFileSync(tx.ownerPath, 'utf8'));
      if (owner.token !== tx.owner.token || owner.pid !== process.pid)
        throw new Error('writer-owner-fenced');
      if ((current ? hash(current) : null) !== tx.expectedHash) throw new Error('writer-ticket-version-conflict');
      const previous = priorRecord;
      if (previous&&Object.hasOwn(previous,'writerHandoff')) {
        const before=previous.writerHandoff,after=record.writerHandoff,auth=tx.handoffApplication;
        const original=previous.writerAuthority,next=record.writerAuthority;
        const consuming=tx.owner.operation==='implement'&&auth&&before?.status==='confirmed'&&
          JSON.stringify(before)===JSON.stringify(auth.receipt)&&after===auth.applied&&after?.status==='applied'&&
          next?.generation===original?.generation+1&&next?.status==='running'&&next.attemptId===after.successorAttemptId&&
          next.generation===after.successorGeneration&&next.identity?.handoffBasis===before.basis&&
          next.identity?.lockToken===tx.owner.token&&next.identity?.memberId===auth.member.id&&next.identity?.memberStamp===auth.member.stamp&&
          JSON.stringify(after.fromWriter)===JSON.stringify(original)&&
          previous.contractHash===record.contractHash&&record.memberId===auth.member.id&&record.memberStamp===auth.member.stamp&&
          record.runs.length===previous.runs.length+1&&JSON.stringify(record.runs.slice(0,-1))===JSON.stringify(previous.runs);
        if (!consuming&&(JSON.stringify(before)!==JSON.stringify(after)||next?.generation!==original?.generation||
            record.memberId!==previous.memberId||record.memberStamp!==previous.memberStamp))
          throw new Error('writer-handoff-confirmation-fenced');
      } else if (Object.hasOwn(record,'writerHandoff')) {
        const {writerHandoff,...original}=record;
        if (tx.owner.operation!=='confirm-writer-handoff'||writerHandoff!==tx.handoffConfirmation||
            JSON.stringify(original)!==JSON.stringify(previous))
          throw new Error('writer-handoff-confirmation-fenced');
      }
      const a = record.writerAuthority, prior = previous?.writerAuthority;
      const held = writerHold(record);
      if (held && held !== 'writer-process-tree-unconfirmed') throw new Error(held);
      if (prior) {
        const sameGeneration = a.generation === prior.generation && JSON.stringify(a.identity) === JSON.stringify(prior.identity);
        const successor = a.generation === prior.generation + 1 && a.token !== prior.token && a.status === 'running'
          && a.attemptId !== prior.attemptId && !writerHold(previous);
        if ((!sameGeneration && !successor) || (sameGeneration && prior.status === 'stopped' && a.status !== 'stopped'))
          throw new Error('writer-generation-fenced');
        if (sameGeneration && prior.status==='stopped' && a.terminal?.sha256!==prior.terminal?.sha256)
          throw new Error('writer-terminal-receipt-conflict');
        if (record.runs.length < previous.runs.length || previous.runs.some((run, i) => record.runs[i]?.attemptId !== run.attemptId))
          throw new Error('writer-attempt-history-truncation-refused');
      } else if (previous || a.generation !== 1 || a.status !== 'running') throw new Error('writer-initial-generation-required');
      const bytes = Buffer.from(JSON.stringify(record, null, 2) + '\n');
      atomicJson(path, record);
      tx.expectedHash = hash(bytes);
    } catch (error) { if (tx) tx.retain = true; throw error; }
  }
  assertMutationOwner(ticketId) {
    const tx = this.mutationOwners.get(ticketId), path = this.ticketPath(ticketId);
    try {
      if (!tx || JSON.parse(readFileSync(tx.ownerPath, 'utf8')).token !== tx.owner.token)
        throw new Error('writer-owner-fenced');
      if ((existsSync(path) ? hash(readFileSync(path)) : null) !== tx.expectedHash)
        throw new Error('writer-ticket-version-conflict');
    } catch (error) { if (tx) tx.retain = true; throw error; }
  }
  resolveWorkspace(requested, exec) {
    const sessionCwd = exec?.agent?.session?.header?.cwd;
    const raw = requested ?? exec?.projectRoot ?? sessionCwd;
    if (!raw || !isAbsolute(raw)) throw new TypeError('an absolute workspace is required');
    const cwd = realpathSync(raw);
    if (!statSync(cwd).isDirectory()) throw new TypeError('workspace is not a directory');
    const stateDir = canonicalPath(this.stateDir);
    if (inside(cwd, stateDir) || inside(stateDir, cwd))
      throw new TypeError('state directory overlaps workspace');
    const roots = this.allowedRoots.length ? this.allowedRoots : sessionCwd ? [realpathSync(sessionCwd)] : [];
    if (!roots.some(root => inside(root, cwd))) throw new TypeError('workspace is outside the configured/session root');
    return cwd;
  }

  // Exclusive mutation for the whole attempt, including independent verify.
  // A crash leaves a lock for reconciliation; PID disappearance is not proof
  // that a worker or external operation did not happen. Never steal by age.
  acquireTicketLock(ticketId, operation = 'mutation') {
    const path = this.ticketPath(ticketId) + '.lock';
    const guard = this.ticketPath(ticketId) + '.reconcile.lock';
    if (existsSync(guard)) return null;
    mkdirSync(dirname(path), { recursive: true });
    const token = randomUUID();
    let fd;
    try { fd = openSync(path, 'wx'); }
    catch (error) { if (error.code === 'EEXIST') return null; throw error; }
    const owner = { token, pid: process.pid, operation, at: new Date().toISOString() };
    try { writeFileSync(fd, JSON.stringify(owner)); }
    finally { closeSync(fd); }
    const tx = { owner, ownerPath: path, expectedHash: fileHash(this.ticketPath(ticketId)), retain: false };
    this.mutationOwners.set(ticketId, tx);
    const release = () => {
      if (this.mutationOwners.get(ticketId) !== tx) return;
      this.mutationOwners.delete(ticketId);
      if (tx.retain) return;
      // Do not remove a lock replaced by a different owner.
      if (existsSync(path)) {
        let current;try { current = JSON.parse(readFileSync(path, 'utf8')); } catch { return; }
        if (current.token === token) rmSync(path);
      }
    };
    release.owner = owner;
    // A reconciler may have claimed its guard between our first check and wx.
    // Release only our own lock, before any operation or ticket read can run.
    if (existsSync(guard)) { release(); return null; }
    return release;
  }
  locked(ticketId) {
    return { ticketId, accepted: false, reason: 'ticket-mutation-locked; reconcile-owner-before-retry' };
  }
  reconciliationHold(ticketId) {
    const record = this.readTicket(ticketId);
    if(record && Object.hasOwn(record,'initialProbe')) return {ticketId,accepted:false,reason:'initial-ticket-consumed; no-replay'};
    if(record && implementationAttempt(record)?.fresh?.providerOutcomeKnown===false)
      return {...summary(record,this.recoveryMode),accepted:false,reason:'fresh-provider-outcome-unknown; no-replay'};
    if (record && diagnosisHold(record))
      return { ...summary(record, this.recoveryMode), accepted: false, reason: diagnosisHold(record) };
    if (record && hasWriterRecord(record)) {
      const held = writerHold(record);
      if (held) return { ...summary(record, this.recoveryMode), accepted: false, reason: held };
      try {
        const evidence = readWriterEvidence(this.stateDir, record.writerAuthority);
        if (evidence.receipt.receiptSha256 !== record.writerAuthority.terminal.sha256)
          throw new Error('writer-terminal-receipt-changed');
      } catch (error) { return { ...summary(record, this.recoveryMode), accepted: false, reason: error.message }; }
    }
    if (record && (record.reconciliation?.required
      || ['running', 'outcome-unknown'].includes(record.verification?.status)))
      return { ...summary(record, this.recoveryMode), accepted: false, reason: 'reconciliation-required' };
    return null;
  }
  // Not registered as a DSH tool. The operator provides only pre-approved local fixtures.
  async inspectInitialTicket(ticketId) {
    if (this.#dispatchProfile === 'blind-trial') return {accepted:false,...this.#blindHold(ticketId)};
    if (!this.enabled || !this.#initialLoopback || !this.united)
      return {accepted:false,ticketId,reason:'initial-ticket-not-configured'};
    this.ticketPath(ticketId);
    const {inspectOriginalTicket} = await import('./initial-ticket.mjs');
    return inspectOriginalTicket(this,this.#initialLoopback,ticketId);
  }
  async recoverInitialCandidate(ticketId) {
    if (arguments.length!==1) throw new TypeError('initial-recovery-ticket-id-only');
    if (this.#dispatchProfile==='blind-trial') return {recovered:false,...this.#blindHold(ticketId)};
    if (!this.enabled || !this.#initialLoopback || !this.united) return {ticketId,recovered:false,reason:'initial-ticket-not-configured'};
    this.ticketPath(ticketId);
    const {recoverOriginalCandidate}=await import('./initial-ticket.mjs');
    try {return recoverOriginalCandidate(this,this.#initialLoopback,ticketId);}
    catch(error) {return {ticketId,recovered:false,reason:/^initial-[a-z0-9-]+$/.test(error.message)?error.message:'initial-candidate-read-failed'};}
  }
  // Dedicated offline host only. Reading after grading must not reconstruct a missing tree.
  async initialTextStage(ticketId,mode='prepare') {
    if(!['prepare','read'].includes(mode) || arguments.length>2) throw Error('initial-stage-arguments-invalid');
    if(this.#dispatchProfile==='blind-trial')return {ready:false,...this.#blindHold(ticketId)};
    if(!this.enabled || !this.#initialLoopback || !this.united)return {ready:false,ticketId,reason:'initial-ticket-not-configured'};
    this.ticketPath(ticketId);
    const {originalTextStage}=await import('./initial-text-stage.mjs');
    try{return originalTextStage(this,this.#initialLoopback,ticketId,mode==='read');}
    catch(e){return {ready:false,ticketId,reason:/^initial-[a-z0-9-]+$/.test(e.message)?e.message:'initial-stage-unavailable'};}
  }
  /** Explicit one-candidate repair, without a CLI or previous conversation. */
  async executeFreshContext(args, exec = {}) {
    exec.signal?.throwIfAborted();
    if (this.#dispatchProfile === 'blind-trial') return { accepted: false, ...this.#blindHold(args?.ticketId) };
    if(!args||Object.keys(args).length!==3||['ticketId','attemptId','inputSha256'].some(k=>!Object.hasOwn(args,k))
      ||typeof args.inputSha256!=='string'||!/^[a-f0-9]{64}$/.test(args.inputSha256))throw new Error('fresh-execute-arguments-invalid');
    this.ticketPath(args.ticketId);this.ticketPath(args.attemptId);
    if(!this.enabled||this.recoveryMode==='off'||!this.freshSettingsFile)
      return {ticketId:args.ticketId,accepted:false,reason:'fresh-execution-not-configured'};
    const {buildFreshContext}=await import('./fresh-context.mjs');
    const {readFreshSettings}=await import('./fresh-executor.mjs');
    const {planFreshRequest,freshLimits}=await import('./fresh-transport.mjs');
    const release=this.acquireTicketLock(args.ticketId,'implement');
    if(!release)return this.locked(args.ticketId);
    try{
      const record=this.readTicket(args.ticketId),prepared=record?.freshContext;
      if(!prepared||prepared.status!=='prepared'||prepared.attemptId!==args.attemptId||prepared.packet.sha256!==args.inputSha256)
        return {ticketId:args.ticketId,accepted:false,reason:'fresh-prepared-selection-required'};
      const held=this.reconciliationHold(args.ticketId);if(held)return held;
      const rebuilt=buildFreshContext({stateDir:this.stateDir,ticketId:args.ticketId,attemptId:args.attemptId,
        diagnosisAttemptId:prepared.diagnosisAttemptId,expectedProposalSha256:prepared.proposalSha256,maxRunsPerTicket:this.maxRunsPerTicket});
      if(JSON.stringify(rebuilt)!==JSON.stringify(prepared))throw new Error('fresh-prepared-packet-changed');
      const source=readFreshSettings(this.freshSettingsFile),limits=freshLimits(this.freshOptions);
      const plan=planFreshRequest(prepared.packet,source.settings,limits);
      exec.signal?.throwIfAborted();this.assertMutationOwner(args.ticketId);
      const c=record.contractSnapshot;
      return await this.dispatchLocked({ticketId:args.ticketId,attemptId:args.attemptId,provider:'codex',resume:true,
        cwd:c.cwd,expectedFiles:c.files,goal:c.goal,deliverable:c.deliverable,acceptance:c.acceptance,
        checkProgram:c.checkProgram,checkArgs:c.checkArgs,workspaceMode:c.workspaceMode,
        ...(record.united?{unitedRunId:record.united.runId,unitedMessageId:record.united.messageId}:{}),followup:'Frozen fresh candidate'},exec,
        {[FRESH_DISPATCH]:true,prepared,settingsFile:resolve(this.freshSettingsFile),settingsSha256:source.sha256,
          limits,plan:{requestSha256:plan.requestSha256,requestBytes:plan.requestBytes,binding:plan.binding,model:plan.body.model}});
    }finally{release();}
  }

  /** Freeze one selection on the same ticket. Does not launch/resume or spend a run. */
  async prepareFreshContext(args, exec = {}) {
    exec.signal?.throwIfAborted();
    if (!args || Object.keys(args).length !== 4
      || ['ticketId', 'attemptId', 'diagnosisAttemptId', 'expectedProposalSha256'].some(key => !Object.hasOwn(args, key)))
      throw new Error('fresh-context-arguments-invalid');
    const { ticketId } = args;
    this.ticketPath(ticketId); this.ticketPath(args.attemptId); this.ticketPath(args.diagnosisAttemptId);
    if (!this.enabled || this.recoveryMode === 'off') return { ticketId, accepted: false, reason: 'fresh-context-disabled' };
    // Load before claiming/reading, so no awaited gap occurs in the preparation transaction.
    const { buildFreshContext, readFreshContextTicket, FRESH_CONTEXT_MAX_TICKET_BYTES } = await import('./fresh-context.mjs');
    // Preflight before the existing owner/CAS code reads the raw ticket version.
    if (!existsSync(this.ticketPath(ticketId))) return { ticketId, accepted: false, reason: 'ticket-not-found' };
    readFreshContextTicket(this.stateDir, ticketId);
    const release = this.acquireTicketLock(ticketId, 'prepare-fresh-context');
    if (!release) return this.locked(ticketId);
    try {
      const { record } = readFreshContextTicket(this.stateDir, ticketId);
      const held = this.reconciliationHold(ticketId); if (held) return held;
      this.resolveWorkspace(record.cwd, exec);
      const audit = () => {
        this.assertMutationOwner(ticketId);
        if (record.stage) this.assertStageSource(record);
        if (record.united) {
          if (!this.united) throw new Error('fresh-context-united-not-configured');
          const link = this.united.link({ ...record.united, ticketId,
            goal: record.contractSnapshot.goal, acceptance: record.contractSnapshot.acceptance });
          if (JSON.stringify(link) !== JSON.stringify(record.united)) throw new Error('fresh-context-united-link-changed');
        }
        const scope = workspaceSnapshot(record.stage?.path ?? record.cwd,
          this.maxAuditFiles, this.maxAuditBytes, this.auditHashFileLimit);
        const fingerprint = scopeFingerprint(scope), last = implementationAttempt(record);
        if (!fingerprint || fingerprint !== record.verification?.beforeScopeFingerprint
          || fingerprint !== (last?.workspaceScopeFingerprint ?? last?.stageScopeFingerprint)
          || fingerprint !== diagnosisAttempt(record)?.beforeScopeFingerprint)
          throw new Error('fresh-context-workspace-changed');
      };
      audit();
      const prepared = buildFreshContext({ ...args, stateDir: this.stateDir, maxRunsPerTicket: this.maxRunsPerTicket });
      if (record.freshContext && JSON.stringify(record.freshContext) !== JSON.stringify(prepared))
        throw new Error('fresh-context-already-prepared-or-changed');
      exec.signal?.throwIfAborted(); audit();
      const replayed = Boolean(record.freshContext);
      if (!replayed) {
        record.freshContext = prepared;
        if (Buffer.byteLength(JSON.stringify(record, null, 2) + '\n') > FRESH_CONTEXT_MAX_TICKET_BYTES)
          throw new Error('fresh-context-ticket-byte-budget-exceeded');
        this.saveTicket(record);
      }
      return { ticketId, accepted: true, status: 'prepared-only', attemptId: prepared.attemptId,
        diagnosisAttemptId: prepared.diagnosisAttemptId, inputSha256: prepared.packet.sha256,
        inputBytes: prepared.packet.bytes, replayed, executionEnabled: false, modelCalls: 0, automaticAction: 'none' };
    } finally { release(); }
  }

  /** One explicit diagnostic call, counted in the original runs; never dispatch an experiment. */
  async diagnose({ ticketId, attemptId }, exec = {}) {
    exec.signal?.throwIfAborted();
    if (this.#dispatchProfile === 'blind-trial') return { accepted: false, ...this.#blindHold(ticketId) };
    this.ticketPath(ticketId); this.ticketPath(attemptId);
    if (!this.enabled || !this.diagnosisSettings || this.recoveryMode === 'off')
      return { ticketId, accepted: false, reason: 'diagnosis-not-configured' };
    const release = this.acquireTicketLock(ticketId, 'diagnose');
    if (!release) return this.locked(ticketId);
    let retainLock = false;
    try { return await this.diagnoseLocked(ticketId, attemptId, exec, () => { retainLock = true; }); }
    finally { if (!retainLock) release(); }
  }
  async diagnoseLocked(ticketId, attemptId, exec, retainLock) {
    // Resolve modules before reading the ticket. There must be no awaited gap
    // between the authoritative snapshot and durable diagnostic intent.
    const { buildDiagnosisInput } = await import('./diagnosis-input.mjs');
    const { planDiagnosisRequest, requestDiagnosis } = await import('./diagnosis-transport.mjs');
    const path = this.ticketPath(ticketId);
    if (!existsSync(path)) return { ticketId, accepted: false, reason: 'ticket-not-found' };
    const originalBytes = readFileSync(path), originalHash = hash(originalBytes);
    const record = JSON.parse(originalBytes.toString('utf8'));
    const ticketMatches = expected => { try { return hash(readFileSync(path)) === expected; } catch { return false; } };
    const prior = record.runs.find(run => run.attemptId === attemptId);
    if (prior) return { ...summary(record, this.recoveryMode), accepted: false,
      reason: 'attempt-already-recorded', replayed: false };
    const held = this.reconciliationHold(ticketId);
    if (held) return held;
    if (diagnosisAttempt(record)) return { ...summary(record, this.recoveryMode), accepted: false, reason: 'diagnosis-already-recorded' };
    if (record.provider !== 'codex') return { ticketId, accepted: false, reason: 'diagnosis-provider-not-supported' };
    const limit = Math.min(record.effectiveMaxRuns ?? 2, this.maxRunsPerTicket);
    // Reserve the final implementation slot before diagnosis. Old two-run
    // tickets cannot inherit a new instance's three-run experiment policy.
    if (!Number.isSafeInteger(limit) || limit < 3 || record.runs.length + 1 >= limit)
      return { ticketId, accepted: false, reason: 'diagnosis-repair-slot-unavailable' };
    const used = spentTokens(record);
    if (used === null) return { ticketId, accepted: false, reason: 'token-usage-unknown' };
    if (record.tokenBudget != null && used >= record.tokenBudget)
      return { ticketId, accepted: false, reason: 'token-budget-reached' };
    this.resolveWorkspace(record.cwd, exec);
    if (record.stage) this.assertStageSource(record);
    if (record.united) {
      if (!this.united) return { ticketId, accepted: false, reason: 'united-not-configured' };
      const link = this.united.link({ ...record.united, ticketId,
        goal: record.contractSnapshot?.goal, acceptance: record.contractSnapshot?.acceptance });
      if (JSON.stringify(link) !== JSON.stringify(record.united)) throw new Error('diagnosis-united-link-changed');
    }
    const input = buildDiagnosisInput({ stateDir: this.stateDir, ticketId });
    if (input.manifest[0]?.sha256 !== originalHash) throw new Error('diagnosis-ticket-changed-during-assembly');
    const settings = structuredClone(this.diagnosisSettings), options = { ...this.diagnosisOptions };
    if (Object.keys(options).some(key => !['timeoutMs', 'maxResponseBytes', 'maxInputBytes', 'maxRequestBytes', 'maxOutputTokens'].includes(key)))
      throw new Error('diagnosis-options-invalid');
    for (const [key, maximum] of [['timeoutMs', 300000], ['maxResponseBytes', 4 * 1024 * 1024]]) {
      if (Object.hasOwn(options, key) && (!Number.isSafeInteger(options[key]) || options[key] < 1 || options[key] > maximum))
        throw new Error('diagnosis-options-invalid');
    }
    const plan = planDiagnosisRequest(input, settings, options);
    const last = implementationAttempt(record), workCwd = record.stage?.path ?? record.cwd;
    const beforeScope = workspaceSnapshot(workCwd, this.maxAuditFiles, this.maxAuditBytes, this.auditHashFileLimit);
    const beforeFingerprint = scopeFingerprint(beforeScope);
    if (beforeFingerprint !== record.verification.beforeScopeFingerprint)
      throw new Error('diagnosis-workspace-changed-after-check');
    exec.signal?.throwIfAborted();
    // Material binding.attemptId remains the *implementation* being diagnosed.
    // This new call has its own attempt ID and consumes the same original quota.
    const attempt = { kind: 'diagnose', attemptId, sourceImplementationAttemptId: last.attemptId,
      sourceCheckId: record.verification.checkId, inputSha256: input.sha256, inputBytes: input.bytes,
      inputManifest: input.manifest, requestSha256: plan.requestSha256, requestBytes: plan.requestBytes,
      requestedModel: plan.body.model, endpointSha256: hash(plan.url),
      status: 'running', outcomeKnown: false, requestCount: null, usage: null, costUsd: null,
      cancellationRequested: false, scopeUnchanged: null, proposal: null,
      beforeScopeFingerprint: beforeFingerprint, startedAt: new Date().toISOString(), endedAt: null };
    record.lastImplementationAttemptId = last.attemptId;
    record.activeArtifactAttemptId = artifactAttempt(record)?.attemptId ?? null;
    record.runs.push(attempt); record.updatedAt = attempt.startedAt;
    if (!ticketMatches(originalHash)) throw new Error('diagnosis-ticket-changed-before-intent');
    this.saveTicket(record); // Durable intent BEFORE any network call. Lost owner stays held.
    const intentHash = hash(JSON.stringify(record, null, 2) + '\n');
    if (!ticketMatches(intentHash)) { retainLock(); throw new Error('diagnosis-ticket-changed-after-intent; lock-retained'); }
    const controller = new AbortController(), abort = () => controller.abort(exec.signal.reason);
    exec.signal?.addEventListener('abort', abort, { once: true }); this.busy.set(ticketId, controller);
    if (exec.signal?.aborted) abort();
    let ticketConflict = false;
    try {
      const result = await requestDiagnosis(input, settings, { ...options, signal: controller.signal });
      Object.assign(attempt, { status: result.accepted ? 'proposal' : result.lifecycle === 'not-started' ? 'not-started'
        : result.providerOutcomeKnown ? 'rejected' : 'outcome-unknown',
        outcomeKnown: result.providerOutcomeKnown === true || result.lifecycle === 'not-started',
        requestCount: result.requestCount, usage: result.usage, costUsd: result.costUsd,
        responseId: result.responseId, reportedModel: result.reportedModel, responseSha256: result.responseSha256 ?? null,
        reason: result.reason, proposal: result.diagnosis, endedAt: result.endedAt });
    } catch {
      // Never persist exception prose: it may contain credentials. The durable
      // intent is conservatively unknown even if setup failed before network IO.
      Object.assign(attempt, { status: 'outcome-unknown', reason: 'diagnosis-call-outcome-unknown', endedAt: new Date().toISOString() });
    } finally {
      attempt.cancellationRequested = controller.signal.aborted;
      if (attempt.cancellationRequested) { attempt.status = 'aborted'; attempt.proposal = null; }
      try {
        const afterScope = workspaceSnapshot(workCwd, this.maxAuditFiles, this.maxAuditBytes, this.auditHashFileLimit);
        if (record.stage) this.assertStageSource(record);
        if (record.united) {
          const link = this.united.link({ ...record.united, ticketId,
            goal: record.contractSnapshot.goal, acceptance: record.contractSnapshot.acceptance });
          if (JSON.stringify(link) !== JSON.stringify(record.united)) throw new Error('diagnosis-united-link-changed');
        }
        attempt.scopeUnchanged = scopeFingerprint(afterScope) === beforeFingerprint;
      } catch { attempt.scopeUnchanged = false; }
      if (!attempt.scopeUnchanged) {
        attempt.proposal = null; record.activeArtifactAttemptId = null;
        attempt.reason = 'diagnosis-scope-reconciliation-required';
      }
      record.updatedAt = new Date().toISOString();
      try {
        // Cooperative mutators share this lock; external edits still must never
        // be silently overwritten after a network wait. Keep the original lock
        // on conflict, even if the other writer removed the diagnostic row.
        if (!ticketMatches(intentHash)) {
          ticketConflict = true; attempt.proposal = null; retainLock();
        } else this.saveTicket(record);
      }
      finally { exec.signal?.removeEventListener('abort', abort); this.busy.delete(ticketId); }
    }
    if (ticketConflict) return { ticketId, accepted: false, reason: 'diagnosis-ticket-changed; lock-retained',
      usage: attempt.usage, costUsd: attempt.costUsd, outcomeKnown: attempt.outcomeKnown,
      mutationLocked: true, automaticAction: 'none', replayed: false };
    return { ...summary(record, this.recoveryMode), accepted: attempt.status === 'proposal'
      && attempt.scopeUnchanged && !attempt.cancellationRequested, automaticAction: 'none', replayed: false };
  }
  // The write capability is private. Generic saveTicket still cannot rewrite an observed probe.
  async #rankStep(op,id,signal) {
    const flag={verify:'verified',promote:'promoted',submit:'submitted'}[op];
    const release=this.acquireTicketLock(id,'rank-'+op);
    if(!release)return {...this.locked(id),[flag]:false};
    try {
      const {rankStep}=await import('./rank-delivery.mjs');
      const save=next=>{
        this.assertMutationOwner(id);
        const record=this.readTicket(id);record.rankDelivery=next;
        atomicJson(this.ticketPath(id),record);
        this.mutationOwners.get(id).expectedHash=hash(Buffer.from(JSON.stringify(record,null,2)+'\n'));
      };
      return await rankStep(this,this.#initialLoopback,id,op,save,signal);
    } catch(e){return {ticketId:id,[flag]:false,reason:e.message};} finally {release();}
  }
  async dispatch(args, exec = {}) { return this.withConnections(()=>this.dispatchBound(args,exec)); }
  async dispatchBound(args,exec) {
    exec.signal?.throwIfAborted();
    if (this.#dispatchProfile === 'blind-trial') return { accepted: false, ...this.#blindHold(args?.ticketId) };
    if(this.#rankDelivery){
      const {dispatchRank}=await import('./rank-delivery.mjs');
      try{return await dispatchRank(this,this.#initialLoopback,args);}catch(e){return {accepted:false,ticketId:args?.ticketId,reason:e.message};}
    }
    if (this.#initialLoopback) return {accepted:false,ticketId:args?.ticketId,reason:'initial-loopback-host-only'};
    if (Object.hasOwn(args, 'dispatchProfile')) return { accepted: false, reason: 'dispatch-profile-is-host-only' };
    if (!this.enabled || !['codex', 'claude'].includes(args.provider ?? 'codex')) return this.dispatchLocked(args, exec);
    if (this.busy.has(args.ticketId)) return { accepted: false, ticketId: args.ticketId, reason: 'ticket-already-running' };
    const release = this.acquireTicketLock(args.ticketId, 'implement');
    if (!release) return this.locked(args.ticketId);
    try { return this.reconciliationHold(args.ticketId) ?? await this.dispatchLocked(args, exec); }
    finally { release(); }
  }
  async dispatchLocked(args, exec = {}, fresh = null, handoffApply = null) {
    exec.signal?.throwIfAborted();
    if (this.#dispatchProfile === 'blind-trial') return { accepted: false, ...this.#blindHold(args?.ticketId) };
    if (this.#initialLoopback) return {accepted:false,ticketId:args?.ticketId,reason:'initial-loopback-host-only'};
    if(fresh&&fresh[FRESH_DISPATCH]!==true)throw new Error('fresh-internal-authority-required');
    const provider = args.provider ?? 'codex';
    if (!['codex', 'claude'].includes(provider))
      return { accepted: false, provider, reason: provider + '-adapter-not-integrated' };
    if (!this.enabled) return { accepted: false, provider, reason: 'coding-dispatch-disabled' };
    const ticketId = requiredText(args.ticketId, 'ticketId', 80);
    const old = this.readTicket(ticketId);
    if(handoffApply&&(fresh||this.mutationOwners.get(ticketId)?.handoffApplication!==handoffApply||
      old?.writerHandoff?.status!=='confirmed'||this.routeFor(provider)?.id!==handoffApply.member.id||
      this.routeFor(provider)?.stamp!==handoffApply.member.stamp||this.peer.config.channelRef))
      return {ticketId,accepted:false,reason:'writer-handoff-internal-authority-required'};
    if(old?.writerHandoff&&!handoffApply)return {ticketId,accepted:false,reason:old.writerHandoff.status==='applied'?
      'writer-handoff-already-applied':'writer-handoff-awaiting-explicit-apply'};
    if (this.#handoff || args.deliverable===handoff.kind || args.acceptance===handoff.acceptance) {
      try { if(fresh || !this.#handoff)throw Error('handoff-host-required');handoff.admit(this,this.#handoff,args); }
      catch(e){return {accepted:false,ticketId:args.ticketId,reason:e.message};}
    }
    const check=fresh || this.#wire?{available:true,ready:true,executable:process.execPath}:this.providerCheck(provider,true);
    if(!check.ready)return {accepted:false,provider,reason:provider+'-'+check.reason};
    const located={available:true,path:check.executable};
    if(handoffApply&&(realpathSync(located.path)!==handoffApply.executable||
      realpathSync(this.peer.config.codexHome)!==handoffApply.home))
      return {ticketId,accepted:false,reason:'writer-handoff-connection-changed'};
    if (this.busy.has(ticketId)) return { accepted: false, ticketId, reason: 'ticket-already-running' };
    const requestedRoot = args.projectRoot ?? args.cwd;
    const cwd = this.resolveWorkspace(requestedRoot, exec);
    const directoryRenames = normalizeDirectoryRenames(args.directoryRenames ?? []);
    const directoryCreates = normalizeDirectoryCreates(args.directoryCreates ?? []);
    const files = expectedFiles(cwd, args.expectedFiles ?? [], directoryRenames.length || directoryCreates.length);
    const goal = requiredText(args.goal, 'goal');
    const deliverable = requiredText(args.deliverable, 'deliverable');
    const acceptance = requiredText(args.acceptance, 'acceptance');
    const sharedRules = this.sharedRulesFor(exec.agent, args.sharedRules);
    const sharedRulesBinding = sharedRules ? rulesBinding(sharedRules) : null;
    let united = null;
    if (args.unitedRunId !== undefined || args.unitedMessageId !== undefined) {
      if (!args.unitedRunId || !args.unitedMessageId)
        return { accepted: false, ticketId, reason: 'united-link-incomplete' };
      if (!this.united) return { accepted: false, ticketId, reason: 'united-not-configured' };
      try {
        united = this.united.link({ runId: args.unitedRunId, messageId: args.unitedMessageId,
          ticketId, goal, acceptance });
      } catch (error) {
        return { accepted: false, ticketId, reason: 'united-link-invalid', detail: error.message };
      }
    }
    const checkProgram = this.#handoff ? this.#handoff.python : args.checkProgram === undefined ? null : requiredText(args.checkProgram, 'checkProgram', 500);
    if (checkProgram?.includes('\0')) throw new TypeError('checkProgram must not contain NUL');
    const checkArgs = this.#handoff ? handoff.argv(this.#handoff) : args.checkArgs ?? [];
    if (!Array.isArray(checkArgs) || checkArgs.length > 32 || checkArgs.some(value => typeof value !== 'string' || value.length > 500 || value.includes('\0')))
      throw new TypeError('checkArgs must be at most 32 short strings without NUL');
    const workspaceMode = args.workspaceMode ?? 'direct';
    if (!['direct', 'git-worktree'].includes(workspaceMode))
      throw new TypeError('workspaceMode must be direct or git-worktree');
    if (united && workspaceMode !== 'git-worktree')
      return { accepted: false, ticketId, reason: 'united-link-requires-staged-workspace' };
    if (united && !checkProgram)
      return { accepted: false, ticketId, reason: 'united-link-requires-independent-check' };
    if (workspaceMode !== 'direct' && (directoryRenames.length || directoryCreates.length))
      return { accepted: false, ticketId, reason: 'directory-operations-require-direct-workspace' };
    if(fresh && (!old || JSON.stringify(old.freshContext)!==JSON.stringify(fresh.prepared)))
      return {accepted:false,ticketId,reason:'fresh-prepared-selection-changed'};
    const nativeWriter = this.#wire ? false : fresh ? true : provider === 'codex' ? this.runner === runPeerRequest : this.claudeRunner === runClaudeRequest;
    if (old && nativeWriter && old.writerPolicy !== 1)
      return { accepted: false, ticketId, reason: 'legacy-writer-terminal-evidence-required' };
    if (old?.writerPolicy === 1 && !nativeWriter)
      return { accepted: false, ticketId, reason: 'writer-transport-downgrade-refused' };
    if (old?.contractSnapshot && hash(JSON.stringify(old.contractSnapshot)) !== old.contractHash)
      return { accepted: false, ticketId, reason: 'stored-contract-snapshot-mismatch' };
    // Only the host execution context supplies this reference. Existing writers keep
    // their frozen brief, including the absence of one on tickets from older versions.
    const suppliedObjective = exec.objectiveContext;
    let objectiveContext = old?.contractSnapshot?.objectiveContext;
    if (suppliedObjective !== undefined) {
      const {goal:overall,contractDigest} = suppliedObjective ?? {};
      requiredText(overall, 'objectiveContext.goal', 2000);
      if (overall.includes('\0') || typeof contractDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(contractDigest))
        throw new TypeError('objectiveContext must name a verified goal contract');
      if (objectiveContext && (objectiveContext.goal !== overall || objectiveContext.contractDigest !== contractDigest))
        return { accepted:false, ticketId, reason:'ticket-objective-context-changed' };
      if (!old) objectiveContext = {goal:overall,contractDigest};
    }
    const objectiveBrief = objectiveContext?
      '原工单总目标（仅供理解，不替代当前工序、验收或文件范围）：' + JSON.stringify(objectiveContext) : '';
    const tokenBudget = args.tokenBudget === undefined ? old?.tokenBudget ?? this.defaultTokenBudget
      : positiveInteger(args.tokenBudget, 'tokenBudget');
    const candidate = !united && workspaceMode==='direct' && !directoryRenames.length && !directoryCreates.length && projectTarget(exec.projectTarget, files);
    const scaffoldTarget = candidate && (old ? old.contractSnapshot?.scaffoldTarget === candidate :
      !lstatSync(join(cwd,candidate),{throwIfNoEntry:false})) ? candidate : null;
    const contract = { cwd, files, goal, deliverable, acceptance, ...(scaffoldTarget?{scaffoldTarget}:{}),
      ...(directoryRenames.length?{directoryRenames}:{}), ...(directoryCreates.length?{directoryCreates}:{}),
      ...(sharedRulesBinding ? { sharedRules: sharedRulesBinding } : {}),
      ...(exec.roleContext ? {roleContext:exec.roleContext} : {}),
      ...(objectiveContext ? {objectiveContext} : {}),
      checkProgram, checkArgs, workspaceMode, ...(united ? { united } : {}) };
    const contractHash = hash(JSON.stringify(contract));
    if (old && (old.contractSnapshot?.sharedRules || sharedRulesBinding)) {
      if (!old.contractSnapshot?.sharedRules)
        return { accepted: false, ticketId, reason: 'shared-rules-binding-missing' };
      if (!sharedRulesBinding)
        return { accepted: false, ticketId, reason: 'shared-rules-unavailable-for-resume' };
      if (!sameRulesBinding(old.contractSnapshot.sharedRules, sharedRulesBinding))
        return { accepted: false, ticketId, reason: 'shared-rules-changed-before-resume', previous: old.contractSnapshot.sharedRules, current: sharedRulesBinding };
    }
    // Legacy tickets included the initial token budget in their immutable contract.
    const legacyHash = old ? hash(JSON.stringify({ cwd, files, goal, deliverable, acceptance,
      checkProgram, checkArgs, workspaceMode, tokenBudget: old.tokenBudget,
      ...(united ? { united } : {}) })) : null;
    if (old && !args.resume) return { accepted: false, ...summary(old, this.recoveryMode), reason: 'ticket-already-exists; use resume for another run' };
    if (args.resume && !old) return { accepted: false, ticketId, reason: 'ticket-not-found' };
    const attemptId = args.resume ? requiredText(args.attemptId, 'attemptId', 80) : ticketId;
    this.ticketPath(attemptId);
    const followup = args.resume ? requiredText(args.followup, 'followup') : null;
    const taskTextChars = goal.length + deliverable.length + acceptance.length + (followup?.length ?? 0) + objectiveBrief.length;
    if (taskTextChars > this.maxTaskTextChars)
      return { accepted: false, ticketId, reason: 'task-text-budget-exceeded',
        taskTextChars, maxTaskTextChars: this.maxTaskTextChars };
    if (old?.runs.some(run => run.attemptId === attemptId))
      return { accepted: false, ...summary(old, this.recoveryMode), reason: 'attempt-already-recorded' };
    if (old && (![contractHash, legacyHash].includes(old.contractHash) || old.provider !== provider))
      return { accepted: false, ticketId, reason: 'ticket-contract-changed' };
    if (old && tokenBudget !== null && old.tokenBudget != null && tokenBudget < old.tokenBudget)
      return { accepted: false, ticketId, reason: 'token-budget-decrease-refused' };
    // Freeze new ticket limits. A new instance cannot silently grant legacy
    // preview.22 tickets more than their known default of two attempts.
    const effectiveMaxRuns = old?.effectiveMaxRuns ?? (old ? Math.min(2, this.maxRunsPerTicket) : this.maxRunsPerTicket);
    positiveInteger(effectiveMaxRuns, 'effectiveMaxRuns');
    if (old && old.runs.length >= Math.min(effectiveMaxRuns, this.maxRunsPerTicket))
      return { accepted: false, ticketId, reason: 'run-limit-reached' };
    if (old && diagnosisAttempt(old) && spentTokens(old) === null)
      return { accepted: false, ticketId, reason: 'token-usage-unknown' };
    if (old && tokenBudget !== null) {
      const used = spentTokens(old);
      if (used === null) return { accepted: false, ticketId, reason: 'token-usage-unknown' };
      if (used >= tokenBudget) return { accepted: false, ticketId, reason: 'token-budget-reached',
        used, tokenBudget };
    }
    const nativeSessionId = fresh ? undefined : old ? implementationAttempt(old)?.nativeSessionId : undefined;
    if (nativeWriter && old && implementationAttempt(old)?.cancellationRequested)
      return { accepted: false, ticketId, reason: 'writer-cancelled-no-resume' };
    if(this.#wire && old && (old.runs.length!==1 || old.runs[0].wire?.route!==this.#wire.tag || old.runs[0].status!=='completed' || old.runs[0].outcomeKnown!==true))return {accepted:false,ticketId,reason:'wire-prior-requires-readback'};
    const restartAtEntry = args.resume && nativeWriter && !fresh && !nativeSessionId && this.writerFailedToLoad(old);
    if (old && ((!fresh && !this.#wire && !nativeSessionId && !restartAtEntry) || old.status === 'running'))
      return { accepted: false, ticketId, reason: 'prior-native-session-unavailable-or-running' };

    let stage = old?.stage ?? null;
    if (workspaceMode === 'git-worktree') {
      if (old) {
        if (!stage || realpathSync(stage.path) !== realpathSync(join(this.stateDir, 'stages', ticketId)))
          throw new Error('ticket-stage-path-invalid');
        requireCleanGitRoot(cwd, stage.head);
        requireStageWorktree(cwd, stage.path, stage.head);
        const sourceNow = workspaceSnapshot(cwd, this.maxAuditFiles, this.maxAuditBytes,
          this.auditHashFileLimit, true);
        if (scopeFingerprint(sourceNow) !== stage.sourceFingerprint)
          throw new Error('source-workspace-changed');
      } else {
        const sourceBefore = workspaceSnapshot(cwd, this.maxAuditFiles, this.maxAuditBytes,
          this.auditHashFileLimit, true);
        const head = requireCleanGitRoot(cwd);
        const sourceTargets = snapshot(cwd, files);
        const path = createStageWorktree(cwd, this.stateDir, ticketId, head);
        requireCleanGitRoot(cwd, head);
        const sourceAfter = workspaceSnapshot(cwd, this.maxAuditFiles, this.maxAuditBytes,
          this.auditHashFileLimit, true);
        if (scopeFingerprint(sourceBefore) !== scopeFingerprint(sourceAfter))
          throw new Error('source-workspace-changed-during-stage-creation');
        stage = { path, head, sourceFingerprint: scopeFingerprint(sourceAfter), sourceTargets,
          sourceDirectories: [...sourceAfter].filter(([, value]) => value === 'dir').map(([file]) => file) };
      }
    }
    const workCwd = stage?.path ?? cwd;
    let writerPeerConfig = this.peer.config;
    if (process.platform === 'win32' && nativeWriter && !fresh && provider === 'codex') {
      try {
        // Failure here is a readiness result. No model or persisted attempt has started.
        const env = {...process.env, CODEX_HOME:writerPeerConfig.codexHome};
        const backend = await workspaceBackend(located.path, writerPeerConfig, workCwd, env, exec.signal);
        writerPeerConfig = {...writerPeerConfig, extraArgs:[...(writerPeerConfig.extraArgs ?? []), '-c', backend]};
      } catch (error) {
        if (stage && !old) removeUnusedStage(cwd, this.stateDir, ticketId, stage);
        exec.signal?.throwIfAborted();
        return {accepted:false, ticketId, reason:error.message};
      }
    }
    const allowed = allowedPaths(workCwd, files, {directoryRenames, directoryCreates});
    const beforeScope = workspaceSnapshot(workCwd, this.maxAuditFiles, this.maxAuditBytes, this.auditHashFileLimit);
    const operationBaseline = directoryOperationBaseline(workCwd, beforeScope, directoryRenames, directoryCreates);
    if (operationBaseline.errors.length) throw Error('目录级范围基线无效：' + operationBaseline.errors.join('、'));
    if(scaffoldTarget && !old && !absentAtDispatch(beforeScope,scaffoldTarget))
      throw Error('派单时新项目路径已变化，请刷新后核对目标目录。');
    const removals=exec.roleRemovals;
    const removeDirs=removals?.dirs??[];
    if (removals && (provider!=='codex' || workspaceMode!=='direct' || fresh || this.#wire ||
      removals.files.some(name=>!files.includes(name)) || removeDirs.some(name=>!allowed.has(name)))) {
      throw Error('删除工具范围与工单写入范围不匹配。');
    }
    const before = snapshot(workCwd, files, removeDirs);
    if (old) {
      const prior = implementationAttempt(old);
      cumulativeArtifact(old); // Never spend another implementation call with a missing/invalid frozen baseline.
      if (old.scopeAudit !== 'passed') return { accepted: false, ticketId, reason: 'prior-scope-audit-required' };
      if (!prior?.after || files.some(file => prior.after[file] !== before[file]))
        return { accepted: false, ticketId, reason: 'workspace-target-changed-before-resume' };
      const fingerprint = prior.workspaceScopeFingerprint ?? prior.stageScopeFingerprint;
      if (fingerprint && fingerprint !== scopeFingerprint(beforeScope))
        return { accepted: false, ticketId, reason: 'workspace-scope-changed-before-resume' };
    }
    if(handoffApply){
      const reason=handoffApply.current();
      if(reason||!restartAtEntry||scopeFingerprint(beforeScope)!==handoffApply.first.observed||
        directoryIdentity(cwd,'.')!==handoffApply.first.rootIdentity)
        return {ticketId,accepted:false,reason:reason??'writer-handoff-workspace-changed'};
      writerPeerConfig={...writerPeerConfig,codexHome:handoffApply.home,requiredHandoffExecutable:handoffApply.executable,
        writerHandoffWorkspace:{rootIdentity:handoffApply.first.rootIdentity,maxFiles:this.maxAuditFiles,
          maxBytes:this.maxAuditBytes,hashLimit:old.auditHashFileLimit}};
    }
    if (stage && !old) stage.nonTargetFingerprint = scopeFingerprint(new Map([...beforeScope]
      .filter(([file]) => file !== '.git' && !allowed.has(file))));
    let assignment;
    if (united) {
      assignment = this.united.task(united.runId, united.messageId);
      if (assignment.pending.status !== 'pending' || !['open','running'].includes(assignment.state.status) ||
        assignment.envelope.goal_rev !== united.goalRev || assignment.envelope.task?.objective !== goal ||
        assignment.envelope.task?.acceptance !== acceptance)
        return { accepted: false, ticketId, reason: 'united-assignment-changed-before-attempt' };
    }
    const ticketContext = assignment?.envelope.context?.summary;
    if (ticketContext != null && typeof ticketContext !== 'string')
      return { accepted: false, ticketId, reason: 'united-assignment-context-invalid' };
    const prompt = fresh ? fresh.prepared.packet.text : [
      ...(followup && !restartAtEntry ? [(this.#wire?'Continue the same original ticket ':'Continue the same native session and unchanged ticket ') + ticketId
        + '. Apply this correction: ' + followup]
        : ['Goal: ' + goal, 'Observable deliverable: ' + deliverable]),
      ...(objectiveBrief ? [objectiveBrief] : []),
      ...(ticketContext?.trim() ? ['Original ticket context (revision and previous findings within this assignment):\n' + ticketContext] : []),
      'Allowed files (relative to workspace):\n' + (files.length ? files.map(file => '- ' + file).join('\n') : '(none)'),
      ...(directoryRenames.length ? ['Declared directory renames (each must be one directory-level rename; do not copy descendants file by file):\n' + directoryRenames.map(row => '- ' + row.from + ' -> ' + row.to).join('\n')] : []),
      ...(directoryCreates.length ? ['Declared directory creates (create exactly these directories; do not add extra entries):\n' + directoryCreates.map(path => '- ' + path).join('\n')] : []),
      ...(scaffoldTarget?['The new project may also create ordinary directories under '+scaffoldTarget+
        ' for its skeleton. All files still have to be in the allowed list.']:[]),
      'Acceptance: ' + acceptance,
      // Independent verifier commands and arguments belong to verify(), not to the writer.
      'The coordinator runs independent verification. Use the public acceptance criteria above.',
      'Do not change files outside the allowed list. Report any unmet condition.',
      ...(removals ? ['本次精确删除由你的 MCP 工具 mcp__yunshu_files__remove_planned_entries 完成。请以空参数调用一次。工具可直接处理二进制文件及清单中的空目录，返回删除及原已不存在的条目。不要用 shell、apply_patch 或补丁代替删除。'] : []),
      ...(stage ? ['Work only in this disposable Git worktree. Only the separate promote action can copy verified files back.'] : []),
    ].join('\n\n');
    const request = { mode: 'implement', sandbox: 'workspace-write', cwd: workCwd,
      ...(sharedRules ? { systemPromptAppend: composeAgentSystemPrompt(sharedRules, { role:(this.routeFor(provider)?.name??provider)+' 执行协作者', roleRules: CODEX_EXECUTOR_RULES }) } : {}),
      ...(directoryRenames.length || directoryCreates.length ? {scopeOperations:{schema:1,directoryRenames,directoryCreates,beforeDirectoryIds:Object.fromEntries(operationBaseline.beforeIds)}} : {}),
      resumeThreadId: nativeSessionId, label: 'Yunshu ticket ' + ticketId, prompt,
      ...(exec.plannedChecks?.length?{plannedChecks:exec.plannedChecks}:{}) };
    if (removals) request.removals={schema:1,cwd:realpathSync.native(workCwd),
      files:removals.files.map(path=>({path,before:before[path]})),
      dirs:removeDirs.map(path=>({path,present:beforeScope.get(path)==='dir'}))};
    if(fresh)request.freshPacket=fresh.prepared.packet;
    // Observe the business revision before handing the request to its adapter. Reading today's
    // revision after the response cannot establish what an old attempt was asked to do.
    // This is local provenance, not a provider wire receipt or permission to release.
    let businessInput;
    if(assignment){
      businessInput={schema:1,goalRev:united.goalRev,planRev:assignment.state.plan_rev??null,
        envelopeSha256:hash(JSON.stringify(assignment.envelope)),promptSha256:hash(prompt),followupSha256:followup?hash(followup):null};
    }
    if(this.#handoff){
      try {handoff.admit(this,this.#handoff,args);if(old && old.handoffPolicy!==this.#handoff.policyHash)throw Error('handoff-policy-changed');}
      catch(e){return {accepted:false,ticketId,reason:e.message};}
      businessInput.adapterText=prompt;
    }
    const record = old ?? { ticketId, provider, cwd, files, contractHash,
      directoryRenames: structuredClone(directoryRenames), directoryCreates: [...directoryCreates],
      ...(this.#handoff?{handoffPolicy:this.#handoff.policyHash}:{}),
      contractSnapshot: structuredClone(contract), effectiveMaxRuns, recoveryPolicy: 1,
      checkProgram, checkArgs, workspaceMode, tokenBudget, stage,
      ...(united ? { united } : {}), runs: [], status: 'created',
      createdAt: new Date().toISOString() };
    // A raise is explicit on resume; keep scope/acceptance fixed and migrate the hash.
    record.contractHash = contractHash;
    record.directoryRenames = structuredClone(directoryRenames);
    record.directoryCreates = [...directoryCreates];
    record.artifactPolicy = 1;
    record.tokenBudget = tokenBudget;
    record.auditHashFileLimit = this.auditHashFileLimit;
    record.status = 'running';
    record.recoveryMode = this.recoveryMode;
    record.reason = null;
    record.verification = null;
    record.promotion = null;
    record.scopeAudit = 'not-run';
    record.updatedAt = new Date().toISOString();
    // Persist the attempt before calling a transport. A lost response must not
    // disappear from run limits/usage or let resume select an older session.
    const attempt = { attemptId, kind: 'implement', runId: null, nativeSessionId: null, ...(businessInput?{businessInput}:{}),
      observedInputsHash: progressFingerprint({ contractHash, scope: scopeFingerprint(beforeScope),
        provider, executable: located.path, model: provider === 'codex' ? this.peer.config.model : this.claude.model }),
      outcomeKnown: false,
      requestedNativeSessionId: nativeSessionId ?? null, resumedNativeSessionId: null,
      status: 'running', runnerStatus: null, cancellationRequested: false,
      changedFiles: [], before, after: null, usage: null, costUsd: null,
      outOfScope: [], stageScopeFingerprint: null, workspaceScopeFingerprint: null, artifactFiles: null, answer: '',
      startedAt: new Date().toISOString(), endedAt: null };
    if(fresh){
      attempt.fresh={transport:'responses-scoped-v1',inputSha256:fresh.prepared.packet.sha256,
        diagnosisAttemptId:fresh.prepared.diagnosisAttemptId,requestSha256:fresh.plan.requestSha256,
        requestedModel:fresh.plan.model,providerOutcomeKnown:false,requestCount:null,applyStatus:'not-started'};
      record.freshContext={...fresh.prepared,status:'consumed'};
    }
    record.runs.push(attempt);
    bindImplementation(record, attempt);
    if (nativeWriter) {
      const generation = (old?.writerAuthority?.generation ?? 0) + 1;
      positiveInteger(generation, 'writer generation');
      const tx = this.mutationOwners.get(ticketId);
      if (!tx) throw new Error('writer-owner-required-before-intent');
      const identity = { ticketId, attemptId, generation, token: randomUUID(), lockToken: tx.owner.token,
        ownerPid: process.pid, provider, contractHash, cwd: workCwd, files: [...files],
        ...(handoffApply?{handoffBasis:handoffApply.receipt.basis,memberId:handoffApply.member.id,memberStamp:handoffApply.member.stamp}:{}),
        directoryRenames: structuredClone(directoryRenames), directoryCreates: [...directoryCreates], scopeHash: scopeFingerprint(beforeScope) };
      // Preparing a request is not launching it. Persist this exact request and
      // authority before any workload can start. Never wrap a background job.
      const container = prepareWriter({ stateDir: this.stateDir, identity,
        config: fresh ? {transport:'responses-scoped-v1',settingsFile:fresh.settingsFile,settingsSha256:fresh.settingsSha256,
          requestSha256:fresh.plan.requestSha256,binding:fresh.plan.binding,limits:fresh.limits,
          inputPath:join(this.stateDir,'writer-runs',ticketId,identity.token,'input.json'),
          implementationHashes:freshImplementationHashes(),
          auditLimits:{maxFiles:this.maxAuditFiles,maxHashBytes:this.maxAuditBytes,hashFileLimit:this.auditHashFileLimit},
          source:stage?{cwd,fingerprint:stage.sourceFingerprint}:null}
          : provider === 'codex' ? { ...writerPeerConfig, codexPath: located.path }
          : { ...this.claude, path: located.path }, request, scopeEntries: [...beforeScope],
        timeoutMs: fresh ? fresh.limits.timeoutMs+10000 : (provider === 'codex' ? this.peer.config.runTimeoutMs + 20_000 : this.claude.runTimeoutMs + 1000) });
      record.writerPolicy = 1;
      attempt.writer = identity;
      if(handoffApply){
        record.writerHandoff=handoffApply.applied={...handoffApply.receipt,status:'applied',
          fromWriter:record.writerAuthority,successorAttemptId:attemptId,successorGeneration:generation};
        record.memberId=handoffApply.member.id;
        record.memberStamp=handoffApply.member.stamp;
      }
      record.writerAuthority = { schema: 1, generation, token: identity.token, attemptId,
        contractHash, identity, status: 'running', container, terminal: null };
    }
    observeProgress(record, 'attempt-started', this.recoveryMode);
    if (provider === 'codex') this.peer.ledger.ensure();
    if(handoffApply)exec.signal.throwIfAborted();
    this.saveTicket(record);
    const controller = new AbortController();
    const abort = () => controller.abort(exec.signal.reason);
    exec.signal?.addEventListener('abort', abort, { once: true });
    this.busy.set(ticketId, controller);
    if (exec.signal?.aborted) abort();
    try {
      let response,writerReceiptSettled=false;
      if (nativeWriter) {
        this.mutationOwners.get(ticketId).retain = true;
        this.assertMutationOwner(ticketId);
        // An injected runner may delay/interrupt the supervisor, but cannot mint
        // proof: the original native receipt and output are always read again.
        await this.writerRunner(this.stateDir, record.writerAuthority, controller.signal);
        this.assertMutationOwner(ticketId);
        const evidence = readWriterEvidence(this.stateDir, record.writerAuthority);
        record.writerAuthority.status = 'stopped';
        record.writerAuthority.terminal = terminalBinding(evidence.receipt);
        writerReceiptSettled = evidence.receipt.reason === 'completed';
        response = evidence.result?.response;
        if (evidence.receipt.reason !== 'completed') {
          const stopped = evidence.receipt.reason;
          if (stopped === 'cancelled') controller.abort('writer-cancelled');
          if (!response?.outcome) throw new Error('writer-stopped-without-settled-result: ' + stopped);
          response.outcome.status = controller.signal.aborted ? 'aborted' : stopped === 'timeout' ? 'timeout' : 'failed';
        }
        if (!response) {
          const failure=new Error(evidence.result?.error ?? 'writer-result-unavailable');
          if(!controller.signal.aborted)notifySignal(this.onChannelNetworkFailure,provider,transportSignal(failure));
          throw failure;
        }
      } else {
        // Existing source-level transport injection is a legacy test/adapter
        // seam, not native writer containment. It cannot downgrade a policy-1 ticket.
        try {
          response = this.#wire ? await wire.exchange(this.#wire,{id:ticketId,stage:workCwd,state:this.stateDir,goal,change:old?followup:undefined,signal:controller.signal}) : provider === 'codex'
          ? await this.runner(this.peer, request, { ...exec, signal: controller.signal })
          : await this.claudeRunner({ ...this.claude, path: located.path }, request,
            { ...exec, signal: controller.signal });
        } catch(error) {
          if(!this.#wire&&!controller.signal.aborted)notifySignal(this.onChannelNetworkFailure,provider,transportSignal(error));
          throw error;
        }
      }
      if (response.kind !== 'run' || !response.outcome) throw new Error('runner did not return a settled run');
      const outcome = response.outcome;
      if (!['completed', 'failed', 'aborted', 'timeout'].includes(outcome.status))
        throw new Error('runner returned an unknown terminal status');
      // Cancellation wins over a late success, while the raw runner status and
      // observed usage/session remain evidence, not permission to promote.
      const terminalStatus = controller.signal.aborted ? 'aborted' : outcome.status;
      const member=this.routeFor(provider);
      if(writerReceiptSettled&&member?.id===record.memberId&&member?.stamp&&member.stamp===record.memberStamp)
        exec.observeNativeOutcome?.(provider,outcome,controller.signal);
      notifySignal(this.onChannelNetworkFailure,provider,nativeFailure(provider,outcome,controller.signal));
      Object.assign(attempt, { runId: outcome.runId ?? null,
        nativeSessionId: outcome.threadId ?? null,
        resumedNativeSessionId: outcome.resumedThreadId ?? null,
        status: terminalStatus, runnerStatus: outcome.status, outcomeKnown: true,
        cancellationRequested: controller.signal.aborted,
        usage: outcome.usage ?? null, costUsd: outcome.costUsd ?? null,
        answer: outcome.answer ?? '',
        commands: commandReceipts(outcome.commands, acceptance, exec.plannedChecks, workCwd),
        startedAt: outcome.startedAt ?? attempt.startedAt,
        endedAt: outcome.endedAt ?? new Date().toISOString() });
      if (outcome.status === 'timeout' && ['inactivity','deadline'].includes(outcome.timeoutKind)) {
        attempt.timeoutKind = outcome.timeoutKind;
      } else if(outcome.status!=='completed')attempt.channelIssue=channelIssue([outcome.status,outcome.answer,JSON.stringify(outcome.errors??[])].join(' '));
      if(this.#wire)attempt.wire=outcome.wire;
      if(fresh){
        attempt.fresh={...attempt.fresh,...outcome.fresh};
        attempt.outcomeKnown=outcome.fresh?.providerOutcomeKnown===true;
        if(!attempt.outcomeKnown)attempt.fresh.reason=outcome.fresh?.reason??'fresh-provider-outcome-unknown';
      }
      const afterScope = workspaceSnapshot(workCwd, this.maxAuditFiles, this.maxAuditBytes, this.auditHashFileLimit);
      const afterDirectoryIds = new Map(directoryRenames.map(({to}) => [to, directoryIdentity(workCwd, to)]));
      const audit = writerScopeChanges(scopeChanges(beforeScope,afterScope),beforeScope,afterScope,allowed,scaffoldTarget,
        {directoryRenames,directoryCreates,beforeDirectoryIds:operationBaseline.beforeIds,afterDirectoryIds});
      const {outOfScope,createdDirs,renamedDirs,operationErrors} = audit;
      if(scaffoldTarget || directoryCreates.length) attempt.createdDirs=createdDirs;
      if(directoryRenames.length) attempt.renamedDirs=renamedDirs;
      if(operationErrors.length) attempt.scopeOperationErrors=operationErrors;
      const after = snapshot(workCwd, files, removeDirs);
      if(removeDirs.length) attempt.directoryRemovals=removeDirs.map(path=>({path,
        presentBefore:beforeScope.get(path)==='dir',absentAfter:!afterScope.has(path)}));
      if(removals?.scanRoot) attempt.cacheScan=auditCacheEntries(afterScope,removals.scanRoot);
      const changedFiles = files.filter(file => before[file] !== after[file]);
      Object.assign(attempt, { changedFiles, after, outOfScope,
        stageScopeFingerprint: stage ? scopeFingerprint(afterScope) : null,
        workspaceScopeFingerprint: scopeFingerprint(afterScope) });
      const netFiles = cumulativeArtifact(record).files;
      attempt.artifactFiles = netFiles;
      const scopeFailures = [...outOfScope, ...operationErrors.map(error => 'operation:' + error)];
      record.scopeAudit = scopeFailures.length ? 'failed' : 'passed';
      record.outOfScope = scopeFailures;
      record.status = scopeFailures.length ? 'scope-violation' : terminalStatus === 'completed'
        ? netFiles.length ? 'needs-verification' : 'needs-review' : terminalStatus;
      record.reason = scopeFailures.length ? 'out-of-scope-changes'
        : controller.signal.aborted ? 'cancellation-requested'
        : terminalStatus !== 'completed' ? 'runner-' + terminalStatus
        : netFiles.length ? null : 'no-expected-file-change-observed';
      if (stage) {
        try {
          requireCleanGitRoot(cwd, stage.head);
          requireStageWorktree(cwd, workCwd, stage.head);
          const sourceNow = workspaceSnapshot(cwd, this.maxAuditFiles, this.maxAuditBytes,
            this.auditHashFileLimit, true);
          if (scopeFingerprint(sourceNow) !== stage.sourceFingerprint)
            throw new Error('source-workspace-changed');
        } catch (error) {
          record.status = 'source-drift';
          record.reason = error.message;
        }
      }
      record.updatedAt = new Date().toISOString();
      observeProgress(record, 'attempt-settled', this.recoveryMode);
      this.saveTicket(record);
      if (nativeWriter) this.mutationOwners.get(ticketId).retain = false;
      return { accepted: true, ...summary(record, this.recoveryMode), answer: outcome.answer ?? '',
        cost: outcome.costUsd === null || outcome.costUsd === undefined
          ? 'unknown; token usage is not a currency amount'
          : { amount: outcome.costUsd, currency: 'USD', reportedBy: 'claude-cli' },
        verified: false };
    } catch (error) {
      if (nativeWriter) {
        try { this.assertMutationOwner(ticketId); }
        catch (fenced) {
          let nativeEvidence = null;
          try {
            const observed = readWriterEvidence(this.stateDir, record.writerAuthority);
            nativeEvidence = { terminal: terminalBinding(observed.receipt), result: observed.result };
          } catch {}
          const path = recordFencedResult(record.writerAuthority, { reason: fenced.message,
            attempt, nativeEvidence, terminal: record.writerAuthority.terminal, error: error.message });
          return { ticketId, accepted: false, verified: false, reason: fenced.message,
            generation: record.writerAuthority.generation, historyPath: path };
        }
        // Receipt may exist even if the host callback threw or was interrupted.
        try {
          const evidence = readWriterEvidence(this.stateDir, record.writerAuthority);
          const observation = settledWriterObservation(evidence, attempt);
          if (observation) Object.assign(attempt, observation);
          record.writerAuthority.status = 'stopped';
          record.writerAuthority.terminal = terminalBinding(evidence.receipt);
        } catch {
          record.writerAuthority.status = 'unknown';
          record.reconciliation = { required: true, operation: 'implementation',
            token: record.writerAuthority.token, reason: 'writer-process-tree-unconfirmed' };
          this.mutationOwners.get(ticketId).retain = true;
        }
      }
      let auditError = null;
      try {
        const afterScope = workspaceSnapshot(workCwd, this.maxAuditFiles, this.maxAuditBytes, this.auditHashFileLimit);
        const afterDirectoryIds = new Map(directoryRenames.map(({to}) => [to, directoryIdentity(workCwd, to)]));
        const audit=writerScopeChanges(scopeChanges(beforeScope,afterScope),beforeScope,afterScope,allowed,scaffoldTarget,
          {directoryRenames,directoryCreates,beforeDirectoryIds:operationBaseline.beforeIds,afterDirectoryIds});
        const scopeFailures=[...audit.outOfScope,...audit.operationErrors.map(error=>'operation:'+error)];
        record.outOfScope=scopeFailures;
        if(scaffoldTarget || directoryCreates.length)attempt.createdDirs=audit.createdDirs;
        if(directoryRenames.length)attempt.renamedDirs=audit.renamedDirs;
        if(audit.operationErrors.length)attempt.scopeOperationErrors=audit.operationErrors;
        record.scopeAudit = record.outOfScope.length ? 'failed' : 'passed';
        attempt.after = snapshot(workCwd, files, removeDirs);
        attempt.changedFiles = files.filter(file => before[file] !== attempt.after[file]);
        attempt.stageScopeFingerprint = stage ? scopeFingerprint(afterScope) : null;
        attempt.workspaceScopeFingerprint = scopeFingerprint(afterScope);
        attempt.artifactFiles = cumulativeArtifact(record).files;
      } catch (failure) {
        record.scopeAudit = 'unavailable';
        record.outOfScope = [];
        auditError = failure?.message ?? String(failure);
      }
      const stopReason = record.writerAuthority?.terminal?.reason;
      const interrupted = controller.signal.aborted || ['cancelled', 'owner-disconnected'].includes(stopReason);
      record.status = record.scopeAudit === 'failed' ? 'scope-violation'
        : interrupted ? 'aborted' : stopReason === 'timeout' ? 'timeout' : 'failed';
      record.reason = auditError ? 'scope audit unavailable: ' + auditError : error?.message ?? String(error);
      Object.assign(attempt, { status: interrupted ? 'aborted' : stopReason === 'timeout' ? 'timeout' : 'failed',
        cancellationRequested: interrupted, outOfScope: record.outOfScope,
        error: record.reason, endedAt: new Date().toISOString() });
      record.updatedAt = new Date().toISOString();
      observeProgress(record, 'attempt-settled', this.recoveryMode);
      try { this.saveTicket(record); }
      catch (failure) {
        if (!nativeWriter) throw failure;
        const path = recordFencedResult(record.writerAuthority, { reason: failure.message, attempt,
          terminal: record.writerAuthority.terminal, error: error.message });
        return { ticketId, accepted: false, verified: false, reason: failure.message, historyPath: path };
      }
      if (nativeWriter && record.writerAuthority.status === 'stopped') this.mutationOwners.get(ticketId).retain = false;
      return { accepted: true, ...summary(record, this.recoveryMode), verified: false };
    } finally {
      exec.signal?.removeEventListener('abort', abort);
      this.busy.delete(ticketId);
    }
  }

  cancel(ticketId) {
    const controller = this.busy.get(ticketId) ?? this.checksBusy.get(ticketId);
    if (!controller) return { ticketId, cancelled: false, reason: 'no-active-run' };
    controller.abort('cancelled by Yunshu');
    return { ticketId, cancelled: true, reason: 'cancellation-requested; await final run status' };
  }

  assertStageSource(record) {
    const stage = record.stage;
    if (!stage || realpathSync(stage.path) !== realpathSync(join(this.stateDir, 'stages', record.ticketId)))
      throw new Error('ticket-stage-path-invalid');
    requireCleanGitRoot(record.cwd, stage.head);
    requireStageWorktree(record.cwd, stage.path, stage.head);
    const sourceNow = workspaceSnapshot(record.cwd, this.maxAuditFiles, this.maxAuditBytes,
      this.auditHashFileLimit, true);
    if (scopeFingerprint(sourceNow) !== stage.sourceFingerprint)
      throw new Error('source-workspace-changed');
    const targets = snapshot(record.cwd, record.files);
    if (record.files.some(file => targets[file] !== stage.sourceTargets[file]))
      throw new Error('source-target-changed');
    const staged = workspaceSnapshot(stage.path, this.maxAuditFiles, this.maxAuditBytes,
      this.auditHashFileLimit, true);
    const allowed = allowedPaths(stage.path, record.files);
    if (stage.nonTargetFingerprint && scopeFingerprint(new Map([...staged]
      .filter(([file]) => !allowed.has(file)))) !== stage.nonTargetFingerprint)
      throw new Error('stage-cumulative-out-of-scope');
  }

  async verify(ticketId, signal) {
    signal?.throwIfAborted();
    if (this.#dispatchProfile === 'blind-trial') return { verified: false, ...this.#blindHold(ticketId) };
    if(this.#rankDelivery)return this.#rankStep('verify',ticketId,signal);
    const release = this.acquireTicketLock(ticketId, 'verify');
    if (!release) return { ...this.locked(ticketId), verified: false };
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', abort, { once: true });
    this.checksBusy.set(ticketId, controller);
    try {
      const held = this.reconciliationHold(ticketId);
      return held ? { ...held, verified: false } : await this.verifyLocked(ticketId, controller.signal, release.owner);
    } finally {
      signal?.removeEventListener('abort', abort);this.checksBusy.delete(ticketId);release();
    }
  }
  async verifyLocked(ticketId, signal, owner) {
    signal?.throwIfAborted();
    const record = this.readTicket(ticketId);
    if (!record) return { ticketId, status: 'not-found' };
    if (record.writerPolicy === 1) this.assertMutationOwner(ticketId);
    if (!['needs-verification', 'needs-review'].includes(record.status))
      return { ...summary(record, this.recoveryMode), verified: false };
    if (record.scopeAudit !== 'passed') return { ...summary(record, this.recoveryMode), verified: false };
    record.activeArtifactAttemptId = null;
    const workCwd = record.stage?.path ?? record.cwd;
    if (record.stage) {
      try { this.assertStageSource(record); }
      catch (error) {
        record.verification = { status: 'failed', reason: error.message };
        record.updatedAt = new Date().toISOString();
        observeProgress(record, 'verification', this.recoveryMode);
          this.saveTicket(record);
        return { ...summary(record, this.recoveryMode), verified: false };
      }
    }
    const last = implementationAttempt(record);
    if (!last || last.status !== 'completed' || last.outcomeKnown === false
      || (Object.hasOwn(last, 'kind') && last.outcomeKnown !== true) || last.cancellationRequested)
      return { ...summary(record, this.recoveryMode), verified: false, reason: 'settled-implementation-required' };
    let artifact;
    try { artifact = cumulativeArtifact(record); }
    catch (error) {
      record.verification = { status: 'failed', reason: error.message };
      record.updatedAt = new Date().toISOString(); this.saveTicket(record);
      return { ...summary(record, this.recoveryMode), verified: false };
    }
    const current = snapshot(workCwd, record.files);
    const directoryRenames=record.contractSnapshot?.directoryRenames??record.directoryRenames??[];
    const directoryCreates=record.contractSnapshot?.directoryCreates??record.directoryCreates??[];
    const operationErrors=[];
    for(const {from,to} of directoryRenames){
      if(directoryIdentity(workCwd,to)!==(last.renamedDirs?.find(row=>row.from===from&&row.to===to)?.targetIdentity??null))operationErrors.push('directory-rename-target-changed:'+to);
      if(directoryIdentity(workCwd,from))operationErrors.push('directory-rename-source-reappeared:'+from);
    }
    const finalScope=workspaceSnapshot(workCwd,this.maxAuditFiles,this.maxAuditBytes,this.auditHashFileLimit);
    for(const path of directoryCreates)if(finalScope.get(path)!=='dir')operationErrors.push('directory-create-missing:'+path);
    const stale = record.files.filter(file => current[file] !== last.after[file]);
    const missing = record.files.filter(file => current[file] === null);
    if (stale.length || missing.length || operationErrors.length || (!artifact.files.length && !directoryRenames.length && !directoryCreates.length)) {
      record.verification = { status: 'failed', stale, missing, scopeOperationErrors:operationErrors,
        reason: operationErrors.length ? 'directory-operation-invalid' : !artifact.files.length ? 'no-expected-file-change-observed' : 'file-state-changed-or-missing' };
    } else if (!record.checkProgram) {
      record.verification = { status: 'not-configured', reason: 'independent-test-command-required' };
    } else {
      let beforeCheckScope;
      try {
        beforeCheckScope = workspaceSnapshot(workCwd, this.maxAuditFiles, this.maxAuditBytes, this.auditHashFileLimit);
      } catch (error) {
        record.scopeAudit = 'unavailable';
        record.verification = { status: 'failed', reason: 'scope audit unavailable: ' + error.message };
      }
      if (beforeCheckScope) {
        const expectedScope = last.workspaceScopeFingerprint ?? (record.stage ? last.stageScopeFingerprint : null);
        if (!expectedScope
          || (expectedScope && scopeFingerprint(beforeCheckScope) !== expectedScope)) {
          record.verification = { status: 'failed', reason: record.stage ? 'stage-changed-after-dispatch' : 'workspace-changed-after-dispatch' };
          record.updatedAt = new Date().toISOString();
          observeProgress(record, 'verification', this.recoveryMode);
          this.saveTicket(record);
          return { ...summary(record, this.recoveryMode), verified: false };
        }
        const checkMeta = { checkId: randomUUID(), attemptId: last.attemptId, startedAt: new Date().toISOString(),
          ...(record.writerPolicy === 1 ? { writer: writerBinding(record) } : {}),
          command: [record.checkProgram, ...record.checkArgs], observedTargets: current, artifact,
          beforeScopeFingerprint: scopeFingerprint(beforeCheckScope), lockToken: owner?.token ?? null,
          processTree: 'windows-job-v1; local CreateProcess descendants; not external brokers' };
        try {
          let args=record.checkArgs;
          if(handoff.marked(record)||this.#handoff){
            const key=handoff.keyFor(this,this.#handoff,record);
            args=[...args,'--witness',handoff.witness(key,checkMeta.checkId)];
            checkMeta.command=[record.checkProgram,...args];
          }
          checkMeta.container = prepareVerification({ stateDir: this.stateDir, checkId: checkMeta.checkId,
            program: record.checkProgram, args, cwd: workCwd, timeoutMs: this.checkTimeoutMs,
            ...(this.#handoff?{environmentPolicy:'fresh-no-injection-v1',maxOutputBytes:32768}:{}) });
        } catch (error) {
          // Compilation/platform setup failed before any workload was started.
          record.verification = { ...checkMeta, status: 'failed', reason: 'verification-container-unavailable: ' + error.message };
          record.updatedAt = new Date().toISOString();
          observeProgress(record, 'verification', this.recoveryMode);this.saveTicket(record);
          return { ...summary(record, this.recoveryMode), verified: false };
        }
        // Persist the bound request and lock identity before starting the helper.
        record.artifactPolicy = 1;
        record.verification = { ...checkMeta, status: 'running' };
        record.updatedAt = new Date().toISOString();this.saveTicket(record);
        let result;
        try { result = await this.verificationRunner(this.stateDir, checkMeta.container, signal); }
        catch (error) { result = { terminalVerified: false, reason: 'verification-runner-error', error: error.message }; }
        if (record.writerPolicy === 1) this.assertMutationOwner(ticketId);
        // Re-read the bound native receipt; never trust a provider's prose or a
        // returned terminalVerified boolean without the actual local evidence.
        let receipt;
        if (result.terminalVerified === true) {
          try { receipt = readVerificationReceipt(this.stateDir, checkMeta.container); }
          catch (error) { result = { terminalVerified: false, reason: error.message }; }
        }
        if (!receipt) {
          record.verification = { ...checkMeta, status: 'outcome-unknown', reason: result.reason,
            cancellationRequested: signal.aborted, endedAt: new Date().toISOString() };
          record.reconciliation = { required: true, operation: 'verification', checkId: checkMeta.checkId,
            reason: 'verification-process-tree-unconfirmed', at: new Date().toISOString() };
          record.updatedAt = new Date().toISOString();
          observeProgress(record, 'verification', this.recoveryMode);this.saveTicket(record);
          return { ...summary(record, this.recoveryMode), verified: false };
        }
        const cancelled = signal.aborted || ['cancelled', 'owner-disconnected'].includes(receipt.reason);
        record.verification = { ...checkMeta,
          status: cancelled ? 'aborted' : receipt.reason === 'completed' && receipt.rootExitCode === 0
            ? 'target-files-and-test-passed' : receipt.reason === 'timeout' ? 'timeout' : 'failed',
          exitCode: receipt.rootExitCode, reason: cancelled ? 'cancellation-requested' : receipt.reason,
          processReceipt: { path: receipt.receiptPath, sha256: receipt.receiptSha256,
            terminalVerified: true, activeProcesses: 0, assignedBeforeResume: receipt.assignedBeforeResume,
            reason: receipt.reason },
          cancellationRequested: cancelled, interrupted: cancelled || ['timeout', 'output-limit'].includes(receipt.reason), endedAt: receipt.endedAt,
          stdoutTail: receipt.stdoutTail, stderrTail: receipt.stderrTail };

        try {
          const afterCheckScope = workspaceSnapshot(workCwd, this.maxAuditFiles, this.maxAuditBytes, this.auditHashFileLimit);
          const outOfScope = scopeChanges(beforeCheckScope, afterCheckScope)
            .filter(name => !allowedPaths(workCwd, record.files).has(name));
          const targetsAfterCheck = snapshot(workCwd, record.files);
          const changedTargets = record.files.filter(file => targetsAfterCheck[file] !== last.after[file]);
          if (outOfScope.length || changedTargets.length) {
            record.scopeAudit = outOfScope.length ? 'failed' : 'passed';
            record.outOfScope = outOfScope;
            const auditFailure = outOfScope.length ? 'verification-changed-out-of-scope-files' : 'verification-changed-target-files';
            record.verification = { ...record.verification,
              status: record.verification.interrupted ? record.verification.status : 'failed',
              reason: record.verification.interrupted ? record.verification.reason : auditFailure,
              auditFailure, outOfScope, changedTargets };
          } else if (record.stage && record.verification.status === 'target-files-and-test-passed') {
            this.assertStageSource(record);
            if(handoff.marked(record)||this.#handoff)record.verification.handoff=handoff.qualify(this,this.#handoff,record,record.verification);
            record.verification.stageScopeFingerprint = scopeFingerprint(afterCheckScope);
          }
        } catch (error) {
          record.scopeAudit = 'unavailable';
          record.verification = { ...record.verification,
            status: record.verification.interrupted ? record.verification.status : 'failed',
            reason: record.verification.interrupted ? record.verification.reason : 'scope audit unavailable: ' + error.message,
            auditFailure: 'scope audit unavailable: ' + error.message };
        }
      }
    }
    record.updatedAt = new Date().toISOString();
    if (record.scopeAudit === 'passed' && record.verification.status === 'target-files-and-test-passed')
      bindVerifiedArtifact(record);
    observeProgress(record, 'verification', this.recoveryMode);
    this.saveTicket(record);
    return { ...summary(record, this.recoveryMode), verified: record.scopeAudit === 'passed'
      && record.verification.status === 'target-files-and-test-passed' };
  }

  /** Explicit local stop reconciliation; never launches, retries or grants a pass. */
  reconcileWriter(ticketId, signal) {
    signal?.throwIfAborted();
    if(this.mutationOwners.has(ticketId))return {ticketId,reconciled:false,reason:'ticket-mutation-already-running'};
    const path = this.ticketPath(ticketId), lock = path + '.lock', guard = path + '.reconcile.lock';
    if (!existsSync(path)) return { ticketId, reconciled: false, reason: 'ticket-not-found' };
    const originalBytes = readFileSync(path), original = JSON.parse(originalBytes.toString('utf8'));
    const a = original.writerAuthority;
    if (original.writerPolicy !== 1 || !a) return { ticketId, reconciled: false, reason: 'writer-native-evidence-required' };
    if(original.ticketId!==ticketId)return {ticketId,reconciled:false,reason:'writer-ticket-binding-mismatch'};
    const writerHeld = writerHold(original);
    if (writerHeld && writerHeld !== 'writer-process-tree-unconfirmed') return { ticketId, reconciled: false, reason: writerHeld };
    if (diagnosisHold(original)) return { ticketId, reconciled: false, reason: diagnosisHold(original) };
    if (original.reconciliation?.required && original.reconciliation.operation !== 'implementation')
      return { ticketId, reconciled: false, reason: 'other-operation-awaiting-reconciliation' };
    let evidence;
    try { evidence = readWriterEvidence(this.stateDir, a); }
    catch (error) { return { ticketId, reconciled: false, reason: error.message }; }
    const receiptUnchanged=()=>{
      try{return hash(readFileSync(evidence.receipt.receiptPath))===evidence.receipt.receiptSha256;}catch{return false;}
    };
    const receiptChanged=()=>({ticketId,reconciled:false,reason:'writer-terminal-receipt-changed-during-reconciliation'});
    const record=original,last=implementationAttempt(record);
    if(last?.attemptId!==a.attemptId || JSON.stringify(last.writer)!==JSON.stringify(a.identity))
      return {ticketId,reconciled:false,reason:'writer-authority-binding-mismatch'};
    const observation=settledWriterObservation(evidence,last);
    // A stopped fresh run may still need a metadata repair. Do not skip that
    // repair, or a matching leftover lock after a save-before-retirement crash.
    const repairStopped=a.status==='stopped' && last.fresh && observation &&
      ['failed','aborted','timeout'].includes(last.status) && ['failed','aborted','timeout','scope-violation'].includes(record.status) &&
      Object.entries(observation).some(([key,value])=>JSON.stringify(last[key])!==JSON.stringify(value));
    const done=record.reconciliation;
    if(a.status==='stopped' && !repairStopped && done?.required===false && done.operation==='implementation' &&
       done.token===a.token && done.receiptSha256===evidence.receipt.receiptSha256 && !existsSync(lock) && !existsSync(guard)){
      if(!readFileSync(path).equals(originalBytes))return {ticketId,reconciled:false,reason:'writer-ticket-version-conflict'};
      if(!receiptUnchanged())return receiptChanged();
      return {...summary(record,this.recoveryMode),reconciled:true,verified:false,replayed:false};
    }
    const binding = { ticketId, operation: 'reconcile-writer', generation: a.generation,
      writerToken: a.token, requestSha256: a.container.requestSha256 };
    const retire = owner => renameSync(guard, guard + '.retired-' + owner.token);
    if (existsSync(guard)) {
      let owner;
      try { owner = JSON.parse(readFileSync(join(guard, 'owner.json'), 'utf8')); }
      catch { return { ticketId, reconciled: false, reason: 'reconciliation-guard-owner-unknown' }; }
      if (!owner || !/^[0-9a-f-]{36}$/.test(owner.token ?? '') || !Number.isSafeInteger(owner.pid) || owner.pid <= 0
        || Object.keys(binding).some(key => binding[key] !== owner[key]))
        return { ticketId, reconciled: false, reason: 'reconciliation-guard-binding-mismatch' };
      try { process.kill(owner.pid, 0); return { ticketId, reconciled: false, reason: 'reconciliation-already-running' }; }
      catch (error) { if (error.code !== 'ESRCH') return { ticketId, reconciled: false, reason: 'reconciliation-guard-owner-unknown' }; }
      try { retire(owner); }
      catch { return { ticketId, reconciled: false, reason: 'reconciliation-guard-retirement-raced' }; }
    }
    const owner = { ...binding, token: randomUUID(), pid: process.pid, at: new Date().toISOString() };
    const claim = guard + '.claim-' + owner.token;
    mkdirSync(claim);writeFileSync(join(claim, 'owner.json'), JSON.stringify(owner) + '\n', { flag: 'wx' });
    try { renameSync(claim, guard); }
    catch (error) {
      if (existsSync(guard)) return { ticketId, reconciled: false, reason: 'reconciliation-already-running' };
      throw error;
    }
    let thisClaim;
    try {
      if (hash(readFileSync(path)) !== hash(originalBytes)) return { ticketId, reconciled: false, reason: 'writer-ticket-version-conflict' };
      if (!Number.isSafeInteger(a.identity.ownerPid) || a.identity.ownerPid <= 0)
        return { ticketId, reconciled: false, reason: 'writer-owner-unknown' };
      try { process.kill(a.identity.ownerPid, 0); return { ticketId, reconciled: false, reason: 'writer-owner-still-alive' }; }
      catch (error) { if (error.code !== 'ESRCH') return { ticketId, reconciled: false, reason: 'writer-owner-unknown' }; }
      let lockOwner=null,lockBytes;
      if (existsSync(lock)) {
        try{lockBytes=readFileSync(lock);lockOwner=JSON.parse(lockBytes.toString('utf8'));}
        catch{return {ticketId,reconciled:false,reason:'writer-lock-owner-unknown'};}
        if (!lockOwner || lockOwner.token !== a.identity.lockToken || lockOwner.pid !== a.identity.ownerPid || lockOwner.operation !== 'implement')
          return { ticketId, reconciled: false, reason: 'lock-owner-does-not-match-writer' };
      }
      thisClaim={owner,ownerPath:join(guard,'owner.json'),expectedHash:hash(originalBytes)};
      this.mutationOwners.set(ticketId,thisClaim);
      if (repairStopped) {
        Object.assign(last, observation);
        a.terminal = terminalBinding(evidence.receipt);
        record.activeArtifactAttemptId = null;
        record.reconciliation = { required: false, operation: 'implementation', token: a.token,
          receiptSha256:evidence.receipt.receiptSha256, reason: 'writer-observations-explicitly-reconciled; no-success-credit-or-replay', resolvedAt: new Date().toISOString() };
        record.updatedAt = new Date().toISOString();
        // Metadata repair is not a new attempt or workspace observation: keep
        // the original failure/cancellation, after/scope audit and progress.
        if(!receiptUnchanged())return receiptChanged();
        this.saveTicket(record);
      } else if (a.status !== 'stopped') {
        const cwd = record.stage?.path ?? record.cwd;
        const before = new Map(evidence.input.scopeEntries);
        if (scopeFingerprint(before) !== a.identity.scopeHash) throw new Error('writer-scope-baseline-mismatch');
        const now = workspaceSnapshot(cwd, this.maxAuditFiles, this.maxAuditBytes, this.auditHashFileLimit);
        const scopedDirs=evidence.input.request.removals?.dirs.map(entry=>entry.path)??[];
        const directoryRenames=record.contractSnapshot?.directoryRenames??record.directoryRenames??[];
        const directoryCreates=record.contractSnapshot?.directoryCreates??record.directoryCreates??[];
        const beforeDirectoryIds=new Map(Object.entries(evidence.input.request.scopeOperations?.beforeDirectoryIds??{}));
        const afterDirectoryIds=new Map(directoryRenames.map(({to})=>[to,directoryIdentity(cwd,to)]));
        const after = snapshot(cwd, record.files, scopedDirs), allowed = allowedPaths(cwd, record.files, {directoryRenames,directoryCreates});
        const audit=writerScopeChanges(scopeChanges(before,now),before,now,allowed,record.contractSnapshot?.scaffoldTarget,
          {directoryRenames,directoryCreates,beforeDirectoryIds,afterDirectoryIds});
        const scopeFailures=[...audit.outOfScope,...audit.operationErrors.map(error=>'operation:'+error)];
        if(record.contractSnapshot?.scaffoldTarget || directoryCreates.length)last.createdDirs=audit.createdDirs;
        if(directoryRenames.length)last.renamedDirs=audit.renamedDirs;
        const cancelled = ['cancelled', 'owner-disconnected'].includes(evidence.receipt.reason) || last.cancellationRequested;
        Object.assign(last, { after, changedFiles: record.files.filter(file => last.before[file] !== after[file]),
          workspaceScopeFingerprint: scopeFingerprint(now), stageScopeFingerprint: record.stage ? scopeFingerprint(now) : null,
          ...(observation ?? { outcomeKnown: false, runnerStatus: null, nativeSessionId: null,
            resumedNativeSessionId: null, runId: null, usage: null, costUsd: null }),
          status: cancelled ? 'aborted' : 'failed', cancellationRequested: cancelled,
          endedAt: evidence.receipt.endedAt, outOfScope: scopeFailures,
          ...(audit.operationErrors.length?{scopeOperationErrors:audit.operationErrors}:{}), });
        last.artifactFiles = cumulativeArtifact(record).files;
        a.status = 'stopped';a.terminal = terminalBinding(evidence.receipt);
        record.scopeAudit = scopeFailures.length ? 'failed' : 'passed';record.outOfScope = scopeFailures;
        record.activeArtifactAttemptId = null;
        record.status = scopeFailures.length ? 'scope-violation' : cancelled ? 'aborted' : 'failed';
        record.reason = 'writer-explicitly-reconciled; no-success-credit-or-replay';
        record.reconciliation = { required: false, operation: 'implementation', token: a.token,
          receiptSha256:evidence.receipt.receiptSha256, reason: record.reason, resolvedAt: new Date().toISOString() };
        record.updatedAt = new Date().toISOString();observeProgress(record, 'attempt-settled', this.recoveryMode);
        if(!receiptUnchanged())return receiptChanged();
        this.saveTicket(record);
      }
      // Save before retirement: crashes on either side can retry the SAME bound
      // receipt, never invoke the worker or clear an unrelated owner's lock.
      if(!receiptUnchanged())return receiptChanged();
      if(lockOwner){
        this.assertMutationOwner(ticketId);
        if(!existsSync(lock)||!readFileSync(lock).equals(lockBytes))
          return {ticketId,reconciled:false,reason:'writer-lock-changed-before-retirement'};
        renameSync(lock,lock+'.retired-'+lockOwner.token);
      }
      return { ...summary(record, this.recoveryMode), reconciled: true, verified: false, replayed: false };
    } finally {
      if(thisClaim && this.mutationOwners.get(ticketId)===thisClaim)this.mutationOwners.delete(ticketId);
      retire(owner);
    }
  }

  reconcileVerification(ticketId, signal) {
    signal?.throwIfAborted();
    const diagnosisHeld = this.readTicket(ticketId);
    if (diagnosisHeld && diagnosisHold(diagnosisHeld))
      return { ...summary(diagnosisHeld, this.recoveryMode), reconciled: false, verified: false, reason: diagnosisHold(diagnosisHeld) };
    const original = this.readTicket(ticketId);
    if (!original) return { ticketId, reconciled: false, verified: false, reason: 'ticket-not-found' };
    if (writerHold(original)) return { ticketId, reconciled: false, verified: false, reason: writerHold(original) };
    const guard = this.ticketPath(ticketId) + '.reconcile.lock';
    if (!existsSync(guard) && !original.reconciliation?.required && !['running', 'outcome-unknown'].includes(original.verification?.status))
      return { ...summary(original, this.recoveryMode), reconciled: false, verified: false, reason: 'verification-not-awaiting-reconciliation' };
    let receipt;
    try { receipt = readVerificationReceipt(this.stateDir, original.verification?.container); }
    catch (error) { return { ...summary(original, this.recoveryMode), reconciled: false, verified: false, reason: error.message }; }
    const binding = { ticketId, checkId: original.verification.checkId,
      requestSha256: original.verification.container.requestSha256 };
    // Publish a fully populated, nonempty directory in one rename. A crash
    // cannot expose an ownerless guard. Retired directories are never removed:
    // two reclaimers of the same old token must target the SAME nonempty name,
    // so the loser cannot accidentally rename a replacement owner's guard (ABA).
    const retireGuard = owner => renameSync(guard, guard + '.retired-' + owner.token);
    if (existsSync(guard)) {
      let owner;
      try {
        if (!lstatSync(guard).isDirectory() || lstatSync(guard).isSymbolicLink()) throw new Error('legacy guard');
        owner = JSON.parse(readFileSync(join(guard, 'owner.json'), 'utf8'));
      } catch { return { ticketId, reconciled: false, verified: false, reason: 'reconciliation-guard-owner-unknown' }; }
      if (!/^[0-9a-f-]{36}$/.test(owner.token ?? '') || !Number.isSafeInteger(owner.pid) || owner.pid <= 0
        || Object.keys(binding).some(key => binding[key] !== owner[key]))
        return { ticketId, reconciled: false, verified: false, reason: 'reconciliation-guard-binding-mismatch' };
      try { process.kill(owner.pid, 0); return { ticketId, reconciled: false, verified: false, reason: 'reconciliation-already-running' }; }
      catch (error) { if (error.code !== 'ESRCH') return { ticketId, reconciled: false, verified: false, reason: 'reconciliation-guard-owner-unknown' }; }
      // Native bound Job-empty proof was read above; PID absence alone never
      // clears a verification hold or an unbound/legacy guard.
      try { retireGuard(owner); }
      catch { return { ticketId, reconciled: false, verified: false, reason: 'reconciliation-guard-retirement-raced' }; }
    }
    const guardOwner = { ...binding, token: randomUUID(), pid: process.pid, at: new Date().toISOString() };
    const claim = guard + '.claim-' + guardOwner.token;
    mkdirSync(claim);
    writeFileSync(join(claim, 'owner.json'), JSON.stringify(guardOwner) + '\n', { flag: 'wx' });
    try { renameSync(claim, guard); }
    catch (error) {
      // The unpublished claim is not a lock; leave its owner record as evidence.
      if (existsSync(guard)) return { ticketId, reconciled: false, verified: false, reason: 'reconciliation-already-running' };
      throw error;
    }
    try {
      const path = this.ticketPath(ticketId) + '.lock';
      if (existsSync(path)) {
        const owner = JSON.parse(readFileSync(path, 'utf8'));
        if (!/^[0-9a-f-]{36}$/.test(owner.token ?? '') || !Number.isSafeInteger(owner.pid) || owner.pid <= 0
          || owner.operation !== 'verify' || owner.token !== original.verification.lockToken)
          return { ticketId, reconciled: false, verified: false, reason: 'lock-owner-does-not-match-verification' };
        try { process.kill(owner.pid, 0); return { ticketId, reconciled: false, verified: false, reason: 'verification-owner-still-alive' }; }
        catch (error) { if (error.code !== 'ESRCH') return { ticketId, reconciled: false, verified: false, reason: 'verification-owner-unknown' }; }
        // PID absence only retires a matching lock AFTER native Job-empty proof.
        const retired = resolve(path + '.retired-' + owner.token);
        if (dirname(retired) !== dirname(resolve(path))) throw new Error('retired-lock-path-invalid');
        renameSync(path, retired);
      }
      // The guard, rather than a second durable lock, fences ordinary mutators.
      // Re-read only after claiming it; owner death before/after save is retryable.
      const record = this.readTicket(ticketId);
      if (record.writerPolicy === 1) this.mutationOwners.set(ticketId, { owner: guardOwner,
        ownerPath: join(guard, 'owner.json'), expectedHash: hash(readFileSync(this.ticketPath(ticketId))) });
      if (diagnosisHold(record)) return { ...summary(record, this.recoveryMode), reconciled: false, verified: false, reason: diagnosisHold(record) };
      if (!record.reconciliation?.required && !['running', 'outcome-unknown'].includes(record.verification?.status))
        return { ...summary(record, this.recoveryMode), reconciled: false, verified: false, reason: 'verification-not-awaiting-reconciliation' };
      if (record.verification?.checkId !== original.verification.checkId)
        return { ticketId, reconciled: false, verified: false, reason: 'verification-changed-during-reconciliation' };
      const current = workspaceSnapshot(record.stage?.path ?? record.cwd,
        this.maxAuditFiles, this.maxAuditBytes, this.auditHashFileLimit);
      if (scopeFingerprint(current) !== record.verification.beforeScopeFingerprint)
        return { ...summary(record, this.recoveryMode), reconciled: false, verified: false, reason: 'workspace-changed; inspect-before-reconciliation' };
      if (record.stage) {
        try { this.assertStageSource(record); }
        catch (error) { return { ...summary(record, this.recoveryMode), reconciled: false, verified: false, reason: error.message }; }
      }
      record.verification = { ...record.verification, status: 'aborted', reason: 'explicitly-reconciled; independent-recheck-required',
        processReceipt: { path: receipt.receiptPath, sha256: receipt.receiptSha256, terminalVerified: true,
          activeProcesses: 0, reason: receipt.reason }, endedAt: receipt.endedAt };
      record.reconciliation = { required: false, checkId: record.verification.checkId,
        reason: 'job-empty-confirmed; no-operation-replayed', resolvedAt: new Date().toISOString() };
      record.updatedAt = new Date().toISOString();
      observeProgress(record, 'verification', this.recoveryMode);this.saveTicket(record);
      return { ...summary(record, this.recoveryMode), reconciled: true, verified: false };
    } finally { this.mutationOwners.delete(ticketId);retireGuard(guardOwner); }
  }

  submit(ticketId, signal) {
    signal?.throwIfAborted();
    if (this.#dispatchProfile === 'blind-trial') return { submitted: false, ...this.#blindHold(ticketId) };
    if(this.#rankDelivery)return this.#rankStep('submit',ticketId,signal);
    if (this.busy.has(ticketId)) return { ticketId, submitted: false, reason: 'ticket-still-running' };
    const release = this.acquireTicketLock(ticketId);
    if (!release) return { ...this.locked(ticketId), submitted: false };
    try {
      const held = this.reconciliationHold(ticketId);
      return held ? { ...held, submitted: false } : this.submitLocked(ticketId, signal);
    }
    finally { release(); }
  }
  submitLocked(ticketId, signal) {
    signal?.throwIfAborted();
    const record = this.readTicket(ticketId);
    if (!record) return { ticketId, submitted: false, reason: 'ticket-not-found' };
    if (record.writerPolicy === 1) this.assertMutationOwner(ticketId);
    if (!this.united) return { ticketId, submitted: false, reason: 'united-not-configured' };
    if (this.busy.has(ticketId)) return { ticketId, submitted: false, reason: 'ticket-still-running' };
    return { ticketId, ...this.united.submit(record) };
  }

  promote(ticketId, signal) {
    signal?.throwIfAborted();
    if (this.#dispatchProfile === 'blind-trial') return { promoted: false, ...this.#blindHold(ticketId) };
    if(this.#rankDelivery)return this.#rankStep('promote',ticketId,signal);
    if (this.busy.has(ticketId)) return { ticketId, promoted: false, reason: 'ticket-still-running' };
    const release = this.acquireTicketLock(ticketId);
    if (!release) return { ...this.locked(ticketId), promoted: false };
    try {
      const held = this.reconciliationHold(ticketId);
      return held ? { ...held, promoted: false } : this.promoteLocked(ticketId, signal);
    }
    finally { release(); }
  }
  promoteLocked(ticketId, signal) {
    signal?.throwIfAborted();
    const record = this.readTicket(ticketId);
    if (!record) return { ticketId, promoted: false, reason: 'ticket-not-found' };
    if (record.writerPolicy === 1) this.assertMutationOwner(ticketId);
    if (!record.stage) return { ...summary(record, this.recoveryMode), promoted: false, reason: 'ticket-is-not-staged' };
    if (this.busy.has(ticketId)) return { ...summary(record, this.recoveryMode), promoted: false, reason: 'ticket-still-running' };
    if (record.status === 'promoted') return { ...summary(record, this.recoveryMode), promoted: false, reason: 'already-promoted' };
    if (record.status !== 'needs-verification' || record.scopeAudit !== 'passed'
      || record.verification?.status !== 'target-files-and-test-passed'
      || !record.verification.stageScopeFingerprint)
      return { ...summary(record, this.recoveryMode), promoted: false, reason: 'verified-stage-required' };

    const last = artifactAttempt(record);
    if (record.artifactPolicy !== 1) return { ...summary(record, this.recoveryMode), promoted: false, reason: 'cumulative-verification-required' };
    const artifact = record.verification.artifact;
    const recheckHandoff=()=>{if(handoff.marked(record)||this.#handoff)handoff.requireQualification(this,this.#handoff,record);};
    let sourceBefore;
    if (!last) return { ...summary(record, this.recoveryMode), promoted: false, reason: 'verified-artifact-reference-required' };
    try {
      recheckHandoff();
      this.assertStageSource(record);
      sourceBefore = workspaceSnapshot(record.cwd, this.maxAuditFiles, this.maxAuditBytes, this.auditHashFileLimit, true);
      if (scopeFingerprint(sourceBefore) !== record.stage.sourceFingerprint) throw new Error('source-workspace-changed');
      const stageNow = workspaceSnapshot(record.stage.path, this.maxAuditFiles,
        this.maxAuditBytes, this.auditHashFileLimit);
      if (scopeFingerprint(stageNow) !== record.verification.stageScopeFingerprint)
        throw new Error('stage-changed-after-verification');
      const targets = snapshot(record.stage.path, record.files);
      if (record.files.some(file => targets[file] !== last.after[file]))
        throw new Error('stage-target-changed-after-verification');
      if (!artifact.files.length) throw new Error('no-expected-file-change-observed');
      assertTargetPaths(record.cwd, artifact.files);
      if (artifact.files.some(file => targets[file] === null))
        throw new Error('stage-target-missing');
    } catch (error) {
      return { ...summary(record, this.recoveryMode), promoted: false, reason: error.message };
    }

    const backupDir = join(this.stateDir, 'rollback', ticketId);
    if (existsSync(backupDir))
      return { ...summary(record, this.recoveryMode), promoted: false, reason: 'rollback-directory-already-exists' };
    const changed = artifact.files;
    const applied = [], attempted = [], createdDirectories = [...new Set(changed.flatMap(file => {
      const parents = []; let path = dirname(resolve(record.cwd, file));
      while (path !== record.cwd && inside(record.cwd, path)) {
        if (!existsSync(path)) parents.push(relative(record.cwd, path).split(sep).join('/'));
        path = dirname(path);
      }
      return parents;
    }))].sort((a, b) => b.split('/').length - a.split('/').length);
    try {
      mkdirSync(join(backupDir, 'files'), { recursive: true });
      for (const file of changed) {
        signal?.throwIfAborted();
        if (record.writerPolicy === 1) this.assertMutationOwner(ticketId);
        const source = resolve(record.cwd, file);
        if (record.stage.sourceTargets[file] !== null) {
          const backup = resolve(backupDir, 'files', file);
          mkdirSync(dirname(backup), { recursive: true });
          copyFileSync(source, backup);
          if (fileHash(backup) !== record.stage.sourceTargets[file])
            throw new Error('rollback-copy-mismatch: ' + file);
        }
      }
      atomicJson(join(backupDir, 'manifest.json'), {
        ticketId, source: record.cwd, stage: record.stage.path, head: record.stage.head,
        ...(record.writerPolicy === 1 ? { writer: writerBinding(record) } : {}),
        checkId: record.verification.checkId, artifact, createdDirectories,
        files: changed.map(file => ({ file, originalSha256: record.stage.sourceTargets[file],
          promotedSha256: last.after[file] })), createdAt: new Date().toISOString(),
      });
      for (const file of changed) {
        signal?.throwIfAborted();
        assertTargetPaths(record.cwd, [file]);
        if (fileHash(resolve(record.cwd, file)) !== record.stage.sourceTargets[file])
          throw new Error('source-target-changed-during-promotion: ' + file);
        attempted.push(file); // A throw after rename must still trigger a hash-checked restore.
        copyAtomically(resolve(record.stage.path, file), resolve(record.cwd, file));
        applied.push(file);
        if (fileHash(resolve(record.cwd, file)) !== last.after[file])
          throw new Error('promoted-copy-mismatch: ' + file);
      }
      const promotedTargets = snapshot(record.cwd, record.files);
      if (record.files.some(file => promotedTargets[file] !== artifact.targets[file]))
        throw new Error('promotion-complete-target-mismatch');
      const sourceAfter = workspaceSnapshot(record.cwd, this.maxAuditFiles, this.maxAuditBytes,
        this.auditHashFileLimit, true);
      const sourceAllowed = allowedPaths(record.cwd, changed);
      if (scopeChanges(sourceBefore, sourceAfter).some(file => !sourceAllowed.has(file)))
        throw new Error('source-scope-changed-during-promotion');
      recheckHandoff(); // Revisions during the copy enter the existing rollback path.
      record.status = 'promoted';
      record.promotion = { status: 'promoted', attemptId: last.attemptId, checkId: record.verification.checkId,
        ...(record.writerPolicy === 1 ? { writer: writerBinding(record) } : {}), artifact, files: changed, backupDir, sourceScopeFingerprint: scopeFingerprint(sourceAfter),
        promotedAt: new Date().toISOString() };
      record.updatedAt = new Date().toISOString();
      this.saveTicket(record);
      return { ...summary(record, this.recoveryMode), promoted: true };
    } catch (error) {
      const restoreErrors = [], restored = [];
      for (const file of [...attempted].reverse()) {
        try {
          assertTargetPaths(record.cwd, [file]);
          const target = resolve(record.cwd, file);
          // Never overwrite a third party's later edit during failure recovery.
          const original = record.stage.sourceTargets[file], actual = fileHash(target);
          if (actual !== original) {
            if (actual !== artifact.targets[file]) throw new Error('rollback-target-changed');
            if (original === null) rmSync(target, { force: true });
            else {
              const backup = resolve(backupDir, 'files', file);
              if (fileHash(backup) !== original) throw new Error('rollback-backup-changed');
              copyAtomically(backup, target);
            }
          }
          if (fileHash(target) !== original) throw new Error('rollback-restore-mismatch');
          restored.push(file);
        } catch (failure) { restoreErrors.push(file + ': ' + failure.message); }
      }
      for (const dir of createdDirectories) {
        try {
          assertTargetPaths(record.cwd, [dir]);
          const path = resolve(record.cwd, dir);
          if (existsSync(path)) rmdirSync(path); // Empty only; never recursively remove external data.
        } catch (failure) { restoreErrors.push(dir + ': ' + failure.message); }
      }
      record.status = restoreErrors.length ? 'promotion-partial' : 'promotion-failed';
      record.promotion = { status: record.status, attemptId: last.attemptId, checkId: record.verification.checkId,
        artifact, files: changed, attempted, applied, restored, createdDirectories, backupDir, reason: error.message, restoreErrors };
      record.activeArtifactAttemptId = null;
      record.updatedAt = new Date().toISOString();
      this.saveTicket(record);
      return { ...summary(record, this.recoveryMode), promoted: false, reason: error.message };
    }
  }
}











