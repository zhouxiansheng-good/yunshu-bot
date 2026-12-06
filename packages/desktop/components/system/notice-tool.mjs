import {defineTool} from '@deepseek-ai/dsh-tools';
import {enabled,featureTool} from './policy.mjs';

const fields={list:['limit'],set_paused:['revision','value'],set_dnd:['revision','minutes'],ack:['revision','ids']};
const need=(ok,message)=>{if(!ok)throw Error(message);};

function mainUserTurn(session) {
  if(!session || ['subagent','background'].includes(session.header?.origin) || session.header?.delegationDepth>0 ||
    typeof session.isOwnSeq!=='function' || typeof session.eventAt!=='function' || !Number.isSafeInteger(session.seq))return false;
  for(let seq=session.seq-1;seq>=0;seq--){
    if(!session.isOwnSeq(seq))continue;
    const event=session.eventAt(seq);
    if(event?.type==='turn/end' || event?.type==='turn/start')break;
    if(event?.type!=='user/message')continue;
    const source=event.data?.source;
    if(source?.kind==='user')return !source.rpcId?.startsWith('ys-task:');
    if(source?.kind==='yunshu-task-board')return false;
    // Runtime, memory and other injected contexts provide data, not authority.
  }
  return false;
}

function request(args) {
  need(args && typeof args==='object' && !Array.isArray(args) && Object.hasOwn(fields,args.action),'未知提醒管理操作。');
  const {action}=args,allowed=new Set(['action',...fields[action]]);
  need(Object.keys(args).every(key=>allowed.has(key)),'此操作只接受提醒状态参数，不接受内容、目标或外部地址。');
  if(action==='list'){
    const limit=args.limit??20;
    need(Number.isSafeInteger(limit) && limit>=1 && limit<=100,'提醒列表数量必须在 1 到 100 之间。');
    return {action,limit};
  }
  need(Number.isSafeInteger(args.revision) && args.revision>=0,'请先查询提醒，并使用返回的 revision 修改。');
  if(action==='set_paused'){
    need(typeof args.value==='boolean','请用布尔值指定是否暂停提醒。');
    return {action,revision:args.revision,value:args.value};
  }
  if(action==='set_dnd'){
    need(Number.isSafeInteger(args.minutes) && args.minutes>=0 && args.minutes<=1440,'免打扰时长必须是 0 到 1440 分钟，0 表示解除。');
    return {action,revision:args.revision,minutes:args.minutes};
  }
  need(Array.isArray(args.ids) && args.ids.length>0 && args.ids.length<=20 && args.ids.every(id=>
    typeof id==='string' && id.trim() && id.length<=160 && !/[\x00-\x1f\x7f]/u.test(id)),
    '请从提醒列表选择 1 到 20 个有效的提醒 ID。');
  return {action,revision:args.revision,ids:[...new Set(args.ids)]};
}

export function registerNoticeManagement(ctx,control) {
  featureTool(ctx,defineTool({
    name:'yunshu_notice_manage',
    description:'Read existing local Yunshu notices, pause or resume their presentation, set do-not-disturb, or acknowledge notices already viewed. Use list first for notice IDs and revision. Changes require the primary user in the current main-chat turn; background and delegated agents may only list. set_paused affects notice presentation, not task execution. set_dnd changes the existing policy without creating scheduled jobs. This tool cannot create reminders, send external messages or dispatch work.',
    parameters:{
      action:{type:'string',enum:Object.keys(fields),required:true},
      limit:{type:'integer',description:'For list, 1 to 100; default 20.'},
      revision:{type:'integer',description:'Required for changes. Current revision returned by list.'},
      value:{type:'boolean',description:'For set_paused, true pauses notice presentation; false resumes it.'},
      minutes:{type:'integer',description:'For set_dnd, 0 to 1440 minutes; 0 clears do-not-disturb.'},
      ids:{type:'array',items:{type:'string'},description:'For ack, 1 to 20 exact notice IDs returned by list.'},
    },
    output:{schema:{type:'json'},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
    execute:async(args,exec)=>{
      exec.signal.throwIfAborted();
      const operation=request(args);
      if(operation.action!=='list' && !mainUserTurn(exec.agent?.session))
        throw Error('提醒设置只能由本轮主聊天中的真人用户更改；后台与子代理只能查看列表。');
      const result=await control.notices.manage(operation);
      exec.signal.throwIfAborted();
      return result;
    },
  }),()=>enabled('pet') && enabled('tasks') && typeof control?.notices?.manage==='function');
}
