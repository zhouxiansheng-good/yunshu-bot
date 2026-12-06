import {defineTool} from '@deepseek-ai/dsh-tools';
import {enabled,featureTool} from './policy.mjs';

const need=(ok,message)=>{if(!ok)throw Error(message);};
const previewFields=['action','runId','channel','target','kind','text','expiresAt'];
const outboxFields=['action','outboxId'];
function mainUser(session){
  if(!session||['subagent','background'].includes(session.header?.origin)||session.header?.delegationDepth>0||
    typeof session.isOwnSeq!=='function'||typeof session.eventAt!=='function'||!Number.isSafeInteger(session.seq))return false;
  for(let seq=session.seq-1;seq>=0;seq--){
    if(!session.isOwnSeq(seq))continue;
    const event=session.eventAt(seq);
    if(event?.type==='turn/end'||event?.type==='turn/start')break;
    if(event?.type!=='user/message')continue;
    const source=event.data?.source;
    if(source?.kind==='user'&&!source.rpcId?.startsWith('ys-task:'))return true;
    if(source?.kind==='yunshu-task-board')return false;
  }
  return false;
}
function request(args){
  need(args&&typeof args==='object'&&!Array.isArray(args),'外部操作参数格式无效。');
  const action=args.action;
  if(action==='preview'){
    need(Object.keys(args).every(key=>previewFields.includes(key))&&['runId','channel','target','text','expiresAt'].every(key=>Object.hasOwn(args,key)),'外发预览参数不完整。');
    need(typeof args.runId==='string'&&args.runId.trim()&&args.runId.length<=160,'runId 不能为空。');
    need(args.channel==='qq'||args.channel==='wechat','channel 必须是 qq 或 wechat。');
    need(typeof args.target==='string'&&args.target.trim()&&args.target.length<=240,'target 不能为空。');
    need(typeof args.text==='string'&&args.text.trim()&&args.text.length<=12000,'text 不能为空。');
    need(typeof args.expiresAt==='string'&&Number.isFinite(Date.parse(args.expiresAt)),'expiresAt 必须是有效时间。');
    if(args.channel==='qq')need(args.kind==='private'||args.kind==='group','QQ 预览需要 kind=private 或 group。');
    else need(args.kind===undefined,'微信预览不接受 kind。');
    return {action,runId:args.runId.trim(),channel:args.channel,target:args.target.trim(),...(args.kind?{kind:args.kind}:{}),text:args.text,expiresAt:new Date(args.expiresAt).toISOString()};
  }
  need(['send','status','cancel'].includes(action),'action 必须是 preview、send、status 或 cancel。');
  need(Object.keys(args).length===2&&Object.keys(args).every(key=>outboxFields.includes(key))&&typeof args.outboxId==='string'&&args.outboxId.trim()&&args.outboxId.length<=200,'该操作只接受 outboxId。');
  return {action,outboxId:args.outboxId.trim()};
}
export function registerExternalDelivery(ctx,control){
  featureTool(ctx,defineTool({
    name:'yunshu_external_send',
    description:'管理原聊天绑定的外发发件箱：先 preview，再按原单回执 send、status 或 cancel。渠道桥只由原单内部调用，模型不能直接发送。',
    parameters:{action:{type:'string',enum:['preview','send','status','cancel'],required:true},runId:{type:'string'},outboxId:{type:'string'},channel:{type:'string',enum:['qq','wechat']},target:{type:'string'},kind:{type:'string',enum:['private','group']},text:{type:'string'},expiresAt:{type:'string'}},
    output:{schema:{type:'json'},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
    execute:async(args,exec)=>{
      exec.signal.throwIfAborted();const operation=request(args);
      need(mainUser(exec.agent?.session),'外部操作只能由当前主聊天真人用户发起。');
      const united=ctx.get('yunshuUnited');
      const methodName='external'+operation.action[0].toUpperCase()+operation.action.slice(1)+'FromChat';
      need(united&&typeof united[methodName]==='function','原单外发服务未加载。');
      const result=await united[methodName](exec.agent,operation,exec.signal);
      exec.signal.throwIfAborted();return result;
    },
  }),()=>enabled('tasks')&&!!ctx.get('yunshuUnited'));
}
