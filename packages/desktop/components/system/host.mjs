import { prepareWorker } from './worker-profiles.mjs';
import { workerModelCatalog } from './worker-models.mjs';
import { registerTaskPlan } from './task-tool.mjs';
import { z } from 'zod';
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { createDeveloperMessage } from '@deepseek-ai/dsh-llm';
import { dataError, registerRemote, requireOwner } from '../host-rpc.mjs';
import { labels, preferences, enabled, changePreference, featureTool, toolFeature, onChange } from './policy.mjs';
import { PetLink } from './pet-link.mjs';
import { controlSpec } from './wire.mjs';
import {NARRATE,registerNarration} from './local-narration.mjs';
import {requireWorkspaceWrite} from '../workspace-permission.mjs';
import {registerLocalMux} from './local-media-mux.mjs';
import { ExtensionRegistry } from './extensions.mjs';
import { ChannelDirectory } from './channel-directory.mjs';
import { registerChannelManagement } from './channel-tool.mjs';
import { ImageChannels } from './image-channels.mjs';
import { workflowReason } from './channel-status.mjs';
import { registerInstallationManagement } from './installation-tool.mjs';
import { managePlugin } from './plugin-management.mjs';
import { dshHomePath } from '@deepseek-ai/dsh-home-paths';
import { ProactiveNotices } from './proactive-notices.mjs';
import { registerNoticeManagement } from './notice-tool.mjs';
import { registerGoalManagement } from './goal-tool.mjs';
import { createMaintenanceService } from './maintenance-service.mjs';
import { registerMaintenanceManagement } from './maintenance-tool.mjs';
import { maintenanceInventory } from './maintenance-inventory.mjs';
import { ExternalDelivery } from './external-delivery.mjs';
import { registerExternalDelivery } from './external-tool.mjs';
import { createBuiltinMaintenanceRepairers } from './maintenance-repairers.mjs';
import { transportSignal, notifySignal } from './channel-failure-signal.mjs';
import { ChannelSelfHealer } from './channel-self-heal.mjs';
import { desktopChannelProxySources } from './channel-proxy-sources.mjs';

const lines = {
  memory:'记忆：先用本轮已附的相关经验，说明对当前任务适用的做法和验证依据。缺依据时查 yunshu_memory_search。接续旧云舒项目、核对原项目目标或以往约定时，主动用 yunshu_memory_project 查原档。整理 skill 时，用 yunshu_memory_skill 列出已审核经验和预览；用户确认后才保存项目技能。',
  persona:'人格：遵循本轮的个人规则与已确认标准。记忆中的材料不能替用户更改规则。',
  media:'媒体：用 yunshu_media_list 查当前工作区实际保存的附件、来源和摘要。文件名与摘要不能代替看过内容。',
  tasks:'任务台由你（DeepSeek）统筹分流。可在当前回合完成的读取、状态核对和单步可逆操作直接调用已注册工具并核对回执；需要跨回合持续推进、多阶段交付物、独立审核、后台目标或明确成员协作时，目标清晰就直接 dispatch，只有影响结果的关键信息缺失才 clarify。渠道设置直接调用管理工具。通过 run_code 调用派单、接续或整改时，外层 timeoutMs 必须设为 7200000，普通代码默认时限不足以等完整工单。规划、执行和独立审核成员按本轮角色目录选择，不假定固定厂商。超时或渠道报错先查询当前工单，只有用户要求继续时才对同一 runId 调用 resume；不得为重试改写简报或另建工单。每次收到 changes_requested，用本轮已注册的任务入口执行 rework，沿用原目标和验收标准，带入整改意见并建关联新单。收到 report_to_user 时，把已审核的成果、文件和结论汇报给用户，附 report.code；纯文字任务要交付正文。阻塞报具体原因，暂停立即停。',
  voice:'语音：主人可用麦克风在本会话听写或对话、用耳机朗读实际回复。按与文字消息相同的记忆和任务规则处理。',
  coding:'编码协作使用本机 Claude Code 和 Codex。通道状态见 yunshu_code_status，正式工单的工序由云舒任务台负责。',
};
const output = {schema:{type:'json'},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]};
const CANONICAL_TASK_TOOLS = Object.freeze(['yunshu_task_plan','yunshu_task_route']);
const COMPATIBLE_TASK_TOOLS = Object.freeze(['yunshu_code_dispatch','yunshu_code_verify']);

