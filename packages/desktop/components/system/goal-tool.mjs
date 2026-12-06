import {defineTool} from '@deepseek-ai/dsh-tools';
import {featureTool} from './policy.mjs';

const need=(ok,message)=>{if(!ok)throw Error(message);};
const fields={draft:['goal','acceptance','target'],start:['runId','goal','acceptance','target','deliveryLevel','criteriaJson','nativeBackupGrantJson'],status:['objectiveId'],pause:['objectiveId'],
  draft_once:['goal','acceptance','target','runAt','deadline'],enable_once:['runId'],draft_repeat:['goal','acceptance','target','recurrenceJson'],enable_repeat:['runId'],change_repeat:['runId','scheduleVersion','recurrenceJson'],resume_repeat:['runId','scheduleVersion'],cancel_repeat:['runId','scheduleVersion'],reschedule_once:['runId','scheduleVersion','runAt','deadline'],resume_once:['runId','pauseVersion'],cancel_once:['runId'],schedule_status:['objectiveId']};
export function registerGoalManagement(ctx) {
  featureTool(ctx,defineTool({
    name:'yunshu_goal_manage',
    description:'Draft, start, inspect or pause a host-owned goal for workspace delivery. Status reads the original ticket without starting, resuming or taking ownership of work. Start returns accepted immediately; the host advances its original ticket and real rework without requiring repeated continue messages. Start immediately authorizes execution, not draft registration. If the user asks to only record, only create a draft, or not execute yet, use draft; it records the goal and acceptance in the original ticket without dispatch, runner or write authority. Start that same runId only after the user explicitly asks to execute. Draft returns a reserved objectiveId; use runId to start. Start requires the current real primary user and deliveryLevel=workspace. Supply an existing ready runId OR a new goal plus observable acceptance (target optional), not both. The latter creates an original ticket without starting the old blocking task-plan route. Optional criteriaJson must preserve every required outcome; reviewed-delivery and native-independent-check cover the original acceptance in its workspace, not separate milestones. For an exact file condition use reviewed-file-sha256 with artifact:{path,sha256}; bind only an expected digest known before work, never one copied from an unverified result. For two ordered files, a new targetless goal may use reviewed-file-sha256 then next-reviewed-file-sha256. The original human message and acceptance must each contain the exact standalone line 下一工单：DESCRIPTION ｜ 文件：PATH ｜ SHA256：DIGEST for the second item. Both require distinct file paths and pre-agreed lowercase SHA256. The second ticket shares the goal budget. For a verbatim two-JSON business goal such as 先生成 order.json，状态为“已付款”；再生成 summary.json，结果为“已完成”。 pass the full original goal, omit acceptance, target and criteriaJson. The host derives both checks; never supply a digest for this route or drop other requirements. Unknown methods and missing checks remain gaps. Workspace success does not prove installation, startup, account connectivity or other external outcomes. Native invocation limits are not provider token/currency hard caps; unknown unmetered usage stays null. Old blocked/interrupted/paused tickets are not silently resumed. Pause revokes further effects and requests cancellation; writer settlement must still be checked. This tool never authorizes self-maintenance proposals. For a one-shot schedule use draft_once with goal, acceptance, optional target, runAt and deadline in UTC, e.g. 2026-11-28T10:00:00.000Z. Show the time window and returned confirmation verbatim; the draft does not execute. After the original user sends that exact confirmation in a later reply, call enable_once with only runId, never start. Query schedule_status with objectiveId for read-only timing and receipt. waiting_schedule means no work has started. For an unclaimed active schedule, reschedule_once needs runId, scheduleVersion from schedule.version, and the new UTC window. Show the returned current/proposed windows and confirmation. Repeat the same call after the original user sends that exact confirmation; a preview changes nothing. To resume an unclaimed paused schedule before its original start, first query schedule_status, then show schedule.resumeConfirmation. Only after the original user sends it exactly, call resume_once with runId and pauseVersion from the goal version. Never make up a missed window or restart an already claimed plan. To cancel before claim, show the returned cancelConfirmation. Only after the original user sends that text, use cancel_once with runId. If claimed, query and reconcile instead of saying it did not execute. For recurring work use draft_repeat with goal, acceptance, optional target and recurrenceJson. The JSON contains kind (interval, daily or weekly), anchor (future UTC milliseconds), timezone (IANA name), windowMs (positive milliseconds), missedPolicy (merge or each), and endAt (UTC milliseconds or null). interval adds intervalMs (at least 1000); daily adds time (local HH:mm); weekly adds time and weekday (1=Monday through 7=Sunday). The exact returned confirmation must be sent by the original user in a later reply before enable_repeat with only runId. Each period gets its own input version, work ticket, artifact and independently checked receipt under the original goal budget. merge combines missed wakeups into the latest applicable period; each retains every logical period and records expired windows without submitting late work. An unknown prior operation blocks the next period. schedule_status returns the current rule version, current/latest/next period and recent receipts. To change a waiting rule, call change_repeat with runId, scheduleVersion and the complete replacement recurrenceJson; show its confirmation and repeat the identical call only after that exact original-user reply. Pause uses the original objectiveId. To resume a paused unclaimed plan, call resume_repeat with runId and the current scheduleVersion, show the returned confirmation, then repeat only after the exact reply; it resumes at a future period without replaying missed triggers. cancel_repeat uses the same versioned confirmation flow and only cancels an unclaimed plan. A changed version requires a new status read and confirmation. Query and reconcile an in-flight period instead of changing its rule or sending duplicate work.',
    parameters:{action:{type:'string',enum:Object.keys(fields),required:true},
      runId:{type:'string',description:'Original ticket for start, enable_once/reschedule_once/resume_once/cancel_once or enable_repeat/change_repeat/resume_repeat/cancel_repeat. Do not include goal, acceptance, or target with it.'},
      goal:{type:'string',description:'Agreed workspace goal; pass supported two-JSON user sentences verbatim. Otherwise supply acceptance.'},
      acceptance:{type:'string',description:'Observable complete workspace acceptance for a new original ticket.'},
      target:{type:'string',description:'Workspace-relative deliverable file or directory for a new goal.'},
      deliveryLevel:{type:'string',enum:['workspace'],description:'Required for start. This version checks workspace delivery only.'},
      criteriaJson:{type:'string',description:'Optional JSON list of explicit criteria {id,description,required,method,environment}; Both file-sha256 methods also require artifact:{path,sha256}; never omit external requirements to obtain a pass.'},
      nativeBackupGrantJson:{type:'string',description:'原聊天具名备用授权 JSON。原用户消息必须有独立一行“备用授权：{...}”；JSON 形如 {stages:{plan:[{memberId,connectionStamp,provider,adapter,purpose:"plan-fallback",maxCalls,maxTokens,maxCostUsd}],execute:[{...purpose:"execute-fallback"}],review:[{...purpose:"review-fallback"}]}}，用途标签必须与阶段一致，每项按角色顺序绑定一个已登记备用成员，额度不超过本单预算。'},
      objectiveId:{type:'string',description:'Returned objective identity for status, pause or schedule_status.'},
      scheduleVersion:{type:'integer',description:'Current schedule.version from schedule_status; required for reschedule_once and change_repeat/resume_repeat/cancel_repeat.'},
      pauseVersion:{type:'integer',description:'Current goal version from schedule_status, required for resume_once.'},
      runAt:{type:'string',description:'Future UTC execution time for draft_once or reschedule_once, including milliseconds and Z.'},
      deadline:{type:'string',description:'UTC expiry, strictly after runAt. Do not guess an ambiguous window.'},
      recurrenceJson:{type:'string',description:'周期规则 JSON：kind=interval/daily/weekly，anchor/windowMs/timezone/missedPolicy/endAt，以及 intervalMs 或 time/weekday。规则按原用户时区计算。'}},
    output:{schema:{type:'json'},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
    execute:async(args,exec)=>{
      exec.signal.throwIfAborted();
      need(args&&Object.hasOwn(fields,args.action)&&Object.keys(args).every(key=>key==='action'||fields[args.action].includes(key)),
        '目标操作含不支持的参数。');
      const service=ctx.get('yunshuUnited');
      if(args.action==='draft_once'){
        need(typeof service.goalEnableOnceFromChat==='function'&&typeof args.runAt==='string'&&typeof args.deadline==='string',
          '请提供未来执行时间与截止时间；当前任务台须支持单次定时。');
        return service.goalDraftFromChat(exec.agent,{goal:args.goal,acceptance:args.acceptance,target:args.target,
          runAt:args.runAt,deadline:args.deadline},exec.signal);
      }
      if(args.action==='enable_once'){
        need(typeof service.goalEnableOnceFromChat==='function','当前任务台版本不支持启用定时。');
        return service.goalEnableOnceFromChat(exec.agent,{runId:args.runId},exec.signal);
      }
      if(args.action==='draft_repeat'){
        need(typeof service.goalDraftFromChat==='function'&&typeof args.recurrenceJson==='string',
          '请提供固定间隔或日／周周期规则 JSON。');
        let recurrence;try{recurrence=JSON.parse(args.recurrenceJson);}catch{throw Error('周期规则需要有效JSON。');}
        return service.goalDraftFromChat(exec.agent,{goal:args.goal,acceptance:args.acceptance,target:args.target,recurrence},exec.signal);
      }
      if(args.action==='enable_repeat'){
        need(typeof service.goalEnableRepeatFromChat==='function','当前任务台版本不支持启用周期计划。');
        return service.goalEnableRepeatFromChat(exec.agent,{runId:args.runId},exec.signal);
      }
      if(['change_repeat','resume_repeat','cancel_repeat'].includes(args.action)){
        const name={change_repeat:'goalChangeRepeatFromChat',resume_repeat:'goalResumeRepeatFromChat',cancel_repeat:'goalCancelRepeatFromChat'}[args.action];
        need(typeof service[name]==='function','当前任务台版本不支持此周期操作。');
        let recurrence;
        if(args.action==='change_repeat'){try{recurrence=JSON.parse(args.recurrenceJson);}catch{throw Error('周期规则需要有效JSON。');}}
        return service[name](exec.agent,{runId:args.runId,scheduleVersion:args.scheduleVersion,...(recurrence?{recurrence}:{})},exec.signal);
      }
      if(args.action==='reschedule_once'){
        need(typeof service.goalRescheduleOnceFromChat==='function'&&typeof args.runId==='string'&&
          Number.isSafeInteger(args.scheduleVersion)&&typeof args.runAt==='string'&&typeof args.deadline==='string',
          '改期需要原工单号、定时版本、新执行时间与截止时间。');
        return service.goalRescheduleOnceFromChat(exec.agent,{runId:args.runId,scheduleVersion:args.scheduleVersion,
          runAt:args.runAt,deadline:args.deadline},exec.signal);
      }
      if(args.action==='resume_once'){
        need(typeof service.goalResumeOnceFromChat==='function','当前任务台版本不支持恢复定时。');
        return service.goalResumeOnceFromChat(exec.agent,{runId:args.runId,pauseVersion:args.pauseVersion},exec.signal);
      }
      if(args.action==='cancel_once'){
        need(typeof service.goalCancelOnceFromChat==='function','当前任务台版本不支持取消定时。');
        return service.goalCancelOnceFromChat(exec.agent,{runId:args.runId},exec.signal);
      }
      if(args.action==='schedule_status'){
        need(typeof service.goalScheduleStatusFromChat==='function'&&typeof args.objectiveId==='string',
          '请提供原计划编号；当前任务台须支持定时查询。');
        return service.goalScheduleStatusFromChat(exec.agent,{objectiveId:args.objectiveId});
      }
      if(args.action==='draft'){
        need(typeof service.goalDraftFromChat==='function','当前任务台版本不支持只登记；未启动目标。');
        return service.goalDraftFromChat(exec.agent,{goal:args.goal,acceptance:args.acceptance,target:args.target},exec.signal);
      }
      if(args.action==='status')return service.goalStatusFromChat(exec.agent,{objectiveId:args.objectiveId});
      need(args.action!=='pause'||typeof args.objectiveId==='string','请指定原目标编号。');
      if(args.action==='pause')return service.goalPauseFromChat(exec.agent,{objectiveId:args.objectiveId},exec.signal);
      need(args.deliveryLevel==='workspace','请明确本次是工作区交付；真实安装、启动或账号效果仍需另验。');
      need(Boolean(args.runId)!==Boolean(args.goal),'请提供原工单，或新目标与验收要求。');
      need(!args.runId||args.acceptance===undefined&&args.target===undefined,'原工单目标和范围不能在启动时覆盖。');
      let criteria;
      if(args.criteriaJson!==undefined){
        need(typeof args.criteriaJson==='string'&&args.criteriaJson.length<=60000,'目标条件格式或长度无效。');
        try{criteria=JSON.parse(args.criteriaJson);}catch{throw Error('目标条件需要有效JSON。');}
        need(Array.isArray(criteria)&&criteria.length>0,'请提供非空目标条件。');
      }
      let nativeBackupGrant;
      if(args.nativeBackupGrantJson!==undefined){
        need(typeof args.nativeBackupGrantJson==='string'&&args.nativeBackupGrantJson.length<=30000,'备用授权格式或长度无效。');
        try{nativeBackupGrant=JSON.parse(args.nativeBackupGrantJson);}catch{throw Error('备用授权需要有效JSON。');}
      }
      const {action,criteriaJson,nativeBackupGrantJson,...payload}=args;
      return service.goalFromChat(exec.agent,{...payload,...(criteria?{criteria}:{}),...(nativeBackupGrant?{nativeBackupGrant}:{})},exec.signal);
    },
  }),()=>typeof ctx.get('yunshuUnited')?.goalFromChat==='function');
}
