import { defineTool } from '@deepseek-ai/dsh-tools';
import { featureTool } from './policy.mjs';
import { requireWorkspaceWrite } from '../workspace-permission.mjs';
import { createSkillInstaller } from './skill-installer.mjs';
import { managePlugin, pluginManagementParameters } from './plugin-management.mjs';
import { dirname } from 'node:path';

export function installationUserTurn(session, runId) {
  if (!session || session.header?.origin==='subagent') return false;
  for (let seq=session.seq-1;seq>=0;seq--) {
    if (!session.isOwnSeq(seq)) continue;
    const event=session.eventAt(seq);
    if (event?.type==='turn/end') break;
    if (event?.type!=='user/message') continue;
    const source=event.data.source;
    if (source?.kind==='user') return !source.rpcId?.startsWith('ys-task:');
    // This notice is emitted by a user's board action, and is bound to one ticket.
    if (source?.kind==='yunshu-task-board') return !!runId && source.runId===runId;
    // Runtime, memory, persona and deferred contexts are also own user/message
    // events. They carry context, never authority; keep looking in this turn.
  }
  return false;
}
const output={schema:{type:'json'},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]};
const validName=name=>typeof name==='string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name) && name.length<=64;
function failureReason(error) {
  const text=String(error?.message??error);
  return /Bearer\s|\bsk-|(?:token|secret|api.?key)\s*[:=]/iu.test(text)
    ? '安装未完成，请核对安装来源、同名文件和目标目录权限。' : text.slice(0,400);
}
function projectWrite(ctx,exec,scope,target) {
  if(scope==='project') requireWorkspaceWrite(ctx,exec,dirname(dirname(dirname(dirname(target)))));
}