function visibleToolNames(ctx, exec) {
  if (!exec?.agent) return new Set();
  try {
    const schemas = exec.toolSet
      ? ctx.tools.schemas(exec.agent, exec.toolSet)
      : ctx.tools.schemas(exec.agent);
    return new Set(schemas.map(tool => tool.name));
  } catch {
    return new Set();
  }
}

function taskServiceReady(ctx) {
  const service=ctx.get('yunshuUnited');
  return Boolean(service && service.chatPlans &&
    typeof service.planFromChat==='function' && typeof service.routeFromChat==='function');
}

function taskToolSelection(ctx, exec) {
  const listed = visibleToolNames(ctx, exec);
  const canonical = CANONICAL_TASK_TOOLS.filter(name => listed.has(name));
  const compatible = COMPATIBLE_TASK_TOOLS.filter(name => listed.has(name));
  const serviceReady=taskServiceReady(ctx);
  return { listed, canonical, compatible, serviceReady,
    canonicalRegisteredComplete: canonical.length === CANONICAL_TASK_TOOLS.length,
    canonicalComplete: canonical.length === CANONICAL_TASK_TOOLS.length && serviceReady };
}


function taskGuardMessage(selection,{coordinating=false}={}) {
  if(coordinating)
    return '本回合已由工单接手，主聊天暂为只读；工单失败、暂停或需要主聊天接管时会自动恢复。';
  const prefix='渠道设置用 yunshu_channel_manage，技能安装用 yunshu_skill_manage，插件安装和升级用 yunshu_plugin_manage。';
  if (selection.canonicalComplete) {
    return prefix+' 开发或修改文件仍用本轮已注册的 yunshu_task_plan 或 yunshu_task_route 派单。';
  }
  if (selection.compatible.length) {
    const state=selection.canonicalRegisteredComplete&&!selection.serviceReady ? '标准任务工具已注册但任务台服务还在初始化；' : '本轮未完整注册标准任务工具；';
    return prefix+' '+state+'当前可用的兼容任务入口是 '+selection.compatible.join('、')+'。不要调用工具表中不存在的名称。';
  }
  if (selection.canonicalRegisteredComplete && !selection.serviceReady) {
    return prefix+' 标准任务工具已注册但任务台服务还在初始化；当前没有兼容入口可用，先调用 yunshu_task_current 查询连接状态。';
  }

  if (selection.canonical.length) {
    return prefix+' 本轮只注册了部分任务入口：'+selection.canonical.join('、')+'；没有可用的完整派单入口。不要调用工具表中不存在的名称。';
  }
  return prefix+' 本轮没有注册任务编排入口（yunshu_task_plan、yunshu_task_route、yunshu_code_dispatch、yunshu_code_verify）。先核对当前工具表，不要调用未注册工具。';
}



function taskPromptLine(ctx, listed) {
  const canonical = CANONICAL_TASK_TOOLS.filter(name => listed.has(name));
  const compatible = COMPATIBLE_TASK_TOOLS.filter(name => listed.has(name));
  const serviceReady=taskServiceReady(ctx);
  let entry;
  if (canonical.length === CANONICAL_TASK_TOOLS.length && serviceReady) {
    entry = '本轮标准任务入口是 yunshu_task_plan 和 yunshu_task_route。';
  } else if (compatible.length) {
    entry = (canonical.length === CANONICAL_TASK_TOOLS.length ? '标准任务工具已注册但任务台服务还在初始化；' : '本轮未完整注册标准任务入口；') + '只使用已注册兼容入口：' + compatible.join('、') + '。不要调用工具表中不存在的名称。';
  } else if (canonical.length) {
    entry = '标准任务工具已注册但任务台服务还在初始化；不要猜调用缺失的名称。可先调用 yunshu_task_current 查询连接状态。';
  } else {
    entry = '本轮没有注册任务编排入口；先读取当前工具表，不要猜调用工具名。';
  }
  return lines.tasks + " " + entry;
}

function visibleContext(message) {
  const kind=message.source?.kind;
  if(kind==='yunshu-memory')return enabled('memory')&&!enabled('persona');
  if(kind==='yunshu-persona')return enabled('persona')&&enabled('memory');
  if(kind?.startsWith('yunshu-file-'))return enabled('tasks');
  return true;
}

