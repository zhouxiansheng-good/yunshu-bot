/** Runs inside an atomically assigned, non-breakaway Windows Job. No task dispatch. */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createLedger } from './vendor/dsh-codex-peer/lib/ledger.js';
import { runPeerRequest } from './vendor/dsh-codex-peer/lib/execute.js';
import { runClaudeRequest } from './claude-runner.mjs';
import { assertWriterLaunch, assertFreshImplementation } from './writer-authority.mjs';
import { removalServerArgs } from './scoped-removals.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = readFileSync(process.argv[2]);
if (digest(bytes) !== process.argv[3] || digest(readFileSync(fileURLToPath(import.meta.url))) !== process.argv[4])
  throw new Error('writer-input-or-worker-changed-before-transport');
const input = JSON.parse(bytes.toString('utf8'));
if (input.schema !== 1 || !['codex', 'claude'].includes(input.identity?.provider)) throw new Error('invalid-writer-input');
assertWriterLaunch(input.stateDir, input.identity);
assertFreshImplementation(input);
let response = null, error = null;
try {
  if(input.identity.handoffBasis!==undefined){
    // Detect replacements between ticket publication and actual worker start.
    // The existing sandbox still controls writing after process launch.
    const {workspaceSnapshot,scopeFingerprint,unaliasedWriterTargets}=await import('./coordinator.mjs');
    const {directoryIdentity}=await import('./scaffold-scope.mjs');
    const {cwd,scopeHash}=input.identity;
    const {rootIdentity,maxFiles,maxBytes,hashLimit}=input.config.writerHandoffWorkspace??{};
    if(!rootIdentity||!Number.isSafeInteger(hashLimit)||!unaliasedWriterTargets(cwd,input.identity.files)||
      directoryIdentity(cwd,'.')!==rootIdentity||
      scopeFingerprint(workspaceSnapshot(cwd,maxFiles,maxBytes,hashLimit))!==scopeHash||
      directoryIdentity(cwd,'.')!==rootIdentity)
      throw Error('writer-handoff-workspace-changed-before-launch');
  }
  if (input.request.removals) {
    if (input.identity.provider!=='codex' || input.request.sandbox!=='workspace-write') throw Error('删除工具仅可在 Codex 写入阶段使用。');
    const manifestPath=join(dirname(process.argv[2]),'removals.json');
    const manifest=JSON.stringify(input.request.removals);
    writeFileSync(manifestPath,manifest,{flag:'wx'});
    const backend=input.config.extraArgs?.findLast(value=>/^windows\.sandbox=/u.test(value));
    if(process.platform==='win32' && !backend) throw Error('删除工具未绑定 Windows 工作区沙箱。');
    const args=removalServerArgs({codex:input.config.codexPath,manifestPath,sha:digest(manifest),backend});
    const options={command:process.execPath,args,cwd:input.identity.cwd,
      env:{ELECTRON_RUN_AS_NODE:'1',...(input.config.codexHome?{CODEX_HOME:input.config.codexHome}:{})}};
    const prefix='mcp_servers.yunshu_files.';
    input.config.extraArgs=[...(input.config.extraArgs??[]),
      '-c',prefix+'command='+JSON.stringify(options.command),'-c',prefix+'args='+JSON.stringify(args),
      '-c',prefix+'cwd='+JSON.stringify(options.cwd),
      // The host admitted this exact ticket scope before dispatch. The one
      // no-argument action uses its frozen manifest and the native sandbox.
      '-c',prefix+'enabled_tools=["remove_planned_entries"]',
      '-c',prefix+'tools.remove_planned_entries.approval_mode="approve"',
      ...Object.entries(options.env).flatMap(([key,value])=>['-c',prefix+'env.'+key+'='+JSON.stringify(value)])];
  }
  response = input.config?.transport==='responses-scoped-v1'
    ? await (await import('./fresh-executor.mjs')).executeFreshWriter(input)
    : input.identity.provider === 'codex'
    ? await runPeerRequest({ config: input.config, ledger: createLedger({ dir: input.config.stateDir }) }, input.request, {})
    : await runClaudeRequest(input.config, input.request);
} catch (failure) { error = input.config?.transport==='responses-scoped-v1'
  ? 'fresh-worker-failed-before-settled-result' : failure?.message ?? String(failure); }
// Only settled JSON goes to stdout. Native output remains in the existing peer
// artifacts; its descendants are still inside the outer Job after root exit.
process.stdout.write(JSON.stringify({ schema: 1, identity: input.identity,
  response: response?.kind === 'run' ? { kind: 'run', outcome: response.outcome } : null, error }) + '\n');