export function registerInstallationManagement(ctx) {
  featureTool(ctx,defineTool({
    name:'yunshu_skill_manage',
    description:'Install an already reviewed workspace SKILL.md into the current user or project skill catalog; list/inspect existing skills or roll back this ticket installation. For generated skills use the approved runId and workspace-relative path from the original ticket. User scope is global DSH skills; project scope is this project only. Installation is a host operation and must not be added to writer paths or sent through another planning/rework ticket. The user request to generate and install authorizes this same-ticket step; do not ask for a second fixed confirmation phrase. Repeating the same install is idempotent. A different existing version requires expectedInstalledSha256 obtained by inspect. A rollback uses only installationId stored on the original runId. Report discovered=false as pending discovery, never as ready. Inspect reports the selected disk copy and the effective catalog path separately. Its SHA-256 is a disk observation, not evidence of SOP use by a worker.',
    parameters:{
      action:{type:'string',enum:['list','inspect','install','rollback'],required:true},
      runId:{type:'string',description:'Original ticket with approved delivery. Required for install and rollback.'},
      path:{type:'string',description:'Workspace-relative reviewed SKILL.md from this runId. Required for install.'},
      name:{type:'string',description:'Exact skill name in frontmatter, required except for list.'},
      scope:{type:'string',enum:['user','project'],description:'Required for install; use the scope requested by the user.'},
      reviewSection:{type:'string',description:'Optional exact level-two heading to preview with inspect and project scope. Reads only this project’s active skill copy and does not select it for a ticket or authorize any operation.'},
      expectedInstalledSha256:{type:'string',description:'For an authorized upgrade, SHA-256 of the current installed version returned by inspect. Do not overwrite a changed version blindly.'},
      installationId:{type:'string',description:'Original installationId from the ticket, required for rollback.'},
    },output,
    execute:async(args,exec)=>{
      exec.signal.throwIfAborted();
      if(args.reviewSection!==undefined&&(args.action!=='inspect'||args.scope!=='project'))
        throw Error('审核选段只支持查看当前项目技能。');
      const agent=exec.agent,cwd=agent?.session?.header?.cwd,catalog=ctx.get('skills');
      if (!catalog) throw Error('宿主技能目录尚未加载。');
      const view={cwd,scope:agent,signal:exec.signal};
      if (args.action==='list') return {skills:await catalog.list(view)};
      if (!validName(args.name)) throw Error('请指定准确的英文小写技能名。');
      if (args.action==='inspect') return createSkillInstaller({catalog}).inspect({name:args.name,scope:args.scope,cwd,agent,signal:exec.signal,reviewSection:args.reviewSection});
      const {createHash}=await import('node:crypto');
      const {readFile}=await import('node:fs/promises');
      if (!installationUserTurn(agent?.session,args.runId)) throw Error('本回合未找到主用户消息或这张原票的接续请求。不要改路径、绕过安装工具或重复派单；请核对原会话事件。');
      const united=ctx.get('yunshuUnited');
      if (!united?.installationSourceFromChat || !united?.recordInstallationFromChat) throw Error('原工单安装回执服务尚未加载。');
      const installer=createSkillInstaller({catalog:{
        get:(name,options)=>catalog.get(name,{...view,...options,scope:agent}),
        invalidate:path=>ctx.emit('fs/observed',{displayPath:path},undefined,{name:'write'}),
      }});
      if (args.action==='rollback') {
        const prior=await united.installationReceiptFromChat(agent,{runId:args.runId,installationId:args.installationId},exec.signal);
        if (prior.kind!=='skill' || prior.name!==args.name) throw Error('回退回执与技能名不符。');
        projectWrite(ctx,exec,prior.scope,prior.target);
        // A prepared intent may have been committed before the caller lost its final receipt.
        if(prior.status==='prepared') {
          const actual=createHash('sha256').update(await readFile(prior.target)).digest('hex');
          if(actual!==prior.targetSha256) throw Error('此安装尚未提交，或安装后的文件已变化。');
          prior.status='installed';
        }
        const result=await installer.restore({receipt:prior,cwd,signal:exec.signal});
        const recorded=await united.recordInstallationFromChat(agent,{runId:prior.runId,reviewId:prior.reviewId,
          relativePath:prior.relativePath,kind:'skill',name:prior.name,scope:prior.scope,
          sourceSha256:prior.sourceSha256,targetSha256:result.targetSha256,target:result.target,
          status:'rolled_back',discovered:result.discovered===true,backup:prior.backup},exec.signal);
        return {...result,...recorded,unchanged:result.unchanged===true,receiptUnchanged:recorded.unchanged===true};
      }
      if (!['user','project'].includes(args.scope)) throw Error('安装需要指定 user 或 project 范围。');
      const source=await united.installationSourceFromChat(agent,{runId:args.runId,path:args.path},exec.signal);
      const input={name:args.name,scope:args.scope,cwd,source,signal:exec.signal,
        expectedInstalledSha256:args.expectedInstalledSha256};
      const target=await installer.target(input);
      projectWrite(ctx,exec,args.scope,target);
      const original={runId:source.runId,reviewId:source.reviewId,relativePath:source.relativePath,
        kind:'skill',name:args.name,scope:args.scope,sourceSha256:source.sha256,target};
      // The ledger supplies the trusted previous receipt, never model-supplied backups.
      if (united.installationReceiptFromChat) {
        const old=await united.installationReceiptFromChat(agent,{runId:source.runId,name:args.name,scope:args.scope,target},exec.signal);
        if (old) input.previousReceipt=old;
      }
      input.beforeCommit=receipt=>united.recordInstallationFromChat(agent,{...original,status:'prepared',
        targetSha256:receipt.targetSha256,discovered:false,backup:receipt.backup??null},exec.signal);
      let result;
      try { result=await installer.install(input); }
      catch(error) {
        const reason=failureReason(error);
        let recorded;
        // Keep any prepared intent intact: it may carry a committed upgrade's rollback binding.
        const prior=await united.installationReceiptFromChat(agent,{runId:source.runId,name:args.name,scope:args.scope,target},undefined).catch(()=>null);
        if(prior?.status!=='prepared') {
          try {recorded=await united.recordInstallationFromChat(agent,{...original,status:'failed',
            targetSha256:null,discovered:false,backup:input.previousReceipt?.backup??null},undefined);} catch {}
        } else recorded=prior;
        return {...original,...(recorded??{}),status:'failed',reason,recordedStatus:recorded?.status??null,
          receiptRecorded:!!recorded,nextAction:'retry_installation'};
      }
      const recorded=await united.recordInstallationFromChat(agent,{...original,status:'installed',
        targetSha256:result.targetSha256,discovered:result.discovered===true,backup:result.backup??null,
        unchanged:result.unchanged===true},undefined);
      return {...result,...recorded,unchanged:result.unchanged===true,receiptUnchanged:recorded.unchanged===true,
        nextAction:result.discovered?'report_to_user':'check_discovery'};
    }
  }),()=>Boolean(ctx.get('skills') && ctx.get('yunshuUnited')?.installationSourceFromChat));

  featureTool(ctx,defineTool({
    name:'yunshu_plugin_manage',
    description:'Manage DSH plugins directly through the host package manager: list, inspect, install, update, enable, disable, remove or cancel. This does not require a coding ticket. Use the exact package/version or a local workspace bundle requested by the user, and requestId to avoid duplicate operations. Preserve the host permission and build-script approvals. A generated bundle must be developed and reviewed in its workspace first. Never give the user PowerShell as the normal installation step. application=restart-required means installed but awaiting activation; do not call that active. In run_code allow timeoutMs:7200000 for installation or update.',
    timeoutMs:7200000,parameters:pluginManagementParameters,output,
    execute:(args,exec)=>{
      if (!args.action?.startsWith('list') && args.action!=='inspect' && !installationUserTurn(exec.agent?.session))
        throw Error('插件安装与维护需要当前主聊天中的用户指令。');
      return managePlugin(ctx,args,exec);
    }
  }),()=>Boolean(ctx.get('pluginManager')));
}