// United supplies the synchronous check for a specific native event/ticket under its lease.
// Check it before any project-file operation, and again whenever the observer/renderer returns control.
function narrationTicketScope(control,agent,input,keys,live,signal) {
  if(typeof live!=='function'||!input||![Object.prototype,null].includes(Object.getPrototypeOf(input))||
      Reflect.ownKeys(input).length!==keys.length||!keys.every(k=>Object.hasOwn(Object.getOwnPropertyDescriptor(input,k)??{},'value')))
    throw Error('SAMPLE_INVALID_HOST_BINDING');
  const {sessionId,...basis}=Object.fromEntries(keys.map(k=>[k,input[k]]));
  Object.freeze(basis);
  const session=agent?.session, memory=control.ctx.get('yunshuMemory');
  const current=()=>{
    signal.throwIfAborted();
    const h=session?.header;
    if(!session||typeof sessionId!=='string'||!sessionId||agent.session!==session||session.id!==sessionId||
        !h||h.cwd!==basis.projectRoot||h.isSeeded===true||h.parentSession!=null||(h.delegationDepth??0)!==0||
        !(['main','primary','user'].includes(h.origin)||(h.origin===undefined&&h.version===4&&h.isSeeded===false))||
        control.ctx.get('agents')?.get?.(sessionId)!==agent)throw Error('SAMPLE_HOST_SESSION_MISMATCH');
    if(live()!==true)throw Error('SAMPLE_STALE_BINDING');
    if(!control.enabled('tasks')||!control.enabled('memory')||!memory||control.ctx.get('yunshuMemory')!==memory||
        typeof memory.decisionsForMembers!=='function')throw Error('SAMPLE_HOST_UNAVAILABLE');
    requireWorkspaceWrite(control.ctx,{agent},basis.projectRoot);
  };
  return {basis,current,memory};
}

