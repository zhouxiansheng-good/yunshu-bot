import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import {planningSource} from './bot-planning-reference.mjs';
import {userText} from './goal-business.mjs';
import {isRootChat} from './human-choice.mjs';
import {taskWorkspace} from './project-root.mjs';
import {requiresFinalOwner} from './creative-final-policy.mjs';

const check=(test,message)=>{if(!test)throw Error(message);};
function text(value,max,label){
  check(typeof value==='string' && value.trim().length<=max,label+'格式或长度无效。');
  return value.trim();
}
export function uuidFor(seed){
  const b=createHash('sha256').update(seed).digest();
  b[6]=(b[6]&15)|80;b[8]=(b[8]&63)|128;
  const v=b.subarray(0,16).toString('hex');
  return [v.slice(0,8),v.slice(8,12),v.slice(12,16),v.slice(16,20),v.slice(20)].join('-');
}
function currentUser(session){
  const nodes=session.surface.nodes;
  for(let i=nodes.length-1;i>=0;i--){
    const seq=nodes[i],event=session.eventAt(seq);
    if(!session.isOwnSeq(seq) || event.type!=='user/message')continue;
    check(event.data.source?.kind!=='yunshu-task-board','任务台接续只能操作原票。另建工单需要当前主聊天中的用户指令。');
    if(event.data.source?.kind!=='user')continue;
    check(!event.data.source.rpcId?.startsWith('ys-task:'),'这条旧版自派消息已停用，请等待用户的新指令。');
    return {id:event.data.id,seq};
  }
  throw Error('建单需要当前会话中的用户消息。');
}
function readPlan(root){
  const file=join(root,'chat-plan.json');
  return existsSync(file)?JSON.parse(readFileSync(file,'utf8')):null;
}
function savePlan(root,plan){
  mkdirSync(root,{recursive:true});
  const file=join(root,'chat-plan.json'),tmp=file+'.'+randomUUID()+'.tmp';
  writeFileSync(tmp,JSON.stringify(plan),'utf8');renameSync(tmp,file);
  return plan;
}
function fields(input){
  const goal=text(input.goal,2000,'任务目标'),acceptance=text(input.acceptance??'',2000,'验收标准');
  const target=text(input.target??'',500,'交付路径').replace(/\\/gu,'/');
  const projectRoot=input.projectRoot===undefined || input.projectRoot===null || input.projectRoot==='' ? null : text(input.projectRoot,2048,'项目根目录').replace(/\\/gu,'/');
  check(!projectRoot || isAbsolute(projectRoot),'项目根目录必须是明确的绝对路径。');
  check(goal,'请写下本次任务的目标。');
  check(!target || (!/[<>:"|?*\x00-\x1f]/u.test(target) && target.split('/').every(p=>p&&!p.startsWith('.')&&!/^(?:node_modules|credentials?|secrets?)(?:\.|$)/iu.test(p))),'请填写工作区内可交付的相对文件名。');
  const raw=input.questions??[];
  check(Array.isArray(raw)&&raw.length<=6,'待澄清问题最多六个。');
  const questions=raw.map(v=>text(v,300,'待澄清问题')).filter(Boolean);
  const modules=input.modules??[];
  check(Array.isArray(modules) && modules.length<=8 && modules.every(m=>typeof m==='string' && /^[a-z][a-z0-9._-]{1,80}$/u.test(m)),'所选模块无效。');
  return {goal,acceptance,target,questions,modules:[...new Set(modules)].sort(),...(projectRoot?{projectRoot}:{})};
}
const sameBrief=(a,b)=>a.goal===b.goal&&a.acceptance===b.acceptance&&a.target===b.target&&(a.projectRoot??null)===(b.projectRoot??null)&&JSON.stringify(a.modules??[])===JSON.stringify(b.modules??[]);
const same=(a,b)=>sameBrief(a,b)&&JSON.stringify(a.planningReference??null)===JSON.stringify(b.planningReference??null)&&JSON.stringify(a.reviewSop??null)===JSON.stringify(b.reviewSop??null);
function briefKey(p) {
  return createHash('sha256').update(JSON.stringify([p.goal,p.acceptance,p.target,p.projectRoot??null,p.modules??[],
    ...(p.reviewSop?[p.reviewSop]:[])])).digest('hex');
}
function requestedReviewSop(session,user) {
  // Only an explicit first line in the live user's own text opts in. Descriptions,
  // attached documents and model arguments cannot select an alternate SOP.
  const content=session.eventAt(user.seq)?.data?.content,words=userText(content);
  if(!words&&Array.isArray(content)&&content[0]?.type==='text'&&
    typeof content[0].text==='string'&&/^云舒审核选段[：:]/u.test(content[0].text.trimStart()))
    throw Error('请用纯文字发送审核选段指令，不要附带文件。');
  const first=words.split(/\r?\n/u,1)[0];
  if(!/^云舒审核选段[：:]/u.test(first))return null;
  const match=/^云舒审核选段：([a-z0-9]+(?:-[a-z0-9]+)*) ｜ ([^｜\r\n]+)$/u.exec(first);
  check(match&&match[1].length<=64&&match[2].length<=80&&match[2].trim()===match[2]&&
    !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(match[2]),'审核选段格式为「云舒审核选段：技能名 ｜ 二级标题」。');
  return {name:match[1],section:match[2]};
}
function publicPlan(plan) {
  if (!plan) return null;
  const {turnAdmissions,...result}=plan;
  return result;
}
export function chatPlanBridge(servicePromise,{authorizeReview,resolveReview}={}){
  const working=new Map();
  const owners=new WeakMap();
  // A claim is a short-lived coordination lease. It survives the tool call
  // that starts a ticket and is cleared as soon as that ticket reaches a
  // terminal or explicitly paused state.
  const claims=new WeakMap();
  function latestOwnUserEvent(session){
    const nodes=session?.surface?.nodes??[];
    for(let i=nodes.length-1;i>=0;i--){
      const seq=nodes[i],event=session.eventAt(seq);
      if(event?.type==='user/message'&&session.isOwnSeq(seq))return {seq,event};
    }
    return null;
  }
  function rememberClaim(session,messageId,runId){
    const previous=claims.get(session),runIds=new Set(previous?.runIds??[]);
    if(typeof runId==='string'&&runId)runIds.add(runId);
    owners.set(session,messageId);
    claims.set(session,{messageId,runIds});
  }
  function terminal(result){
    return ['blocked','failed','paused','approved','reported','decision_declined'].includes(result?.phase);
  }
  function serial(root,fn){
    const before=working.get(root)??Promise.resolve();
    const next=before.catch(()=>{}).then(fn);
    working.set(root,next);return next.finally(()=>{if(working.get(root)===next)working.delete(root);});
  }
  async function send(api,engine,agent,root,plan,signal){
    savePlan(root,plan);
    const p={requestId:plan.id,goal:plan.goal,acceptance:plan.acceptance,target:plan.target,modules:plan.modules,...(plan.projectRoot?{projectRoot:plan.projectRoot}: {})};
    const result=plan.planningReference?await api.createWithPlanningReference(engine,agent,p,plan.planningReference,signal):plan.reviewSop?await api.createReviewSelected(engine,agent,{...p,reviewSop:plan.reviewSop,reviewSopOrigin:plan.reviewSopOrigin},signal):
      await api.action(engine,agent,'create',p,signal);
    const saved=savePlan(root,{...plan,state:'dispatched',runId:result.id});
    return {...publicPlan(saved),...await api.route(engine,agent,{runId:result.id,action:'dispatch'},signal),id:saved.id};
  }
  return {
    view:root=>publicPlan(readPlan(root)),
    ownsTurn(session){
      const latest=latestOwnUserEvent(session),claim=claims.get(session);
      if(!latest||!claim||owners.get(session)!==claim.messageId)return false;
      const source=latest.event.data.source;
      if(source?.kind==='yunshu-task-board' || source?.rpcId?.startsWith('ys-task:'))
        return typeof source.runId==='string'&&claim.runIds.has(source.runId);
      return source?.kind==='user'&&claim.messageId===latest.event.data.id;
    },
    claimTurn(session,runId){
      try{
        const latest=latestOwnUserEvent(session),source=latest?.event.data.source;
        if(source?.kind==='yunshu-task-board' || source?.rpcId?.startsWith('ys-task:')){
          if(source.runId)rememberClaim(session,latest.event.data.id,runId??source.runId);
          return;
        }
        rememberClaim(session,currentUser(session).id,runId);
      }catch{}
    },
    releaseTurn(session){owners.delete(session);claims.delete(session);},
    recordOutcome(session,result){
      const claim=claims.get(session);
      if(!claim)return;
      if(result?.runId)claim.runIds.add(result.runId);
      if(terminal(result))this.releaseTurn(session);
    },
    async fromChat(engine,agent,input,signal){
      this.claimTurn(agent.session);
      const api=await servicePromise,root=api.scope(engine,agent.session);
      return serial(root,async()=>{
        signal?.throwIfAborted();
        const user=currentUser(agent.session),p=fields(input),old=readPlan(root);
        check(!Object.hasOwn(input,'reviewSop')&&!Object.hasOwn(input,'reviewSopExcerpt'),'审核选段只能来自本轮用户原话。');
        check(['clarify','dispatch'].includes(input.stage),'需要选择澄清或派单。');
        check(!input.planId || input.planId===old?.id,'这张草案已经更换，请读取当前任务台。');
        const session=agent.session,selection=requestedReviewSop(session,user);
        if(Object.hasOwn(input,'planningReference'))throw Error('规划材料只能引用实际取回的来源。');
        if(input.referenceUrl!==undefined || input.referenceLine!==undefined){
          check(input.stage==='dispatch' && !input.planId && !selection && !p.questions.length && !p.modules.length &&
            !p.projectRoot && p.acceptance && !requiresFinalOwner({target:p.target,goal:{acceptance:p.acceptance}}),'规划引用只用于原项目首次普通派单。');
          const ref=planningSource(session,user,input.referenceUrl,input.referenceLine).reference;
          p.projectRoot=taskWorkspace(null,session.header.cwd);
          p.planningReference=ref;
        }
        // Changing evidence must not create a second ticket for the very same brief.
        if(old && old.sourceId===user.id && sameBrief({...old,projectRoot:null},{...p,projectRoot:null}) &&
           (p.planningReference || old.planningReference))check(same(old,p),'原单的规划资料已绑定；保留原单，不重新派发。');
        if(old?.planningReference && !p.planningReference &&
            (input.planId===old.id || input.newTask!==true && sameBrief({...old,projectRoot:null},{...p,projectRoot:null})))
          throw Error('原单已绑定规划引用，请按原单编号接续；不另建无来源的工单。');
        if(selection){
          check(input.stage==='dispatch'&&!input.planId&&!p.projectRoot&&!p.modules.length&&!p.questions.length&&p.acceptance&&
            isRootChat(session)&&typeof authorizeReview==='function'&&typeof resolveReview==='function'&&
            typeof api.createReviewSelected==='function','审核选段仅支持当前项目原主聊天中首次派发的普通工单。');
          check(!requiresFinalOwner({target:p.target,goal:{acceptance:p.acceptance}}),
            '需本人终验的成品暂不支持外置审核选段，未创建工单。');
          const live=()=>{
            signal?.throwIfAborted();
            const grant=authorizeReview(agent);
            check(grant?.sessionId===session.id&&grant.messageId===user.id&&grant.sourceSeq===user.seq&&agent.session===session,
              '原主聊天用户回合已变化，未绑定审核选段。');
            return grant;
          };
          const grant=live(),projectRoot=taskWorkspace(null,session.header.cwd);
          const {name,section,sourceSha256,excerptSha256}=await resolveReview(agent,projectRoot,selection,signal);
          live();
          check(taskWorkspace(null,session.header.cwd)===projectRoot,'当前项目已变化，未绑定审核选段。');
          check(name===selection.name&&section===selection.section&&[sourceSha256,excerptSha256].every(v=>typeof v==='string'&&/^[a-f0-9]{64}$/u.test(v)),
            '无法核对当前项目审核选段。');
          p.reviewSop={name,section,sourceSha256,excerptSha256};
          p.reviewSopOrigin=grant;
          p.projectRoot=projectRoot;
          if(old?.reviewSop&&old.sourceId===user.id){
            check(same(old,p),'本次用户消息已绑定另一版审核依据，未改写原工单。');
          }
        }else if(old?.reviewSop&&(input.planId===old.id||input.newTask!==true&&sameBrief({...old,projectRoot:null},{...p,projectRoot:null}))){
          throw Error('保留原单的审核选段。请使用原工单编号接续，不另立普通工单。');
        }
        if(old?.state==='dispatching'){
          check(same(old,p),'上次派单正在恢复，请先核对原任务。');
          const result=await send(api,engine,agent,root,old,signal);
          this.recordOutcome(agent.session,result);
          return result;
        }
        const inTurn=old?.sourceId===user.id;
        const turnAdmissions=inTurn?{...old.turnAdmissions}:{};
        if(old?.state==='dispatched'){
          if(same(old,p) && (inTurn || input.planId===old.id || (input.stage==='dispatch' && input.newTask!==true))){
          const board=await api.route(engine,agent,{runId:old.runId,action:'dispatch'},signal);
          this.recordOutcome(agent.session,board);
            return {...publicPlan(old),...board,id:old.id};
          }
          check(!input.planId,'旧票已派发，不能覆盖它的范围。需要另一张票时请省略 planId 并指定 newTask:true。');
          if(inTurn) turnAdmissions[briefKey(old)]={id:old.id,runId:old.runId,revision:old.revision,...(old.planningReference?{planningReference:old.planningReference}:{})};
        }
        const previous=turnAdmissions[briefKey(p)];
        if(previous && input.stage==='dispatch' && !input.planId){
          check(!p.questions.length,'派单前请解决待澄清问题。');
          check(JSON.stringify(p.planningReference??null)===JSON.stringify(previous.planningReference??null),'本次用户回合已有不同依据的原单。');
           const board=await api.route(engine,agent,{runId:previous.runId,action:'dispatch'},signal);
           this.recordOutcome(agent.session,board);
          return {...p,...previous,state:'dispatched',sourceId:user.id,sourceSeq:user.seq,...board,id:previous.id};
        }
        if(old?.state==='dispatched' && inTurn)
          check(input.newTask===true,'同一条用户指令已派过一张票。若用户要求按不同目标、验收标准或交付范围另建，请使用 newTask:true 并省略旧 planId；原票不会自动重跑。');
        if(old?.state==='manual' && (input.planId===old.id || input.newTask!==true || (inTurn && same(old,p))) && input.stage==='dispatch'){
          check(same(old,p) && !p.questions.length,'这张草案已由用户修订。请用 yunshu_task_current 读取原票，按当前版本派发。');
         const result=await send(api,engine,agent,root,{...old,state:'dispatching'},signal);
         this.recordOutcome(agent.session,result);
         return result;
        }
        const draft=old?.state==='clarifying'?old:null;
        check(!p.planningReference||!draft,'请先处理当前草案，不将新资料追加入旧单。');
        check(!selection||!draft,'先处理当前澄清草案；不把原草案改成选段工单。');
        const awaiting=draft?.awaitingReplyTo ?? (draft?.questions.length?draft.sourceId:null);
        if(input.stage==='dispatch'){
          check(p.acceptance && !p.questions.length,'派单前要写明验收标准并解决待澄清问题。');
          check(awaiting!==user.id,'请先在主聊天听取用户对待澄清问题的答复。');
        }else if(awaiting===user.id && !p.questions.length){
          p.questions=draft.questions;
        }
        const id=draft?.id??uuidFor(agent.session.id+'\0'+user.id+'\0'+briefKey(p));
        const plan={...p,id,sourceId:user.id,sourceSeq:user.seq,revision:(draft?.revision??0)+1,
          awaitingReplyTo:input.stage==='clarify' && (!draft || p.questions.length || awaiting===user.id)?user.id:null,
          ...(Object.keys(turnAdmissions).length?{turnAdmissions}:{}),
          ...(old?.state==='dispatched' && inTurn?{previousRunId:old.runId}:{}),
          state:input.stage==='dispatch'?'dispatching':'clarifying',runId:null};
        if(input.stage==='clarify'){
          const draft=publicPlan(savePlan(root,plan));
          this.releaseTurn(agent.session);
          return draft;
        }
         const result=await send(api,engine,agent,root,plan,signal);
         this.recordOutcome(agent.session,result);
         return result;
      });
    },
    async createEdited(engine,agent,input,signal){
      const api=await servicePromise,root=api.scope(engine,agent.session);
      return serial(root,async()=>{
        const old=readPlan(root);
        check(old?.id===input.draftId && old.revision===input.draftRevision,'主聊天已经更新了草案，请先核对最新内容。');
        check(old.state==='clarifying' || old.state==='manual','这张任务已在主聊天派发。');
        const p=fields({...input,modules:input.modules??old.modules});
        check(p.acceptance,'请填写验收标准。');
        if(old.state==='manual'){
          check(same(old,p),'这张草案已被手动采用，请在原任务中修订。');
          return {id:old.runId};
        }
        const result=await api.action(engine,agent,'create',{...p,requestId:old.id},signal);
        savePlan(root,{...old,...p,state:'manual',runId:result.id});
        return result;
      });
    }
  };
}

