import {defineTool} from '@deepseek-ai/dsh-tools';
import {enabled,featureTool} from './policy.mjs';

const fields={list:['limit'],inspect:['proposalId','diagnosisId'],check:['proposalId'],
  propose:['diagnosisId','expectedRevision','scopePaths','changeSummary','validation','rollback','deployIncluded'],
  approve:['proposalId','expectedRevision','proposalDigest'],reject:['proposalId','expectedRevision','proposalDigest'],
  revoke:['proposalId','expectedRevision','proposalDigest'],execute:['proposalId','proposalDigest'],rollback:['executionId']};
const readOnly=new Set(['list','inspect','check']);
const executionActions=new Set(['execute','rollback']);
const need=(ok,message)=>{if(!ok)throw Error(message);};
const validId=(value,prefix)=>typeof value==='string'&&new RegExp('^'+prefix+'-[a-f0-9]{64}$','u').test(value);
const content=event=>(event?.data?.message?.content??event?.data?.content??[])
  .filter(block=>block.type==='text').map(block=>block.text).join('\n');

function currentUser(session){
  if(!session||['subagent','background'].includes(session.header?.origin)||session.header?.delegationDepth>0||
    typeof session.isOwnSeq!=='function'||typeof session.eventAt!=='function'||!Number.isSafeInteger(session.seq))return null;
  for(let seq=session.seq-1;seq>=0;seq--){
    if(!session.isOwnSeq(seq))continue;
    const event=session.eventAt(seq);
    if(event?.type==='turn/end'||event?.type==='turn/start')break;
    if(event?.type!=='user/message')continue;
    const source=event.data?.source;
    if(source?.kind==='yunshu-task-board')return null;
    if(source?.kind==='user'){
      if(source.rpcId?.startsWith('ys-task:')||typeof event.data.id!=='string')return null;
      const sessionId=session.id??session.header?.id;
      if(typeof sessionId!=='string')return null;
      return {sessionId,messageId:event.data.id,sourceSeq:seq,text:content(event)};
    }
    // Runtime, memory, persona, deferred contexts and catalogs are data only.
  }
  return null;
}
function intent(text,action){
  const value=text.replace(/\s+/gu,' ').trim();
  if(/[?？]/u.test(value))return false;
  // Deliberately bounded natural confirmations. A conditional or modified
  // proposal ("同意，但不要部署") is not approval of its unchanged full scope.
  const compact=value.replace(/proposal-[a-f0-9]{64}|[a-f0-9]{64}/gu,'')
    .replace(/[\s，,。.!！：:;；、\[\]()（）*_`"“”]/gu,'').replace(/^(?:请|我)/u,'');
  if(action==='approve')return /^(?:(?:同意|批准|确认)(?:(?:这个|这份|该|此)?(?:提案|方案))?(?:并)?(?:继续)?(?:执行|实施|做吧)?|(?:就)?按(?:这个|这份|该|此)?(?:提案|方案)(?:执行|实施|做)|(?:好|好的|可以)(?:做吧|执行吧|按(?:这个|该|此)?(?:方案|提案)(?:做|执行|实施))?|approve|agree|goahead|proceed|yes|Iapprovethisproposal)$/iu.test(compact);
  if(action==='reject')return /^(?:拒绝|不批准|不同意|不做了?|先不做|别做)(?:(?:这个|这份|该|此)?(?:提案|方案))?$|^(?:reject|decline)$/iu.test(compact);
  return /^(?:撤销|收回|撤回|取消)(?:(?:这个|这份|该|此)?(?:提案|方案|批准|授权))?$|^(?:revoke|withdraw)$/iu.test(compact);
}
function displayedProposal(session,user,proposal){
  let endedTurn=null,foundEnd=false;
  for(let seq=user.sourceSeq-1;seq>=0;seq--){
    if(!session.isOwnSeq(seq))continue;
    const event=session.eventAt(seq);
    if(event?.type==='user/message'&&(event.data?.source?.kind==='user'||event.data?.source?.kind==='yunshu-task-board'))return null;
    if(event?.type==='turn/end'){
      if(foundEnd)return null;
      if(event.data?.reason?.kind!=='completed')return null;
      foundEnd=true;endedTurn=event.data.turn;continue;
    }
    if(event?.type!=='assistant/message')continue;
    if(!foundEnd||event.data?.turn!==endedTurn||event.data.interrupted)return null;
    const blocks=event.data?.message?.content??[];
    if(blocks.some(block=>block.type==='tool-call'))return null;
    const clean=value=>value.replace(/[*_`]/gu,''),text=clean(content(event)),ids=new Set(text.match(/proposal-[a-f0-9]{64}/gu)??[]);
    if(ids.size!==1||!ids.has(proposal.id))return null;
    const expected=[...proposal.scopePaths,proposal.changeSummary,...proposal.validation,...proposal.rollback,
      '部署：'+(proposal.deployIncluded?'包含':'不包含')];
    if(!expected.every(value=>text.includes(clean(value))))return null;
    return {presentationMessageId:event.data.message?.id??event.data.id??'assistant-seq-'+seq,presentationSeq:seq};
  }
  return null;
}
function request(args){
  need(args&&typeof args==='object'&&!Array.isArray(args)&&Object.hasOwn(fields,args.action),'未知自维护操作。');
  const action=args.action;
  need(Object.keys(args).every(key=>key==='action'||fields[action].includes(key)),
    '此接口不接受任意读取路径、用户授权引用、脚本、密钥或执行参数。');
  if(action==='list'){
    const limit=args.limit??20;need(Number.isSafeInteger(limit)&&limit>=1&&limit<=100,'列表数量必须在 1 到 100 之间。');
    return {action,limit};
  }
  if(action==='inspect')need(validId(args.proposalId,'proposal')!==validId(args.diagnosisId,'diagnosis'),'每次只查询一个准确的诊断或提案 ID。');
  if(action==='check'||['approve','reject','revoke'].includes(action))need(validId(args.proposalId,'proposal'),'请指定已有提案。');
  if(!readOnly.has(action)&&!executionActions.has(action))need(Number.isSafeInteger(args.expectedRevision)&&args.expectedRevision>=1,'请先查询并使用资源当前 expectedRevision。');
  if(['approve','reject','revoke','execute'].includes(action))need(typeof args.proposalDigest==='string'&&/^[a-f0-9]{64}$/u.test(args.proposalDigest),'操作必须绑定当前提案摘要。');
  if(action==='rollback')need(typeof args.executionId==='string'&&/^execution-[a-f0-9]{64}$/u.test(args.executionId),'请指定准确的维护执行编号。');
  if(action==='propose')need(validId(args.diagnosisId,'diagnosis')&&Array.isArray(args.scopePaths)&&args.scopePaths.length>0&&
    args.scopePaths.length<=128&&args.scopePaths.every(path=>typeof path==='string')&&typeof args.changeSummary==='string'&&
    Array.isArray(args.validation)&&args.validation.length>0&&args.validation.length<=12&&args.validation.every(row=>typeof row==='string')&&
    Array.isArray(args.rollback)&&args.rollback.length>0&&args.rollback.length<=12&&args.rollback.every(row=>typeof row==='string')&&
    typeof args.deployIncluded==='boolean','提案需要现有诊断、范围、变更、验证、回退和明确部署说明。');
  return args;
}