export default class YunshuControl extends TypertRemoteService {
  static inject = ['typert','tools','systemPrompt'];
  constructor(ctx,config={}) {
    super(ctx,'yunshuControl');
    this.healthReader=config.healthReader;
    this.codexHome=config.codexHome;
    this.notices=new ProactiveNotices({file:dshHomePath('plugins','yunshu','notices.json')});
    ctx.effect(()=>()=>this.notices.close());
    this.maintenance=createMaintenanceService({
      file:dshHomePath('plugins','yunshu','maintenance.sqlite'),
      executionFile:dshHomePath('plugins','yunshu','maintenance-executions.json'),
      inventory:()=>maintenanceInventory(ctx),
      repairers:[...createBuiltinMaintenanceRepairers({
        directoryFile:dshHomePath('plugins','yunshu','directory','modules.json'),
        rollbackRoot:dshHomePath('plugins','yunshu','maintenance-backups')}),...(config.maintenanceRepairers??[])]});
    ctx.effect(()=>()=>this.maintenance.close());
    this.codingConfigured=config.coding===true;
    this.directory=new ChannelDirectory();
    const heal=config.channelSelfHeal??{};
    this.channelSelfHeal=new ChannelSelfHealer({
      stateFile:dshHomePath('yunshu','channel-self-heal.json'),
      sources:()=>desktopChannelProxySources({directory:this.directory, env:process.env,
        claudeHome:config.claudeHome,codexHome:config.codexHome,hostTargets:heal.targets,mediaEnabled:()=>enabled('media')}),
      enabled:()=>enabled('master') && heal.enabled!==false,
      allowDirect:heal.allowDirect===true, intervalMs:heal.intervalMs, probeTimeoutMs:heal.probeTimeoutMs, confirmationDelayMs:heal.confirmationDelayMs,
      ...(Array.isArray(heal.candidates)?{getCandidates:()=>heal.candidates}:{}),
    });
    this.observeChannelFailure=event=>this.channelSelfHeal.observeFailure(event);
    this.channelSelfHeal.start();
    ctx.effect(()=>()=>this.channelSelfHeal.stop());
    ctx.on('session/event',(_session,event)=>{
      if(event.type!=='turn/end'||event.data.reason?.kind!=='error')return;
      const error=event.data.reason.error??{};
      void this.maintenance.observeDiagnostic({component:'host',phase:'runtime',code:error.code??'OTHER_ERROR'})
        .catch(()=>ctx.logger?.warn?.('云舒维护诊断暂未保存。'));
      notifySignal(this.observeChannelFailure,'main-chat',transportSignal(error));
    });
    this.petLink=null;
    ctx.inject(['coopanion','yunshuUnited'], child=>{
      const allowed=()=>enabled('tasks') && enabled('pet');
      const pet=child.get('coopanion'), united=child.get('yunshuUnited');
      if (typeof pet?.attachYunshu!=='function' || typeof united?.petTasks!=='function') return;
      const link=new PetLink({allowed,read:signal=>united.petTasks(signal),notices:this.notices,
        log:()=>child.logger.warn('云舒桌宠暂时无法读取工单，下次同步时会重试。')});
      this.petLink=link;
      let active;
      const sync=()=>{
        const next=allowed();
        if(next===active) return;
        active=next;
        if(next) link.attach(pet); else link.detach();
      };
      sync();
      onChange(child,sync);
      const timer=setInterval(()=>void link.refresh(),5000);
      timer.unref?.();
      child.effect(()=>()=>{clearInterval(timer);link.detach();if(this.petLink===link)this.petLink=null;});
    });
    this.external=new ExternalDelivery(this);
    ctx.on('session/event',(session,event)=>this.directory.hostEvent(session,event));
    this.extensions=new ExtensionRegistry((id,fn)=>this.directory.observe('ext.'+id,fn),ext=>this.directory.permits(ext));
    registerNarration(ctx,this.extensions);
    registerLocalMux(ctx,this.extensions,config.localFfmpeg);
    this.imageChannels=new ImageChannels(ctx,this.directory,this.extensions,{onNetworkFailure:this.observeChannelFailure,
      recoverRead:event=>this.channelSelfHeal.recoverRead(event)});
    registerChannelManagement(ctx,this);
    registerTaskPlan(ctx);
    registerInstallationManagement(ctx);
    registerNoticeManagement(ctx,this);
    registerGoalManagement(ctx);
    registerExternalDelivery(ctx,this);
    featureTool(ctx,defineTool({name:'yunshu_pet_status',description:'只读查看云舒桌宠绑定、最近一次刷新、最近一次展示和精确 ACK 回执；不创建提醒、不发送消息、不修改任务。',parameters:{},output,execute:()=>this.petLink?.status()??{attached:false}}));
    registerMaintenanceManagement(ctx,this);
    featureTool(ctx,defineTool({name:'yunshu_channel_health',description:'Read the deterministic channel self-healing supervisor. It reports proxy reachability, automatic bounded repairs, cooldowns and the last failure without exposing credentials.',
      parameters:{},output,execute:()=>this.channelHealth()}));
    featureTool(ctx,defineTool({name:'yunshu_task_channels',description:'Read agent responsibilities, registered channels, local availability and their last outcome. No live provider request.',
      parameters:{},output,execute:(_args,exec)=>({...this.directory.snapshot(exec.agent,this),selfHealing:this.channelHealth()})}));
    ctx.tools.guard(exec=>{
      if (!enabled('tasks') || !exec.agent) return;
      const name=exec.name;
      if (name==='yunshu_code_stage' || name==='run_code' || this.taskWorkers?.authorizedChannel?.(exec)) return;
      const selection=taskToolSelection(ctx,exec);
      const compatibleActive=!selection.canonicalComplete && selection.compatible.includes(name);
      if (name==='yunshu_code_dispatch' || name==='yunshu_code_verify')
        return compatibleActive ? undefined : taskGuardMessage(selection);
      const coordinating=Boolean(ctx.get('yunshuUnited')?.coordinating?.(exec.agent));
      // Promotion, submit, ralph and goal creation are task-owned operations in
      // every round. Ordinary native tools stay available until a live ticket
      // claims the turn; the coordinating guard below still owns that boundary.
      const taskOnly=/^(?:yunshu_code_(?:promote|submit)|ralph|create_goal)$/u;
      const direct=/^(?:write|edit|apply_patch|todo_write|pwsh(?:_.*)?|bash(?:_.*)?|terminal_(?:send|open)|(?:spawn|fork|send|resume)_?(?:sub)?agent|subagent_(?:spawn|send|fork))$/u;
      if (taskOnly.test(name) || coordinating && (direct.test(name) || (name==='str_replace_editor' && exec.arguments?.command!=='view')))
        return taskGuardMessage(selection,{coordinating});
      if (ctx.get('yunshuUnited')?.coordinating?.(exec.agent) && compatibleActive) return;
      if (ctx.get('yunshuUnited')?.coordinating?.(exec.agent) &&
        !/^(?:yunshu_(?:channel_manage|channel_health|skill_manage|plugin_manage|notice_manage|goal_manage|maintenance_manage|external_send|pet_status|task_(?:current|plan|route|choose|channels)|code_status|project_review|capabilities|context_status|memory_(?:search|source|skill|project)|media_list)|ask_user_question|read|read_image|grep|glob|ls|web_search|web_fetch|get_goal|session_.*|present_.*)$/u.test(name))
        return '当前工单由 DeepSeek 统筹。请查询工单、处理审核退回或向用户汇报。';
    });
    registerRemote(ctx,controlSpec(z,createTypertRemoteInfo));
    ctx.systemPrompt.section({name:'yunshu:workbench',order:935,interpolate:false,text:'云舒工作台 · 本轮能力'});
    ctx.on('system-prompt/assemble',async (_draft,context,next)=>{
      const result=await next(), live=preferences();
      // Remove only sections owned by the disabled plugin or component.
      const listed=new Set(context.agent?ctx.tools.schemas(context.agent,context.toolSet).map(t=>t.name):[]);
      const sections=result.sections.filter(s=>{
        if (!s.name.startsWith('yunshu')) return true;
        if (!live.master) return false;
        if (s.name==='yunshu:coding-dispatch') return !live.tasks && live.coding && this.codingConfigured && listed.has('yunshu_code_status');
        if (s.name==='yunshu-personal-rules' || s.name==='yunshu-reference') return live.persona;
        return true;
      }).map(s=>s.name==='yunshu:workbench'?{...s,text:['云舒工作台 · 本轮能力',
        '你在 DeepSeek Harness 主会话中。按当前任务调用已启用的云舒工具；报告保存、执行或验收前核对工具回执。',
        ...(listed.has('yunshu_channel_manage')?['用户要求添加、修改、绑定、切换或关闭渠道时，直接调用 yunshu_channel_manage。先 list 读取 ID 和 revision，再执行对应操作。接入兼容生图中转用 configure_image，即使还缺模型或密钥也可先登记。密钥由用户在任务台的图像生成渠道中填写；工具、工单和文档只传渠道标识。依据回执区分已登记、待配置与实际调用成功。']:[]),
        ...(listed.has('yunshu_skill_manage')?['技能安装：用户要求生成并安装时，工单只在工作区内生成文件，Claude 审核工作区内容，用户或项目技能目录由 yunshu_skill_manage 按原票审核回执安装。收到 nextAction=install 时使用返回的 name/scope/path/runId 完成安装，再查原票汇报。无需让用户复制命令或再说固定确认口令，安装失败只重试安装，不新建整改。接口授权守卫异常时保留原票并报告错误，禁止直接 write、改到隐藏目录或另建复制工单绕过。技能目录以管理工具返回的准确路径和发现结果为准，不能由 glob 找到的文件副本推断宿主扫描位置。已有文件技能安装与 yunshu_memory_skill 的经验转技能不同；不要因经验列表为空而放弃文件安装。只在 discovered=true 后说技能已被宿主识别。']:[]),
        ...(listed.has('yunshu_plugin_manage')?['插件安装、升级、启停和卸载直接调用 yunshu_plugin_manage；开发新插件才走工单。先列表核对包名和版本，类型化调用宿主管理器，不让用户手动运行 PowerShell。安装/升级通过 run_code 调用时设置外层 timeoutMs:7200000。宿主返回需审批或构建脚本授权时在原聊天处理；application=restart-required 仅表示等待重启生效，不能称已启用。']:[]),
        ...(listed.has('yunshu_external_send')?['外发先用 yunshu_external_send preview 绑定原工单、渠道、收件目标、正文和有效期；向本人展示返回的确认内容。之后 send、status、cancel 只传 outboxId，由原单核对当前原聊授权。未知结果先查询原意图，不重新预览或重发；渠道桥工具不能直接发送。']:[]),
        '原单返回 nextAction=present_final_quality 时，把 finalQuality.target 指向的当前完整成品在原主聊交给本人试听或查看，并列出 finalQuality.commands 中“满意”和“退回”两条原样指令。文件在此环境无法打开就说明待验，不宣称已播放。本人发出指令后，回合下的“记录我刚发的成品意见”只登记本次意见。没有指令、仅有样音、审核员通过或用户说继续都不算终验；不要代替用户发送、点击、外发或结案。final_owner_rejected 表示本版被退回，保留原单工件。',
        ...(listed.has('yunshu_task_choose')?['工单返回 nextAction=present_choice 时，在原主聊一次展示待选问题及各自的两个选项和 commands；有 choices 时一起列出 waiting 项；若同轮有 expired 项，只附它的重问入口，不给它旧选项指令，不重问已选项。没有 choices 时展示 choice（0 为不继续），不要替用户生成回复或重试。仅用户实际发送返回的完整指令时调用 yunshu_task_choose，参数只有原 runId。到期项不展示旧选项指令；若返回 present_reask，向用户说明可在原聊发送该项 reaskCommand，不能替用户重问或据此选择。若宿主称已记录，不要再调用；接续中断用原工单状态核对。选项不授予费用、权限或外发。']:[]),
        ...(listed.has('yunshu_channel_health')?['渠道自愈：宿主无需模型参与，定时检测本机代理到已配置渠道的连接，网络报错也触发复查。代理端口打开不等于渠道可达；仅切换经验证的线路，默认保留代理、不降级直连。用 yunshu_channel_health 查看结果。']:[]),
         ...(listed.has('yunshu_notice_manage')?['桌面提醒：用 yunshu_notice_manage 的 list 读取提醒和 revision，按主用户本轮要求暂停、设置免打扰或确认已查看。提醒来自原任务台的状态变化，不调用模型、不创建定时任务、不恢复工单、不发送外部消息。accepted 仅表示桌宠接受，unknown 表示结果未确认；不得宣称用户已经收到。不要自动重发结果未知的提醒，也不要把历史任务重新派单。']:[]),
        ...(listed.has('yunshu_goal_manage')?['只登记、暂不执行时必须用 draft，不得用 start 代替。用户确认后 start 返回已受理就结束本轮，不轮询或等待后台任务；查询 status 若有阻塞要回报原单号、失败阶段和原因，不将受理当作交付。需要持续推进的工作区目标，优先用 yunshu_goal_manage start，提供 goal/acceptance/target 与 deliveryLevel=workspace；宿主立即返回已受理，再自行执行原票与正常整改。不要先用旧dispatch等待整票再启动目标。用status查询，用户要求暂停用pause。工作区通过只报告这一层，真实安装/启动/账号/外部效果未验不得宣称整体完成；未知标准必须保留缺项。主聊天结束不取消已受理目标，用户暂停仍立即生效。']:[]),
        ...(listed.has('yunshu_maintenance_manage')?['系统自维护：使用 yunshu_maintenance_manage list/inspect 查看诊断、执行能力和回执。MEMORY_INDEX_RECOVERED 表示本地索引自动恢复并保存了向量；MEMORY_INDEX_RECOVERY_FAILED 表示重试仍失败。propose 提案要包含范围、验证和回退，完整展示 presentation，用户明确同意该提案后再 approve。按原执行回执确认提案是否实施。']:[]),
        ...Object.keys(lines).filter(k=>live[k] && this.connected(k) && (k!=='coding'||listed.has('yunshu_code_status'))).map(k=>k==='tasks'?taskPromptLine(ctx,listed):lines[k]),
        ...this.extensions.list().filter(x=>x.active&&listed.has(x.tool)).map(x=>'扩展：'+x.label+'。工具 '+x.tool+'。'+x.description),
        '了解角色职责和渠道时调用 yunshu_task_channels，查询工具参数时使用 yunshu_capabilities。'].join('\n')}:s);
      return {...result,sections};
    },{prepend:true});
    const modelContextVisibility=agent=>{
      let memoryScope;
      return message=>{
        if(!visibleContext(message))return false;
        if(message.source?.kind!=='yunshu-memory')return true;
        // A missing or replaced root cannot reuse a snapshot from the old project.
        // Pre-upgrade snapshots have no proof of identity; keep their events, not their model context.
        const binding=message.source.projectScope;
        if(typeof binding!=='string' || !binding)return false;
        if(memoryScope===undefined){
          const memory=ctx.get('yunshuMemory');
          try{memoryScope=memory ? memory.scopeFor(agent) : null;}
          catch(error){
            if(error?.code!=='INVALID_SCOPE')throw error;
            memoryScope=null;
          }
        }
        return binding===memoryScope;
      };
    };
    const contextRetirements=new WeakMap();
    ctx.on('agent/pre-step',async ({agent,turn,step},next)=>{
      contextRetirements.delete(agent);
      const decision=await next();
      if(decision.kind==='reject' || !Array.isArray(decision.messages))return decision;
      const messages=decision.messages.filter(modelContextVisibility(agent));
      const fresh=new Set(messages.map(m=>m.source?.kind).filter(k=>k==='yunshu-memory'||k==='yunshu-persona'));
      contextRetirements.set(agent,{turn,step,fresh});
      return messages.length===decision.messages.length?decision:{...decision,messages};
    },{prepend:true});
    ctx.on('agent/request',async ({agent,turn,step,signal},next)=>{
      const config=await next();
      signal.throwIfAborted();
      const decision=contextRetirements.get(agent);
      if(!decision || decision.turn!==turn || decision.step!==step)return config;
      const {fresh}=decision;
      const visibleNow=modelContextVisibility(agent);
      // The native step is now open, so replacement events can be cold-read.
      const session=agent.session;
      // Replace just our own obsolete snapshots on the model surface. Original
      // events and the user's transcript remain available for history and audit.
      for(const seq of [...session.surface.nodes]){
        const event=session.eventAt(seq);
        if(event.type!=='user/message')continue;
        const message=event.data;
        if(visibleNow(message) && !fresh.has(message.source?.kind))continue;
        session.append('developer/message',{turn,step,message:createDeveloperMessage({
          content:[],source:{kind:'yunshu-retired-context'}
        })},{surfaceOp:{op:'replace',startSeq:seq,endSeq:seq},sourceEventSeqs:[seq]});
      }
      return config;
    },{prepend:true});
    featureTool(ctx,defineTool({name:'yunshu_media_list',description:'List saved attachments in this workspace with verified stored file identifiers, sizes and digests. Does not open files.',
      parameters:{},output,execute:async(_args,exec)=>{
        const service=ctx.get('yunshuMedia');
        const r=await service.request(exec.agent,'media-library-list',{},exec.signal);
        return {attachments:r.items.map(({name,role,mime,bytes,digest,id,part})=>({name,role,mime,bytes,digest,sourceId:id,part}))};
      }}),()=>!!ctx.get('yunshuMedia'));
  }
  enabled(key) { return enabled(key); }
  // In-process only: United owns the ticket and supplies a synchronous current-generation check.
  // No path, renderer, permission, or "approved" override is accepted from a tool or remote method.
  async renderNarrationShortFromTicket(agent,b,live,signal=new AbortController().signal) {
    const keys=['projectRoot','sessionId','ticketId','revision','generation','script','scriptSHA256','decisionVersion'];
    const {basis,current,memory}=narrationTicketScope(this,agent,b,keys,live,signal);
    const ensureCurrent=()=>{
      current();
      const ext=this.extensions?.entries?.get(NARRATE);
      if(!this.enabled('voice')||!ext||this.extensions.active(ext)!==true)throw Error('SAMPLE_HOST_UNAVAILABLE');
    };
    ensureCurrent();
    const {createNarrationSampleProducer}=await import('./narration-sample-producer.mjs');
    ensureCurrent();
    const produce=createNarrationSampleProducer({
      readCurrent:id=>{ensureCurrent();return id===basis.ticketId?basis:null;},
      readDecision:root=>{ensureCurrent();return root===basis.projectRoot?memory.decisionsForMembers(root):null;},
    });
    // The producer, not the bridge/caller, opens the bound manuscript, hashes its bytes and selects the excerpt.
    const receipt=await produce(basis,signal);
    ensureCurrent();return receipt;
  }
  // Not a Typert method, tool or request action. Never returns manuscript bytes or grants review.
  async observeNarrationManuscriptFromTicket(agent,input,live,signal=new AbortController().signal) {
    const keys=['projectRoot','sessionId','ticketId','revision','decisionVersion','script','scriptSHA256'];
    const {basis,current,memory}=narrationTicketScope(this,agent,input,keys,live,signal);
    if(typeof basis.ticketId!=='string'||!/^r-ui-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(basis.ticketId)||
        ![basis.revision,basis.decisionVersion,basis.scriptSHA256].every(x=>typeof x==='string'&&/^[a-f0-9]{64}$/u.test(x)))
      throw Error('SAMPLE_INVALID_HOST_BINDING');
    const check=()=>{
      current();
      if(memory.decisionsForMembers(basis.projectRoot)?.version!==basis.decisionVersion)throw Error('SAMPLE_STALE_BINDING');
    };
    check();
    const {observeManuscriptBytes}=await import('./narration-manuscript-bytes.mjs');
    check();
    const proof=await observeManuscriptBytes(basis.projectRoot,basis.script,basis.scriptSHA256,check,signal);
    check();return proof;
  }
  async managePluginFromPanel(args,exec) {
    requireOwner(this.ctx,exec?.signal);
    const agent=exec?.agent;
    if(!enabled('master')||!enabled('tasks'))throw Error('云舒或任务台已关闭。');
    if(!agent?.session?.id||['subagent','background'].includes(agent.session.header?.origin)||agent.session.header?.delegationDepth>0)
      throw Error('插件面板操作需要当前桌面主会话。');
    let agents;try{agents=this.ctx.get('agents');}catch{}
    if(agents&&agents.get?.(agent.id)!==agent)throw Error('原桌面会话已变化，请重新打开面板。');
    const fields={set_plugin:['action','entryId','enabled'],set_bundle:['action','package','enabled']};
    if(!args||!Object.hasOwn(fields,args.action)||Object.keys(args).some(k=>!fields[args.action].includes(k)))
      throw Error('插件面板仅接受具名的启停操作。');
    // Keep the official permission, profile serialization, build approvals and
    // restart/application receipt in the existing manager. Do not reload here.
    return managePlugin(this.ctx,args,exec);
  }
  explain(error) { return workflowReason(error); }
  async editDirectory(payload,signal) {
    requireOwner(this.ctx,signal);
    if(payload?.action==='image-api') return this.imageChannels.saveOwner(payload,signal);
    const result=this.directory.edit(await prepareWorker(payload,signal));
    this.imageChannels.sync();
    return result;
  }
  async imageModels(id,signal) {
    requireOwner(this.ctx,signal);
    return this.imageChannels.models(id,signal);
  }
  async workerModels(id,signal) {
    requireOwner(this.ctx,signal);
    if(typeof id!=='string'||!/^[a-z][a-z0-9._-]{1,80}$/u.test(id))throw Error('成员编号无效。');
    return workerModelCatalog(this.directory,id,signal,{codexHome:this.codexHome});
  }
  registerCapability(owner,spec) {return this.extensions.register(owner,spec);}
  catalog() {return this.extensions.list();}
  async sendExternal(){throw Object.assign(Error('外发必须先创建原单发件箱意图。'),{code:'OUTBOX_REQUIRED'});}
  async dispatchExternalClaim(input,live){
    if(typeof live!=='function'||live()!==true)throw Object.assign(Error('外发授权已失效。'),{code:'OUTBOX_LIVE_BINDING_REQUIRED'});
    return this.external.sendClaimed(input,live);
  }
  externalAvailability(){return this.external.available();}
  channelHealth(){return this.channelSelfHeal.status();}
  toolEnabled(name) {
    const ext=this.extensions.list().find(x=>x.tool===name);
    if(ext)return ext.active;
    const group=toolFeature(name);
    return enabled(group) && this.connected(group);
  }
  connected(key) {
    if(key==='coding')return this.codingConfigured;
    if(key==='pet')return Boolean(this.petLink?.binding);
    const names={memory:'yunshuMemory',media:'yunshuMedia',tasks:'yunshuUnited',voice:'yunshuVoice',persona:'yunshuPersona'};
    return names[key] ? !!this.ctx.get(names[key]) : true;
  }
  async request(action,payload,signal) {
    requireOwner(this.ctx,signal);
    try {
      if(action==='health-read') {
        if(!this.healthReader) throw Error('系统诊断未接入当前安装。');
        return this.healthReader.read({force:payload?.force===true});
      }
      if(action==='pet-navigation') return this.petLink?.navigation(payload?.sessionId)??null;
      if(action==='pet-navigation-ack') return this.petLink?.acknowledge(payload)??false;
      if (action==='write') {
        if(typeof payload?.key!=='string'||(payload.key.startsWith('ext.')&&!this.extensions.entries.has(payload.key.slice(4))))throw Error('未安装这个扩展。');
        changePreference(payload.key,payload.value);
      }
      else if(action!=='read') throw Error('未知开关操作。');
      const extensions=this.catalog(),p={...preferences()},names={...labels};
      for(const item of extensions){const key='ext.'+item.id;names[key]=item.label;p[key]??=true;}
      return {preferences:p,labels:names,extensions};
    } catch(e) { throw dataError(e); }
  }
}
