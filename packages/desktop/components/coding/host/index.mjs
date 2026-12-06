import { featureTool } from '../../system/policy.mjs';
import { workerAdapter } from '../../system/worker-profiles.mjs';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { ToolExecutionPipeline,executeToolBatch } from '@deepseek-ai/dsh-tools/pipeline';
import { createHash,randomUUID } from 'node:crypto';
import { existsSync,readFileSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { CodingCoordinator,workspaceSnapshot,scopeFingerprint } from '../coordinator.mjs';
import { readVerificationReceipt } from '../verification-process.mjs';
import { installRoleTransport } from '../role-transport.mjs';
import { interruptedObservations,nativeWriterReadback } from '../interrupted-observations.mjs';
import { requireWorkspaceWrite } from '../workspace-permission.mjs';
import { projectReviewTool } from '../project-review.mjs';
import { dshHomePath } from '@deepseek-ai/dsh-home-paths';
import { ProviderResilienceSupervisor } from '../provider-resilience.mjs';

const output = {
  schema: { type: 'json' },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
};

export function publicCodingStatus(snapshot) {
  function project(rows) {
    if(!rows)return rows;
    return Object.fromEntries(Object.entries(rows).map(([id,row])=>[id,
      row?.ready===true ? {...row,state:'unverified',ready:false,canAttempt:true}:row]));
  }
  const result={...snapshot,providers:project(snapshot.providers)};
  if(snapshot.workers)result.workers=project(snapshot.workers);
  // The coordinator uses static readiness to admit attempts. The tool also
  // returns watchdog snapshots of those same admission checks.
  const {resilience}=snapshot;
  if(resilience){
    const watchdog={...resilience,providers:project(resilience.providers)};
    if(resilience.roles)watchdog.roles=Object.fromEntries(Object.entries(resilience.roles).map(([id,role])=>
      [id,role?.providers?{...role,providers:project(role.providers)}:role]));
    if(resilience.escalation?.providers)watchdog.escalation={...resilience.escalation,providers:project(resilience.escalation.providers)};
    result.resilience=watchdog;
  }
  return result;
}

export default class YunshuCodingTools {
  static inject = ['tools','yunshuControl'];

  constructor(ctx, config = {}) {
    this.coordinator = new CodingCoordinator({ ...config, sharedRulesRequired: config.sharedRulesRequired ?? true,
      sharedRulesProvider: config.sharedRulesProvider ?? (() => {
        const persona = ctx.get('yunshuPersona');
        return persona?.controlsContext === true ? persona.sharedRulesSnapshot?.() ?? null : null;
      }) });
    this.coordinator.memberDecisions = cwd => ctx.get('yunshuMemory')?.decisionsForMembers?.(cwd) ?? null;
    const control = ctx.get('yunshuControl');
    this.coordinator.directory=control.directory;
    const resilience = new ProviderResilienceSupervisor({
      file:dshHomePath('plugins','yunshu','provider-resilience.json'),
      status:probe=>({providers:this.coordinator.status(probe).workers}),
      repair:async ({provider})=>{
        const before=await control.channelSelfHeal?.runOnce({trigger:'provider'});
        return {repaired:before?.repairs?.some(r=>r.status==='repaired')===true,action:'check-connection'};
      },
      notify:async escalation=>{
        await control.notices?.observe?.([{sessionId:'yunshu-system',ticketId:'provider-resilience',
          title:'执行器自动修复失败',stage:'全部备用均不可用',detail:'角色 '+escalation.roles.join('、')+' 的候选成员均未恢复，已保留现场。',tone:'waiting'}]);
      },
      roleProviders:()=>Object.fromEntries(['plan','execute','review'].map(role=>[role,this.coordinator.roleCandidates(role)])),
    });
    this.coordinator.resilience=resilience;
    const observeFailure=event=>{
      try{control.observeChannelFailure?.(event);}catch{}
      void resilience.observeFailure(event);
    };
    this.coordinator.onChannelNetworkFailure=observeFailure;
    resilience.start();
    const transport = installRoleTransport(ctx,this.coordinator);
    const goalChecks=new Map(),pipeline=new ToolExecutionPipeline(ctx);
    const fileHash=file=>existsSync(file)?createHash('sha256').update(readFileSync(file)).digest('hex'):null;
    const goalDeliveryStatus=(ticketId,cwd,delivery)=>{
      const record=this.coordinator.readTicket('role-'+ticketId),verification=record?.verification;
      const base={configured:Boolean(record?.checkProgram),verified:false,evidenceRefs:[]};
      if(!record||resolve(record.cwd)!==resolve(cwd))return {...base,reason:'NATIVE_TICKET_BINDING_MISMATCH'};
      if(!record.checkProgram)return {...base,reason:'INDEPENDENT_CHECK_NOT_CONFIGURED'};
      if(record.scopeAudit!=='passed'||verification?.status!=='target-files-and-test-passed')return {...base,reason:'INDEPENDENT_CHECK_NOT_PASSED'};
      try {
        const receipt=readVerificationReceipt(this.coordinator.stateDir,verification.container);
        if(receipt.reason!=='completed'||receipt.rootExitCode!==0||receipt.receiptSha256!==verification.processReceipt?.sha256)
          return {...base,reason:'INDEPENDENT_RECEIPT_UNCONFIRMED'};
        if(!delivery.files.every(file=>verification.observedTargets?.[file.path]===file.sha256&&fileHash(join(record.cwd,file.path))===file.sha256))
          return {...base,reason:'DELIVERY_CHANGED_AFTER_VERIFICATION'};
        const scope=workspaceSnapshot(record.stage?.path??record.cwd,this.coordinator.maxAuditFiles,this.coordinator.maxAuditBytes,this.coordinator.auditHashFileLimit);
        if(scopeFingerprint(scope)!==verification.beforeScopeFingerprint)return {...base,reason:'SCOPE_CHANGED_AFTER_VERIFICATION'};
        return {...base,verified:true,reason:null,evidenceRefs:[{uri:receipt.receiptPath,sha256:receipt.receiptSha256}]};
      } catch {return {...base,reason:'INDEPENDENT_RECEIPT_UNCONFIRMED'};}
    };
    const workers={...transport,nativeWriterReadback:(...args)=>nativeWriterReadback(this.coordinator,...args)!==null,interruptedObservations:(...args)=>interruptedObservations(this.coordinator,...args),
      readReviewSop:async(agent,projectRoot,selection,signal)=>{
        const {readProjectReviewSop}=await import('../../system/skill-installer.mjs');
        return readProjectReviewSop(ctx,agent,projectRoot,selection,signal);
      },
      authorizedChannel:exec=>transport.authorizedChannel?.(exec)===true||Boolean(exec.name==='yunshu_code_verify'&&
        goalChecks.get(exec.callId)?.agent===exec.agent&&goalChecks.get(exec.callId)?.ticketId===exec.arguments?.ticketId),
      goalDeliveryStatus,
      verifyGoalDelivery:async(agent,input,signal)=>{
        signal?.throwIfAborted();input.goalAdmission.validate();
        const nativeId='role-'+input.ticketId,record=this.coordinator.readTicket(nativeId);
        if(!record?.checkProgram)return {configured:false,verified:false,reason:'INDEPENDENT_CHECK_NOT_CONFIGURED',evidenceRefs:[]};
        const context={agent,modelSelection:agent.model.current(),signal},id=randomUUID();let toolSet;
        try {
          toolSet=await ctx.tools.resolve(context);
          goalChecks.set(id,{agent,ticketId:nativeId,validate:input.goalAdmission.validate});
          const {results}=await executeToolBatch({agent,toolSet,signal,calls:[{type:'tool-call',id,
            name:'yunshu_code_verify',arguments:JSON.stringify({ticketId:nativeId})}]},pipeline,()=>1);
          const result=results.find(row=>row.callId===id)?.result;
          if(!result||result.isError)throw Error('独立核验未获宿主执行回执。');
          signal?.throwIfAborted();input.goalAdmission.validate();
          return goalDeliveryStatus(input.ticketId,agent.session.header.cwd,input.delivery);
        } finally {goalChecks.delete(id);toolSet?.dispose();}
      },
      roleActivity:id=>{
        const current=this.coordinator.activeRoles?.get(id);
        return current?{role:current.role,name:current.name}:null;
      },
      primaryRoleMember:role=>{
        if(!['plan','execute','review'].includes(role))return null;
        const member=this.coordinator.roleWorkers(role)[0];
        return member?{provider:member.provider,adapter:workerAdapter(member)}:null;
      },
      rolePresentation:()=>{
        // One snapshot per board read, not one disk lookup per historical card.
        const roleNames={},roleFaults={};
        for(const role of ['plan','execute','review']){
          const member=this.coordinator.roleWorkers(role)[0];
          roleNames[role]=member?.name??'未分配';
          if(control.directory?.memberFault?.(member))roleFaults[role]=true;
        }
        return id=>{
          const active=this.coordinator.activeRoles?.get(id);
          if(!active)return {roleNames,roleFaults};
          const faults={...roleFaults};delete faults[active.role];
          return {roleNames:{...roleNames,[active.role]:active.name},roleFaults:faults};
        };
      },
      explain:e=>control.explain(e),run:(agent,stage,task,signal)=>transport.run(agent,stage,task,signal)};
    control.taskWorkers = workers;
    ctx.effect(()=>()=>{ if (control.taskWorkers===workers) control.taskWorkers=null; void resilience.stop(); });
    featureTool(ctx,defineTool({
      name: 'yunshu_code_status',
      description: 'Read Codex and Claude Code connection settings or an existing coding ticket. Configured relays without a real request are unverified, even if canAttempt is true. No network or model call. For status-only requests, report this result and finish instead of scanning configs or running CLIs. Probe is on unless explicitly false. Ticket recovery is observation-only, not automatic diagnosis or a fresh-context runner; unresolved checks require reconciliation.',
      parameters: { ticketId: { type: 'string' }, probe: { type: 'boolean' } }, output,
      execute: async ({ ticketId, probe }, exec) => {
        exec.signal?.throwIfAborted();
        return ticketId ? this.coordinator.ticketStatus(ticketId) : publicCodingStatus(this.coordinator.status(probe !== false));
      },
    }));
    featureTool(ctx,defineTool({
      name: 'yunshu_code_dispatch',
      description: 'Delegate one bounded coding task to Codex or Claude Code through their configured relays. Default provider is codex. On the explicitly configured rank-list-v1 offline host use the exact catalog ticket, cwd, United IDs, goal, acceptance, expectedFiles and deliverable=rank-list-v1, without provider overrides. On an enrolled handoff-wasi-v1 isolated host use the original ticket and public assignment without checkProgram/checkArgs. git-worktree stages in a clean Git worktree; tokenBudget, when set, gates later runs.',
      timeoutMs: this.coordinator.peer.config.runTimeoutMs + 30000,
      parameters: {
        ticketId: { type: 'string', required: true },
        provider: { type: 'string' }, cwd: { type: 'string' },
        goal: { type: 'string', required: true },
        deliverable: { type: 'string', required: true },
        expectedFiles: { type: 'array', items: { type: 'string' }, required: true },
        acceptance: { type: 'string', required: true },
        workspaceMode: { type: 'string' },
        tokenBudget: { type: 'number' },
        checkProgram: { type: 'string' },
        checkArgs: { type: 'array', items: { type: 'string' } },
        unitedRunId: { type: 'string' }, unitedMessageId: { type: 'string' },
        resume: { type: 'boolean' },
        attemptId: { type: 'string' }, followup: { type: 'string' },
      }, output,
      execute: (args, exec) => {
        requireWorkspaceWrite(ctx, exec, args.cwd);
        return this.coordinator.dispatch(args, exec);
      },
    }));
    featureTool(ctx,defineTool({
      name: 'yunshu_code_verify',
      description: 'Independently recheck expected file hashes, audit the workspace scope, and run the ticket test command without a shell. Windows 10+ uses a native Job for local CreateProcess descendants; no external broker/network side-effect guarantee. Native empty-Job proof is required to settle. Missing evidence stays held. reconcile=true only reads bound receipts and audits unchanged scope; never runs a command, grants a pass, or replays an operation.',
      timeoutMs: this.coordinator.checkTimeoutMs + 60000,
      parameters: { ticketId: { type: 'string', required: true }, reconcile: { type: 'boolean' } }, output,
      execute: ({ ticketId, reconcile }, exec) => {
        goalChecks.get(exec.callId)?.validate();
        return reconcile === true?this.coordinator.reconcileVerification(ticketId, exec.signal):this.coordinator.verify(ticketId, exec.signal);
      },
    }));
    featureTool(ctx,defineTool({
      name: 'yunshu_code_promote',
      description: 'Explicitly copy only verified changed files from a staged Git worktree into its unchanged source checkout. Keeps original file copies and a manifest in the rollback directory. Never runs automatically. The rank-list-v1 offline host promotes only the two graded text files and retains their preimages.',
      parameters: { ticketId: { type: 'string', required: true } }, output,
      execute: async ({ ticketId }, exec) => this.coordinator.promote(ticketId, exec.signal),
    }));
    featureTool(ctx,defineTool({
      name: 'yunshu_code_submit',
      description: 'After verified Git promotion, submit one finding to the linked manual United builder task through its authoritative CLI. No model call; repeat is idempotent.',
      parameters: { ticketId: { type: 'string', required: true } }, output,
      execute: ({ ticketId }, exec) => this.coordinator.submit(ticketId, exec.signal),
    }));
    featureTool(ctx,defineTool({
      name: 'yunshu_code_cancel',
      description: 'Request cancellation of an active coding run or independent verification Job. Its settled status must be checked afterward.',
      parameters: { ticketId: { type: 'string', required: true } }, output,
      execute: async ({ ticketId }, exec) => {
        exec.signal?.throwIfAborted();
        return this.coordinator.cancel(ticketId);
      },
    }));
    // Capture only server-side read settings, never the coordinator/execution methods.
    const reviewConfig = structuredClone({ allowedRoots: config.allowedRoots ?? [], limits: config.projectReviewLimits,
      stateDir: this.coordinator.stateDir, unitedRoot: this.coordinator.united?.root,
      maxRunsPerTicket: this.coordinator.maxRunsPerTicket, taskLimits: config.projectReviewTaskLimits, projectReviewSourceKind: config.projectReviewSourceKind });
    featureTool(ctx,defineTool({
      name: 'yunshu_project_review',
      description: 'Read-only project-method routing and evidence checks, not a dispatch gate. Known ticket: pass only ticketId to read bounded original ledger facts and route in one call. No arguments: protocol only, no task facts; then follow with ticketId or requestJson action=route/review. For analysis, read-source returns one cited untrusted line from this ticket’s dated workspace archive without requiring a prefilled conclusion. An optional research comparison checks one line of an already archived local source against existing plan options; it never opens the cited URL or decides for the owner. Do not mix ticketId and requestJson. Not native receipt or live workspace re-verification. No preflight/enforce. No writes, network, model or command execution. Skip for status-only and clear routine work.',
      parameters: { ticketId: { type: 'string' }, requestJson: { type: 'string' } }, output,
      execute: async (args, exec) => {
        exec.signal?.throwIfAborted();
        return projectReviewTool(args, { ...reviewConfig, callerWorkspace: exec.agent?.session?.header?.cwd }, exec.signal);
      },
    }));
  }
}