export function registerMaintenanceManagement(ctx,control){
  featureTool(ctx,defineTool({
    name:'yunshu_maintenance_manage',
    description:'云舒自维护：诊断、提案、审批、批准后的宿主修复和回退。修复只由代码登记的 repairer 执行，不把模型文字当补丁；执行前再次核对 proposalDigest、批准状态和文件基线。propose/approve 仍要求本轮主聊天真人用户，后台和子代理只能 list/inspect/check。完整展示 proposal.presentation 后，用户明确同意才会记录批准；批准成功后宿主会尝试执行已登记的 repairer，执行回执或具体缺口会一并返回。',
    parameters:{
      action:{type:'string',enum:Object.keys(fields),required:true},
      limit:{type:'integer',description:'For list, 1..100, default 20.'},
      diagnosisId:{type:'string',description:'Existing diagnosis ID from list/inspect.'},
      proposalId:{type:'string',description:'Exact existing proposal ID.'},
      expectedRevision:{type:'integer',description:'Current diagnosis revision for propose, current proposal revision for approve/reject/revoke.'},
      proposalDigest:{type:'string',description:'Unchanged SHA-256 returned with the exact proposal.'},
      executionId:{type:'string',description:'Exact execution ID returned by execute or list.'},
      scopePaths:{type:'array',items:{type:'string'},description:'Only stable relative file IDs already in diagnosis.baseHashes; never arbitrary filesystem paths.'},
      changeSummary:{type:'string',description:'Concrete proposed change; omit secrets and private chat.'},
      validation:{type:'array',items:{type:'string'},description:'1..12 proposed validation checks.'},
      rollback:{type:'array',items:{type:'string'},description:'1..12 proposed rollback steps.'},
      deployIncluded:{type:'boolean',description:'Whether this specific proposal includes future deployment; M0/M1 still executes nothing.'},
    },
    output:{schema:{type:'json'},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
    execute:async(args,exec)=>{
      exec.signal.throwIfAborted();const operation=request(args),service=control.maintenance;
      if(readOnly.has(operation.action)){
        if(operation.action==='list'&&typeof service.executionList==='function'){
          const result=await service.manage(operation,{signal:exec.signal});
          return {...result,executions:service.executionList(operation.limit)};
        }
        if(operation.action==='inspect'&&operation.proposalId&&typeof service.executionList==='function'){
          return service.manage(operation,{signal:exec.signal});
        }
        return service.manage(operation,{signal:exec.signal});
      }
      if(operation.action==='execute'){
        need(typeof service.executeApproved==='function','宿主修复执行器尚未加载。');
        const user=currentUser(exec.agent?.session);need(user,'执行自维护需要本轮主聊天真人用户。');
        need(/(?:执行|修复|开始|apply|execute|proceed)/iu.test(user.text.replace(/\s+/gu,'')),'本轮未找到明确的执行指令。');
        return service.executeApproved({proposalId:operation.proposalId,proposalDigest:operation.proposalDigest,signal:exec.signal});
      }
      if(operation.action==='rollback'){
        need(typeof service.rollbackApproved==='function','宿主回退执行器尚未加载。');
        const user=currentUser(exec.agent?.session);need(user,'回退自维护需要本轮主聊天真人用户。');
        need(/(?:回退|回滚|撤回修改|rollback)/iu.test(user.text.replace(/\s+/gu,'')),'本轮未找到明确的回退指令。');
        return service.rollbackApproved({executionId:operation.executionId,signal:exec.signal});
      }
      const user=currentUser(exec.agent?.session);
      need(user,'自维护提案和审批只接受本轮主聊天真人用户；后台、任务台与子代理只能查看。');
      let presentation={presentationMessageId:null,presentationSeq:null};
      if(operation.action!=='propose'){
        const result=await service.manage({action:'inspect',proposalId:operation.proposalId},{signal:exec.signal});
        const proposal=result.proposal;
        need(proposal?.proposalDigest===operation.proposalDigest,'提案摘要不匹配，请重新展示当前提案。');
        need(intent(user.text,operation.action),'本轮未找到对这份提案明确的同意、拒绝或撤销。请先展示提案，再接收用户决定。');
        const named=new Set(user.text.match(/proposal-[a-f0-9]{64}/gu)??[]);
        need(named.size===0||named.size===1&&named.has(proposal.id),'本轮用户明确指定了其他提案，不能批准这份提案。');
        const explicit=user.text.includes(proposal.id)||user.text.includes(proposal.proposalDigest);
        const displayed=displayedProposal(exec.agent.session,user,proposal);
        need(explicit||displayed,'本轮决定未绑定此前完整展示的唯一提案；不能把早先指令当作对未来提案的批准。');
        if(displayed)presentation=displayed;
      }
      const {text,...reference}=user;
      const result=await service.manage(operation,{userRef:{...reference,...presentation},signal:exec.signal});
      if(operation.action==='approve'&&result?.proposal?.status==='approved'&&typeof service.executeApproved==='function'){
        try{
          return {...result,execution:await service.executeApproved({proposalId:operation.proposalId,proposalDigest:operation.proposalDigest,signal:exec.signal})};
        }catch(error){return {...result,execution:{ok:false,code:error.code??'MAINTENANCE_EXECUTION_FAILED',message:error.message}};}
      }
      return result;
    },
  }),()=>enabled('tasks')&&typeof control?.maintenance?.manage==='function');
}
