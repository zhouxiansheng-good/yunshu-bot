import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { uuidFor } from './chat-plan.mjs';
import {fieldRemainder,userText} from './goal-business.mjs';
import {directUser} from './goal-host.mjs';
import {correctionSpec} from './goal-correction.mjs';
import {checkFollowPlan,followSpec,matchesFollow} from './goal-followup.mjs';
import {periodSpec,matchesPeriod} from './goal-recurrence.mjs';
import { petTaskReader } from './pet-tasks.mjs';
import { projectSessionOverview } from './bot-session-overview.mjs';
import {rereadPlanningSource} from './bot-planning-reference.mjs';
import { roleVersion, roleView, ticketPaused, pauseTicket, trackRoleInvocation, runRoleFlow, approvedDelivery, approvedDeliveryMetadata, finalOwnerGate, reviewedFinalPreview, linkChild, setCorrections, markReported, recordWriterHandoffReadback, recordNativeExecutionReadback, reviewSourceResumeCommand } from './role-flow.mjs';
import { runUnited } from './task-engine/bin/task-actions-consumer.mjs';
import {canonical,LedgerV2,unitedCommandHeld} from './task-engine/bin/ledger-v2.mjs';
import {reviewSopFor} from './task-engine/bin/receipt-generation.mjs';
import { readPanelLedger } from './task-engine/bin/panel-control.mjs';
import { hashFile, readReceived, reviewRefs } from './task-engine/bin/verdict-evidence.mjs';
import { reduce, diffState } from './task-engine/bin/reducer.mjs';
import { readPanelPlan } from './task-engine/bin/panel-plan.mjs';
import { followPredecessorChanged, validateGoalAdmission } from './goal-admission.mjs';
import {acceptChoice,choiceForPlanning,choiceRevision,choiceView,choiceViews,inspectChoice,isRootChat,openChoice,waitingChoiceCandidates} from './human-choice.mjs';
import {acceptFinalQuality,openFinalQuality,qualityCard,waitingQualityCandidates} from './final-quality-chat.mjs';
import {requiresFinalOwner,ownerCloseoutKey} from './creative-final-policy.mjs';
import {requireWitnessedReview,withHostedReview} from './host-review-witness.mjs';
import {hostedDeliveryPath,hostedRoleReceipt} from './role-receipt-journal.mjs';
import { taskWorkspace } from './project-root.mjs';
import { claimRoleLease } from './role-lease.mjs';
import {narrationHostRoute} from './narration-host.mjs';
import {narrationSampleHostRoute} from './narration-sample-host.mjs';
import {narrationManuscriptHostRoute,narrationManuscriptProposalHostRoute,narrationManuscriptProposalViewHostRoute,narrationManuscriptReceiptRoute,narrationWitnessProposalHostRoute,narrationManuscriptSourceRoute} from './narration-manuscript-host.mjs';
import {visibleNarrationManuscript} from './narration-manuscript-journal.mjs';
import {previewSnapshot} from './ticket-preview.mjs';
import {chatMediaRoute} from './chat-media-route.mjs';
import {readVerifiedDeliveryText} from './ticket-media-artifact.mjs';
import {narrationCandidateView} from './narration-revision.mjs';
import {narrationEarlyStatus} from './narration-listening-observation.mjs';
import {narrationImpactPreview} from './narration-impact-preview.mjs';

const cli = fileURLToPath(new URL('./task-engine/bin/united.mjs',import.meta.url));
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu;
const runPattern = /^r-ui-[a-f0-9-]{36}$/u;
const taskPrompt = /^ys-task:(r-ui-[a-f0-9-]{36}):(m-[\w-]+):([a-f0-9-]{36})$/u;
const sha = b => createHash('sha256').update(b).digest('hex');
const json = file => JSON.parse(readFileSync(file,'utf8'));
const need = (condition,message) => { if (!condition) throw Error(message); };
function atom(file,bytes) {
  if (existsSync(file) && readFileSync(file).equals(Buffer.from(bytes))) return;
  const temp = file + '.' + randomUUID() + '.part';
  writeFileSync(temp,bytes); renameSync(temp,file);
}
function relativeFile(value) {
  if (value === '') return '';
  need(typeof value === 'string' && value.length<=500 && !isAbsolute(value) && !/[<>:"|?*\x00-\x1f]/u.test(value),'请填写工作区内的相对文件名。');
  const parts=value.replace(/\\/gu,'/').split('/');
  need(parts.every(s=>s && !s.startsWith('.') && !/^(?:node_modules|credentials?|secrets?)(?:\.|$)/iu.test(s)),'请填写工作区内可交付的文件名。');
  return parts.join('/');
}
function scope(engine,session) {
  const cwd=session?.header?.cwd;
  need(engine && typeof cwd==='string' && isAbsolute(cwd) && typeof session.id==='string','请先在工作区打开会话。');
  const key=sha(resolve(cwd)+'\0'+session.id);
  return join(engine,'sessions',key);
}
const initial=(_header,inherited)=>({inherited,turn:null,active:[],other:false,rows:{}});
function queue(s,message,status) {
  const rpc=message?.source?.kind==='user' && message.source.rpcId;
  const m=typeof rpc==='string' && taskPrompt.exec(rpc);
  if(!m) return s;
  const former=s.rows[rpc];
  if(status==='queued' && former) return s;
  const row={rpc,run:m[1],mid:m[2],status,turn:status==='running'?s.turn:null,answerSeq:null};
  return {...s,rows:{...s.rows,[rpc]:row}};
}
export function foldTaskTurn(s,e) {
  if(e.seq<s.inherited)return s;
  const d=e.data;
  if(e.type==='agent/inbox/spliced' && d.target==='next-turn')
    return (d.inserted??[]).reduce((state,msg)=>queue(state,msg,'queued'),s);
  if(e.type==='turn/start')return {...s,turn:d.turn,active:[],other:false};
  if(s.turn==null)return s;
  if(e.type==='user/message' && d.source?.kind==='user'){
    const next=queue(s,d,'running');
    return next===s?{...s,other:true}:{...next,active:[...new Set([...s.active,d.source.rpcId])]};
  }
  if(!s.active.length)return e.type==='turn/end'?{...s,turn:null}:s;
  if(d.turn===s.turn && s.active.length===1 && !s.other && ['tool/call','tool/result'].includes(e.type)){
    const key=s.active[0],row=s.rows[key],calls={...row.extCalls};
    if(e.type==='tool/call'){
      if(!/^yunshu_ext_[a-z][a-z0-9_]{1,45}$/u.test(d.name))return s;
      calls[d.callId]={seq:e.seq,step:d.step,tool:d.name};
      return {...s,rows:{...s.rows,[key]:{...row,extCalls:calls}}};
    }
    const msg=d.message,call=calls[msg?.toolCallId];
    if(!call || call.step!==d.step || msg.source?.kind!=='tool' || msg.source.callId!==msg.toolCallId ||
       e.surfaceOp!=='append' || e.sourceEventSeqs?.length!==1 || e.sourceEventSeqs[0]!==call.seq)return s;
    delete calls[msg.toolCallId];
    const result=d.meta?.yunshuExtension;
    const verified=(!msg.isError && !d.error && typeof result?.capability==='string' && Array.isArray(result.artifacts))
      ? result.artifacts.slice(0,32).filter(a=>typeof a?.path==='string' && typeof a.mime==='string' &&
          Number.isSafeInteger(a.bytes) && a.bytes>=0 && /^[a-f0-9]{64}$/u.test(a.sha256))
        .map(a=>({...a,capability:result.capability,tool:call.tool,resultSeq:e.seq,callSeq:call.seq})) : [];
    return {...s,rows:{...s.rows,[key]:{...row,extCalls:calls,artifacts:[...(row.artifacts??[]),...verified].slice(-128)}}};
  }
  if(d.turn!==s.turn || !['assistant/message','turn/end'].includes(e.type))return s;
  const rows={...s.rows};
  if(e.type==='assistant/message'){
    const blocks=d.message?.content??[];
    if(d.interrupted || blocks.some(b=>b.type==='tool-call') || !blocks.some(b=>b.type==='text' && b.text.trim()))return s;
    for(const key of s.active)rows[key]={...rows[key],answerSeq:e.seq};
    return {...s,rows};
  }
  for(const key of s.active){
    const r=rows[key];
    rows[key]={...r,status:d.reason?.kind==='completed' && !s.other && s.active.length===1 && r.answerSeq!=null?'answered':'stopped'};
  }
  return {...s,rows,turn:null,active:[],other:false};
}

function ticket(root,id,ledger=readPanelLedger(root),{showCommitHold=false}={}) {
  need(runPattern.test(id),'任务编号无效。');
  const dir=join(root,'runs',id);
  const frames=ledger?.framesOf(id);
  const goal=json(join(dir,'goal.json')), state=json(join(dir,'state.json'));
  need(frames?.[0]?.op==='new' && goal.panel?.requestId && frames[0].payload.panel?.requestId===goal.panel.requestId &&
    ['target','workflow','parentId','reviewId','followRoot'].every(k=>frames[0].payload.panel[k]===goal.panel[k]) &&
    (frames[0].payload.panel.projectRoot??null)===(goal.panel.projectRoot??null) && frames[0].payload.acceptance===goal.acceptance && state.run_id===id,'任务原票不完整，请刷新后重试。');
  const original=frames[0].payload;
  need(original.panel.finalAcceptance===goal.panel.finalAcceptance&&[undefined,'owner'].includes(original.panel.finalAcceptance),'成品验收策略与原票不一致。');
  need(JSON.stringify(original.panel.modules??[])===JSON.stringify(goal.panel.modules??[]),'模块清单与原工单不符。');
    need(JSON.stringify(original.panel.scheduleDraft??null)===JSON.stringify(goal.panel.scheduleDraft??null),'定时草案与原工单不符。');
    need(JSON.stringify(original.panel.recurrenceDraft??null)===JSON.stringify(goal.panel.recurrenceDraft??null),'周期草案与原工单不符。');
  need(JSON.stringify(original.panel.planningReference??null)===JSON.stringify(goal.panel.planningReference??null),'规划引用与原工单不符。');
  for(const key of ['reviewSop','reviewSopOrigin'])
    need(JSON.stringify(original.panel[key]??null)===JSON.stringify(goal.panel[key]??null),'审核选段与原工单不符。');
  need(original.goal===goal.goal && original.goal_id===goal.goal_id && original.goal_rev===goal.revision,
    '任务缓存与原始账本不一致，请先核对原票。');
  const drift=diffState(reduce(frames).state,state).length!==0;
  const ledgerProjectionPending=drift&&showCommitHold&&goal.panel.workflow===roleVersion&&unitedCommandHeld(root);
  need(!drift||ledgerProjectionPending,'任务缓存与原始账本不一致，请先核对原票。');
  // Only non-mutating/status-only callers may hold an earlier snapshot. No
  // effective plan or action can be inferred from this cache until it aligns.
  const plan=ledgerProjectionPending?null:readPanelPlan(dir,frames);
  return {id,dir,frames,goal,state,engineRoot:root,ledgerProjectionPending,target:goal.panel.target,projectRoot:goal.panel.projectRoot??null,title:plan?.goal||goal.goal,steps:plan?[...plan.steps.values()]:[]};
}
function latest(t,role,op='dispatch'){
  return t.frames.findLast(f=>f.op===op && (op==='dispatch'?f.payload.part:f.payload.from)===role)?.payload;
}
function attemptFor(handle,session,t){
  const m=latest(t,'builder')?.message_id;
  if(!m)return null;
  return Object.values(handle.stateOf(session).rows).filter(r=>r.run===t.id && r.mid===m).at(-1);
}
function currentReceipt(t,role){
  const sent=latest(t,role),received=latest(t,role,'recv');
  return sent && received?.parent_id===sent.message_id?received:null;
}
function staleContract(t){
  const sent=t.frames.findLast(f=>f.op==='dispatch' && f.payload.part==='builder');
  return sent && t.frames.some(f=>f.op==='revise' && f.seq>sent.seq);
}
function status(t,attempt) {
  if(t.state.status==='done')return 'done';
  if(staleContract(t))return 'stale';
  if(currentReceipt(t,'builder'))return 'review';
  return attempt?.status??'ready';
}
function command(root,args,input) { return runUnited(root,args,cli,input); }
function goalArgs(root,ticketId,admission,commandName,child) {
  if(!admission)return ['--manual'];
  try{
    validateGoalAdmission({engineRoot:root,engineScope:admission.engineScope,objectiveId:admission.objectiveId,
      operationId:admission.operationId,contractDigest:admission.contractDigest,ownerEpoch:admission.ownerEpoch,ticketId,command:commandName,child});
  }catch(error){
    if(error?.code===followPredecessorChanged)admission.holdPredecessor?.();
    throw error;
  }
  return ['--goal-scope',admission.engineScope,'--goal-objective',admission.objectiveId,
    '--goal-operation',admission.operationId,'--goal-contract',admission.contractDigest,'--goal-epoch',String(admission.ownerEpoch)];
}
function dispatch(root,t,role,label,actionId='main-'+role+'-'+t.id,admission,builtinReviewSop,reviewSopReference) {
  const expectedSop=reviewSopFor(builtinReviewSop??undefined,reviewSopReference);
  const prior=latest(t,role);
  if(!prior||prior.action_id!==actionId)command(root,['dispatch','--run',t.id,'--part',role,'--objective',label,...goalArgs(root,t.id,admission,'dispatch'),
    '--action-id',actionId,...(builtinReviewSop?['--review-sop-sha256',builtinReviewSop]:[]),
    ...(reviewSopReference?['--review-sop-ref-json',JSON.stringify(reviewSopReference)]:[])]);
  const sent=latest(ticket(root,t.id),role);
  need(sent?.message_id,'派单未获确认。');
  if(canonical(sent.review_sop??null)!==canonical(expectedSop))
    throw Object.assign(Error('已有派单的审核 SOP 与当前不符，保留旧派单，不重复启动成员。'),{retryable:false});
  return sent.message_id;
}
function receive(root,t,role,mid,kind,statement,evidence,origin,admission,delivery){
  const args=goalArgs(root,t.id,admission,'recv');
  return hostedRoleReceipt({ticket:t,role,mid,kind,statement,evidence,origin,admission,delivery,
    submit:file=>command(root,['recv','--run',t.id,'--file',file,...args])});
}
function actualFile(cwd,name){
  const root=realpathSync(cwd),file=realpathSync(resolve(root,relativeFile(name)));
  const rel=relative(root,file);
  need(rel && !isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+sep) && statSync(file).isFile(),'交付文件已经移出工作区。');
  return file;
}

const hashPattern=/^[a-f0-9]{64}$/u;
const finalScopePending='暂无本版完整成品的原聊验收请求，不能把样片或阶段选择当成品满意。请核对原票的完整成品范围、目标文件和已审核回执。';
const installationIdPattern=/^install-[a-f0-9]{64}$/u;
const installationFields=['runId','reviewId','relativePath','path','kind','name','scope','sourceSha256','targetSha256','target','status','discovered','backup','unchanged'];
const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);
function localPath(value) {
  need(typeof value==='string' && value.length<=2048 && isAbsolute(value) &&
    !/^(?:\\\\|\/\/)/u.test(value) && !/[\x00-\x1f\x7f]/u.test(value),'安装位置必须是本机绝对路径。');
  return resolve(value);
}
function installationPayload(input) {
  need(object(input) && Object.keys(input).every(key=>installationFields.includes(key)),'安装回执包含不支持的字段。');
  need(runPattern.test(input.runId) && typeof input.reviewId==='string' && input.reviewId.length<=140 &&
    input.reviewId.length>0 && !/[\x00-\x1f\x7f]/u.test(input.reviewId),'安装回执缺少原工单或审核编号。');
  need(['skill','plugin'].includes(input.kind),'未知安装类型。');
  const namePattern=input.kind==='skill'?/^[a-z0-9]+(?:-[a-z0-9]+)*$/u:/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;
  need(typeof input.name==='string' && input.name.length<=(input.kind==='skill'?64:160) && namePattern.test(input.name) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(input.name),'安装名称无效。');
  need(typeof input.scope==='string' && /^[a-z][a-z0-9-]{0,31}$/u.test(input.scope),'安装范围标识无效。');
  const path=relativeFile(input.relativePath??input.path);
  need(path && (input.path===undefined || relativeFile(input.path)===path),'安装来源路径无效或不一致。');
  need(hashPattern.test(input.sourceSha256) && (input.targetSha256===null || hashPattern.test(input.targetSha256)),
    '安装回执缺少有效的文件摘要。');
  need(['prepared','installed','failed','rolled_back'].includes(input.status) && typeof input.discovered==='boolean' &&
    (input.unchanged===undefined || typeof input.unchanged==='boolean'),'安装状态无效。');
  const target=localPath(input.target);
  if(input.kind==='skill')need(basename(target).toLowerCase()==='skill.md','技能安装目标必须是 SKILL.md。');
  need(!['prepared','installed'].includes(input.status) || input.targetSha256===input.sourceSha256,'安装后的文件摘要与审核来源不一致。');
  need(input.status!=='prepared' || input.discovered===false,'安装准备回执不能声称已被宿主发现。');
  let backup=null;
  if(input.backup!==null){
    need(object(input.backup) && Object.keys(input.backup).length===2 && Object.hasOwn(input.backup,'path') &&
      hashPattern.test(input.backup.sha256),'安装备份回执无效。');
    backup={path:localPath(input.backup.path),sha256:input.backup.sha256};
  }
  return {runId:input.runId,reviewId:input.reviewId,relativePath:path,kind:input.kind,name:input.name,scope:input.scope,
    sourceSha256:input.sourceSha256,targetSha256:input.targetSha256,target,status:input.status,discovered:input.discovered,backup};
}
function installationKey(value) {
  const target=process.platform==='win32'?value.target.toLowerCase():value.target;
  return 'install-'+sha(JSON.stringify([value.runId,value.kind,value.name,value.scope,target]));
}
function optionalService(ctx,name) {
  const shape={sessionQuery:'listSessions',sessionProjections:'register',agents:'get'}[name];
  let value;
  try { value=typeof ctx?.get==='function' ? ctx.get(name) : undefined; } catch {}
  if(value && (!shape || typeof value[shape]==='function')) return value;
  try {
    value=ctx?.[name];
    if(value && (!shape || typeof value[shape]==='function')) return value;
  } catch {}
  return undefined;
}
function fallbackProjection(spec) {
  const states=new Map();
  const keyOf=session=>session?.id ?? session;
  const stateOf=session=>{
    const key=keyOf(session);
    if(!states.has(key)) states.set(key,spec.init(session?.header,0));
    return states.get(key);
  };
  return {
    stateOf,
    apply(session,event) {
      const next=spec.apply(stateOf(session),event);
      states.set(keyOf(session),next);
      return next;
    },
  };
}
function readInstallationJournal(t) {
  const filename=join(t.dir,'installation.json');
  if(!existsSync(filename))return {schema:1,runId:t.id,installations:[]};
  const stat=lstatSync(filename);
  need(stat.isFile() && !stat.isSymbolicLink() && stat.size<=2*1024*1024,'安装回执文件无法核对。');
  const {digest,...document}=json(filename);
  need(Object.keys(document).every(key=>['schema','runId','installations'].includes(key)) && document.schema===1 && document.runId===t.id && Array.isArray(document.installations) &&
    document.installations.length<=64 && digest===sha(JSON.stringify(document)),'安装回执摘要或原票不匹配。');
  const ids=new Set();
  for(const entry of document.installations){
    need(object(entry) && Object.keys(entry).every(key=>['installationId','history'].includes(key)) && installationIdPattern.test(entry.installationId) && !ids.has(entry.installationId) &&
      Array.isArray(entry.history) && entry.history.length>0 && entry.history.length<=128,'安装回执列表无效。');
    ids.add(entry.installationId);
    for(let index=0;index<entry.history.length;index++){
      const attempt=entry.history[index],{digest:signature,...body}=attempt;
      need(Object.keys(body).every(key=>[...installationFields.filter(key=>!['path','unchanged'].includes(key)),'sequence','at','deliveryDigest'].includes(key)) &&
        body.sequence===index+1 && body.runId===t.id && hashPattern.test(body.deliveryDigest) &&
        typeof body.at==='string' && new Date(body.at).toISOString()===body.at &&
        signature===sha(JSON.stringify(body)),'安装尝试回执无法核对。');
      const payload=installationPayload(Object.fromEntries(installationFields.filter(key=>key!=='path' && key!=='unchanged').map(key=>[key,body[key]])));
      need(installationKey(payload)===entry.installationId,'安装目标与回执编号不匹配。');
    }
  }
  return document;
}
function observedFile(filename,expected) {
  try {
    let node=parse(filename).root;
    for(const part of relative(node,filename).split(sep)){
      node=join(node,part);
      const stat=lstatSync(node,{throwIfNoEntry:false});
      if(!stat)return {targetMatches:false,observedStatus:'missing'};
      if(stat.isSymbolicLink())return {targetMatches:false,observedStatus:'unavailable'};
    }
    if(!lstatSync(filename).isFile())return {targetMatches:false,observedStatus:'unavailable'};
    if(!expected)return {targetMatches:false,observedStatus:'unverified'};
    const matched=hashFile(filename)===expected;
    return {targetMatches:matched,observedStatus:matched?'verified':'changed'};
  } catch {return {targetMatches:false,observedStatus:'unavailable'};}
}
function installationReceipts(t) {
  return readInstallationJournal(t).installations.map(entry=>{
    const current=entry.history.at(-1);
    const observation=observedFile(current.target,current.targetSha256);
    return {...current,installationId:entry.installationId,attempts:entry.history.length,...observation,
      ...(current.backup?{backupMatches:observedFile(current.backup.path,current.backup.sha256).targetMatches}:{})};
  });
}
function installationState(t,view) {
  let receipts;
  try {receipts=installationReceipts(t);}
  catch {return {installations:(view.plan?.installations??[]).map(row=>({...row,status:'unavailable',discovered:false,targetMatches:false})),
    installationReceipts:[],installationComplete:!view.plan?.installations?.length,installationError:'安装回执无法核对，请检查原票。'};}
  const installations=(view.plan?.installations??[]).map(row=>{
    const matches=receipts.filter(receipt=>receipt.kind===row.kind && receipt.name===row.name && receipt.scope===row.scope &&
      receipt.relativePath===row.path && receipt.reviewId===view.review?.runId &&
      receipt.deliveryDigest===view.evidence?.digest && receipt.sourceSha256===view.evidence?.files.find(file=>file.path===row.path)?.sha256)
      .sort((a,b)=>a.at.localeCompare(b.at));
    const current=matches.at(-1);
    return {...row,...(current?{installationId:current.installationId,status:current.status,target:current.target,
      sourceSha256:current.sourceSha256,targetSha256:current.targetSha256,discovered:current.discovered,targetMatches:current.targetMatches,
      observedStatus:current.observedStatus}: {status:'pending',discovered:false,targetMatches:false})};
  });
  return {installations,installationReceipts:receipts,
    installationComplete:installations.every(row=>row.status==='installed' && row.discovered && row.targetMatches)};
}
function withInstallationLock(t,work) {
  const filename=join(t.dir,'installation-owner.json'),token=randomUUID();
  if(existsSync(filename)){
    const stat=lstatSync(filename);
    need(stat.isFile() && !stat.isSymbolicLink() && stat.size<=1024,'安装回执写入锁无法核对。');
    const previous=readFileSync(filename,'utf8'),owner=JSON.parse(previous);
    need(Number.isInteger(owner.pid) && owner.pid>0,'安装回执写入锁缺少有效负责人。');
    let alive=true;
    try {process.kill(owner.pid,0);}catch(error){if(error.code==='ESRCH')alive=false;}
    if(!alive && readFileSync(filename,'utf8')===previous)
      renameSync(filename,join(t.dir,'abandoned-installation-owner-'+randomUUID()+'.json'));
  }
  try {writeFileSync(filename,JSON.stringify({pid:process.pid,token}),{flag:'wx'});}
  catch(error){
    if(error.code!=='EEXIST')throw error;
    throw Error('安装回执正在写入，请读取原票后重试记录；不必重新执行工单。');
  }
  try {return work();}
  finally {if(json(filename).token===token)unlinkSync(filename);}
}

function roleJournal(root,id,cwd,admission,{closeoutOnly=false}={}) {
  const current=()=>ticket(root,id);
  const guardReference=(t,reference)=>{
    if(reference===undefined&&t.goal.panel.reviewSop===undefined)return;
    if(!reference||admission||canonical(reference)!==canonical(t.goal.panel.reviewSop)||
      t.frames.some(f=>f.op==='revise'))
      throw Object.assign(Error('审核选段不再匹配原工单版本；保留原单，不推进审核。'),{retryable:false});
  };
  return {
    ...(!admission?{reviewWithWitness:(input,live,run)=>withHostedReview(root,input,live,run)}:{}),
    assignWriter(flow) {
      dispatch(root,current(),'builder','按规划执行 '+flow.plan.runId,'codex-'+id,admission);
    },
    assignReviewer(flow,builtinReviewSop,reviewSopReference) {
      const t=current();
      guardReference(t,reviewSopReference);
      const prior=latest(t,'guardian');
      if(reviewSopReference&&prior){
        if(prior.action_id!=='claude-review-'+id||
          canonical(prior.review_sop??null)!==canonical(reviewSopFor(builtinReviewSop,reviewSopReference)))
          throw Object.assign(Error('已有派单的审核 SOP 与当前不符，保留旧派单，不重复启动成员。'),{retryable:false});
        // Assignment without a cached worker receipt does not prove the call never started.
        throw Object.assign(Error('原审核已派发但回执待核对；没有重复调用审核成员。'),{retryable:false});
      }
      const mid=latest(t,'builder').message_id,proof=hostedDeliveryPath(t,mid);
      const delivery=JSON.stringify(flow.evidence,null,2)+'\n';
      const refs=[{uri:proof,sha256:sha(delivery)},...flow.evidence.files.map(f=>({uri:actualFile(cwd,f.path),sha256:f.sha256}))];
      receive(root,t,'builder',mid,'finding',flow.evidence.text?.slice(0,1600)||'GPT 已交回工单列明的文件。',refs,
        {kind:flow.evidence.provider,runId:flow.evidence.runId,sessionId:flow.evidence.sessionId,digest:flow.evidence.digest},admission,delivery);
      dispatch(root,current(),'guardian','独立审核交付 '+flow.evidence.digest,'claude-review-'+id,admission,builtinReviewSop,reviewSopReference);
    },
    finishReview(flow,builtinReviewSop,reviewSopReference) {
      const t=current();
      guardReference(t,reviewSopReference);
      const record=latest(t,'guardian');
      if(reviewSopReference&&canonical(record?.review_sop??null)!==canonical(reviewSopFor(builtinReviewSop,reviewSopReference)))
        throw Object.assign(Error('已存审核选段与原派单不一致；保留原回执，不推进审核。'),{retryable:false});
      if(t.state.status==='done')return;
      const frozen=record?.review_sop?.sha256;
      if(frozen || flow.review.reviewInputBinding)
        need(frozen && frozen===flow.review.reviewSopSHA256,'审核回执缺失原派单采用的 SOP 依据。');
      const passed=flow.review.decision==='approved';
      const finish=ack=>command(root,['verdict','--run',id,'--select',ack,'--rule','审核成员已按原票验收标准独立审核同一份交付。','--status','done',
        ...(admission?goalArgs(root,id,admission,'verdict'):[])]);
      if(closeoutOnly){
        const ack=currentReceipt(t,'guardian'),gate=finalOwnerGate(t,flow),proof=ack?.provenance;
        need(passed&&gate?.status==='accepted'&&ack?.kind==='ack'&&proof?.mode==='goal-host'&&
          proof.objectiveId===admission.objectiveId&&proof.contractDigest===admission.contractDigest,
          '原工单缺少同次独立审核或本人成品确认，未提交结案。');
        finish(ack.message_id);return;
      }
      if(!admission&&requiresFinalOwner(t,flow))requireWitnessedReview(t.frames,flow);
      const evidence=reviewRefs(t.frames,t.dir,t.state).map(({uri,sha256})=>({uri,sha256}));
      need(evidence.length===flow.evidence.files.length+1,'原账本记录的 GPT 交付与审核范围不匹配。');
      const ack=receive(root,t,'guardian',latest(t,'guardian').message_id,passed?'ack':'decline',flow.review.summary,evidence,
        {kind:flow.review.provider,runId:flow.review.runId,sessionId:flow.review.sessionId,digest:flow.review.binding,issues:flow.review.issues,...(flow.review.reviewSopSHA256?{reviewSopSHA256:flow.review.reviewSopSHA256}:{})},admission);
      // An independent approval records the guardian's ACK but does not sign on behalf of the owner.
      const gate=passed?finalOwnerGate(current(),flow):null;
      if(passed&&gate&&gate.status!=='accepted')return;
      if(passed)finish(ack);
    }
  };
}

function reviewSourceResumeGrant(ctx,agent,t){
  const origin=t.goal.panel.reviewSopOrigin, session=agent.session;
  if(!origin||origin.sessionId!==session.id||!isRootChat(session)||!session.isOwnSeq?.(origin.sourceSeq))return null;
  const original=session.eventAt?.(origin.sourceSeq);
  if(original?.type!=='user/message'||original.data?.id!==origin.messageId||original.data.source?.kind!=='user'||
    original.data.source.principal!==undefined||original.data.source.rpcId?.startsWith('ys-task:'))return null;
  let grant;
  try{grant=directUser(ctx,agent);}
  catch(e){if(!['MAIN_USER_REQUIRED','LIVE_AGENT_REQUIRED','USER_TURN_REQUIRED','USER_SOURCE_UNAVAILABLE'].includes(e?.code))throw e;return null;}
  const latest=session.eventAt(grant.sourceSeq).data;
  return grant.sourceSeq>origin.sourceSeq&&grant.messageId!==origin.messageId&&latest.source.principal===undefined&&
    userText(latest.content)===reviewSourceResumeCommand(t.id)?grant:null;
}
export async function registerSessionTasks(ctx,engineFor) {
  const projectionSpec={key:'yunshuTaskTurns',stateVersion:2,
    stateSchema:z.object({inherited:z.number(),turn:z.number().nullable(),active:z.array(z.string()),other:z.boolean(),rows:z.record(z.string(),z.json())}),
    init:initial,apply:foldTaskTurn};
  const projectionService=optionalService(ctx,'sessionProjections');
  const localProjection=fallbackProjection(projectionSpec);
  const registered=typeof projectionService?.register==='function'
    ? await projectionService.register(projectionSpec) : null;
  // A partially booted Harness still gets a usable task board. The local
  // projection is replaced automatically by the host projection on the next
  // full restart; it only retains in-process state while the service is absent.
  const handle=registered && typeof registered.stateOf==='function' ? registered : localProjection;
  const usingLocalProjection=handle===localProjection;
  // This request belongs to a live session instance, not every mount of its ID.
  const toReport=new WeakMap();
  function requireTasks() {need(ctx.get('yunshuControl')?.enabled('tasks')!==false,'任务台已关闭。');}
  function create(root,p,parent,admission) {
    need(uuid.test(p.requestId),'创建请求编号无效。');
    need([undefined,'owner'].includes(p.finalAcceptance),'只接受加强原票的本人成品验收策略。');
    const target=relativeFile(p.target??'');
    const projectRoot=p.projectRoot===undefined || p.projectRoot===null || p.projectRoot==='' ? null : taskWorkspace(p.projectRoot, null);
    mkdirSync(join(root,'runs'),{recursive:true});
    const relationship=p.followRoot?{followRoot:p.followRoot,requestId:p.requestId}:parent?{parentId:parent.id,reviewId:parent.review.runId}:{};
    command(root,['new','--panel-stdin',...(admission?goalArgs(root,p.followRoot??parent?.id,admission,'new',relationship):[])],JSON.stringify({workflow:roleVersion,requestId:p.requestId,goal:p.goal,accept:p.acceptance,target,modules:p.modules,...(p.finalAcceptance==='owner'?{finalAcceptance:'owner'}:{}),...(p.draftOrigin?{draftOrigin:p.draftOrigin}:{}),...(p.scheduleDraft?{scheduleDraft:p.scheduleDraft}:{}),...(p.recurrenceDraft?{recurrenceDraft:p.recurrenceDraft}:{}),...(p.reviewSop?{reviewSop:p.reviewSop,reviewSopOrigin:p.reviewSopOrigin}:{}),...(p.planningReference?{planningReference:p.planningReference}:{}),...(projectRoot?{projectRoot}:{}),...relationship}));
    return {id:'r-ui-'+p.requestId.toLowerCase()};
  }
  function installationSource(engine,agent,p,signal) {
    requireTasks();signal?.throwIfAborted();
    need(object(p) && Object.keys(p).every(key=>['runId','path'].includes(key)),'安装来源参数无效。');
    const t=ticket(scope(engine,agent.session),p.runId),name=relativeFile(p.path);
    need(name && t.goal.panel.workflow===roleVersion,'安装需要当前会话的原始审核工单。');
    const report=approvedDelivery(t,taskWorkspace(t.projectRoot,agent.session.header.cwd));
    const file=report.delivery.files.find(row=>row.path===name);
    need(file,'此文件不在原票审核通过的交付清单中。');
    const path=actualFile(taskWorkspace(t.projectRoot,agent.session.header.cwd),name);
    need(hashFile(path)===file.sha256,'安装来源已偏离原票审核的文件。');
    signal?.throwIfAborted();
    return {runId:t.id,reviewId:report.review.runId,path,relativePath:name,sha256:file.sha256,goal:t.title,acceptance:t.goal.acceptance};
  }
  async function readChatDeliveryFile(engine,agent,p,signal,{ctx:callContext}={}) {
    requireTasks();
    signal.throwIfAborted();
    const session=agent?.session, inv=callContext?.invocation, req=inv?.request, args=req?.args;
    const action='read-chat-delivery-file';
    need(inv?.peer?.principal?.kind==='owner' && inv.service==='yunshuUnited' &&
      req?.namespace==='yunshuUnited' && req.method==='request' && inv.signal===signal &&
      args?.action===action && args.agentId===session?.id &&
      isRootChat(session) && optionalService(ctx,'agents')?.get?.(agent.id)===agent &&
      object(p) && isDeepStrictEqual(p,args.payload) && Object.keys(p).sort().join(',')==='expectedPreview,path,requestId,runId' &&
      typeof p.runId==='string' && runPattern.test(p.runId) && typeof p.requestId==='string' && uuid.test(p.requestId) &&
      typeof p.expectedPreview==='string' && hashPattern.test(p.expectedPreview) && typeof p.path==='string',
      '只在原主聊天核对当前交付的文件。');
    const load=()=>{
      signal.throwIfAborted();
      if(optionalService(ctx,'agents')?.get?.(agent.id)!==agent)return null;
      const root=scope(engine,session), t=ticket(root,p.runId), view=roleView(t);
      if(t.goal.panel.workflow!==roleVersion || !['approved','reported'].includes(view.phase) ||
        view.leaseHold || view.commandHeld || view.revisionStale || view.audition ||
        previewSnapshot(root,t,view)?.previewBinding!==p.expectedPreview)return null;
      const dir=taskWorkspace(t.projectRoot,session.header.cwd);
      const sessionRoot=resolve(session.header.cwd);
      // Initial preview only opens an artifact inside the current chat's physical workspace.
      if(dir!==sessionRoot || realpathSync(sessionRoot)!==sessionRoot)return null;
      const {delivery}=approvedDeliveryMetadata(t);
      const matches=delivery.files.filter(f=>f.path===p.path);
      if(matches.length!==1 || relativeFile(p.path)!==p.path)return null;
      const {sha256}=matches[0], verdict=t.frames.findLast(f=>f.op==='verdict');
      const builder=currentReceipt(t,'builder'), guardian=currentReceipt(t,'guardian'), expectedPath=resolve(dir,p.path);
      // The flow view is a projection. Require both identical reviewed receipts in the committed verdict.
      if(t.state.status!=='done' || verdict?.payload.status!=='done' || !builder || !guardian ||
        verdict.payload.builder_receipt!==builder.message_id || verdict.payload.guardian_receipt!==guardian.message_id ||
        ![builder,guardian].every(row=>row.evidence?.some(e=>e.uri===expectedPath&&e.sha256===sha256)))return null;
      return {dir,sha256};
    };
    try {
      const before=load();
      if(!before)return null;
      const text=await readVerifiedDeliveryText(before.dir,p.path,before.sha256);
      const after=load();
      if(!after || after.dir!==before.dir || after.sha256!==before.sha256)return null;
      return {runId:p.runId,path:p.path,previewBinding:p.expectedPreview,requestId:p.requestId,sha256:before.sha256,text};
    }catch{signal.throwIfAborted();return null;}
  }
  function installationReceipt(engine,agent,p,signal) {
    requireTasks();signal?.throwIfAborted();
    need(object(p),'安装回执查询参数无效。');
    const byId=Object.hasOwn(p,'installationId');
    need(Object.keys(p).every(key=>(byId?['runId','installationId']:['runId','name','scope','target']).includes(key)) &&
      (byId?installationIdPattern.test(p.installationId):typeof p.name==='string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(p.name) &&
        typeof p.scope==='string' && /^[a-z][a-z0-9-]{0,31}$/u.test(p.scope)),'安装回执查询参数无效。');
    const target=byId?null:localPath(p.target);
    const t=ticket(scope(engine,agent.session),p.runId),view=roleView(t);
    const receipt=installationReceipts(t).find(row=>byId?row.installationId===p.installationId:
      row.kind==='skill' && row.name===p.name && row.scope===p.scope &&
      (process.platform==='win32'?row.target.toLowerCase()===target.toLowerCase():row.target===target));
    if(!byId && !receipt)return null;
    need(receipt && view.review?.decision==='approved' && view.review.runId===receipt.reviewId &&
      view.review.binding===view.evidence?.digest && receipt.deliveryDigest===view.evidence.digest,
      '安装回执不属于当前原票的批准交付。');
    const {digest,...evidence}=view.evidence;
    need(sha(JSON.stringify(evidence))===digest && evidence.files.some(file=>file.path===receipt.relativePath &&
      file.sha256===receipt.sourceSha256),'原票执行回执或安装来源摘要已变化。');
    return receipt;
  }
  function recordInstallation(engine,agent,input,signal) {
    requireTasks();signal?.throwIfAborted();
    const payload=installationPayload(input),t=ticket(scope(engine,agent.session),payload.runId);
    need(t.goal.panel.workflow===roleVersion,'安装需要原始审核工单。');
    const installationId=installationKey(payload);
    let deliveryDigest;
    if(payload.status==='rolled_back'){
      // Rollback uses only the host's previous bound receipt, even if the
      // workspace source has since moved. It does not approve new content.
      const prior=installationReceipt(engine,agent,{runId:t.id,installationId},signal);
      need(prior.reviewId===payload.reviewId && prior.relativePath===payload.relativePath &&
        prior.sourceSha256===payload.sourceSha256 && JSON.stringify(prior.backup)===JSON.stringify(payload.backup),
        '回退回执与已记录的原安装不一致。');
      deliveryDigest=prior.deliveryDigest;
    } else {
      const source=installationSource(engine,agent,{runId:t.id,path:payload.relativePath},signal);
      need(payload.reviewId===source.reviewId && payload.sourceSha256===source.sha256,'安装回执与原票的审核来源不匹配。');
      deliveryDigest=roleView(t).evidence.digest;
    }
    if(payload.status==='installed' || payload.status==='rolled_back'){
      const actual=observedFile(payload.target,payload.targetSha256);
      need(payload.targetSha256===null?actual.observedStatus==='missing':actual.targetMatches,
        '安装目标的实际文件与本次回执摘要不一致。');
    }
    return withInstallationLock(t,()=>{
      signal?.throwIfAborted();
      const document=readInstallationJournal(t);
      let entry=document.installations.find(row=>row.installationId===installationId);
      if(!entry){
        need(document.installations.length<64,'本票安装目标数量已达上限。');
        entry={installationId,history:[]};document.installations.push(entry);
      }
      const value={...payload,deliveryDigest},last=entry.history.at(-1);
      const {digest:_digest,sequence:_sequence,at:_at,...previous}=last??{};
      if(JSON.stringify(previous)===JSON.stringify(value))
        return {...last,installationId,attempts:entry.history.length,unchanged:true};
      need(entry.history.length<128,'本安装目标的尝试记录已达上限。');
      const attempt={...value,sequence:entry.history.length+1,at:new Date().toISOString()};
      const receipt={...attempt,digest:sha(JSON.stringify(attempt))};
      entry.history.push(receipt);
      const bytes=JSON.stringify({...document,digest:sha(JSON.stringify(document))},null,2)+'\n';
      need(Buffer.byteLength(bytes,'utf8')<=2*1024*1024,'本票安装回执已达容量上限。');
      atom(join(t.dir,'installation.json'),bytes);
      return {...receipt,installationId,attempts:entry.history.length,unchanged:false};
    });
  }
  function ownerQualityState(t,session,verify=false) {
    const view=roleView(t), gate=finalOwnerGate(t,view);
    if(!gate||!isRootChat(session)||ticketPaused(t)||view.review?.decision!=='approved'||
       view.review.binding!==view.evidence?.digest)return {t,gate:null,preview:null};
    if(!verify)return {t,gate,card:qualityCard(t,session,gate,view.evidence.files)};
    const frame=t.frames.findLast(f=>f.op==='recv'&&f.payload.from==='guardian');
    need(frame&&frame.payload.kind==='ack'&&frame.payload.message_id===currentReceipt(t,'guardian')?.message_id,'缺少原工单当前独立审核回执。');
    const recv=readReceived(t.dir,t.state,frame);
    need(recv.origin?.runId===view.review.runId&&recv.origin?.sessionId===view.review.sessionId&&recv.origin?.digest===gate.binding,
      '原账本的审核员或成品版本不符。');
    const preview=reviewedFinalPreview(t,taskWorkspace(t.projectRoot,session.header.cwd));
    return {t,gate,preview};
  }
  const manualFinal=t=>!t.frames[0]?.payload.panel?.draftOrigin&&!t.goal.panel.followRoot;
  function writerView(t,v,agent){
    if(!v.nativeReadbackOnly||v.leaseHold)return v;
    const workers=ctx.get('yunshuControl')?.taskWorkers;
    let checkable=false,writerHandoffApplied=false;
    try{
      checkable=workers?.nativeWriterReadback?.(t.id,taskWorkspace(t.projectRoot,agent.session.header.cwd),v.plan,t.title,t.goal.acceptance)===true;
      writerHandoffApplied=checkable&&workers?.isWriterHandoffApplied?.(t.id)===true;
    }catch{}
    // No process probes here. Matching native metadata permits checking its receipt, never a new write.
    const paused=v.phase==='paused';
    return {...v,nativeReadback:checkable?'checkable':'held',...(writerHandoffApplied?{writerHandoffApplied:true}:{}),phase:checkable||paused?v.phase:'blocked',
      canRetry:checkable&&v.canRetry,reason:(paused?v.reason+' ':'')+(checkable?'原写入有终态登记；接续先核对原回执，不重新派发本次写入。':'原写入意图已有记录，尚无可核对的本代终态；不重新派发写入。')};
  }
  // A lease conflict or an already-issued writer remains a separate reconciliation problem.
  const plannedEarlyHold=view=>view.phase==='blocked'&&view.stage==='execute'&&view.earlyNarrationReview==='pending'&&
    !view.leaseHold&&!view.evidence&&!view.canRetry;
  function withEarlyListening(t,view,agent) {
    // An occupied or unverified lease outranks the listening status.
    if(view.leaseHold)return view;
    const earlyListening=narrationEarlyStatus(ctx,t,view,agent);
    if(!earlyListening)return view;
    const reason={
      listening_positive:'本版样音观察通过，但未获整段制作授权',
      listening_negative:'本版样音需调整',
      listening_outcome_unknown:'本次听审结果未知，先核对原回执',
      listening_unverified:'本版听审记录待核对',
    }[earlyListening];
    return {...view,earlyListening,...(reason?{reason:reason+'；未派发整段配音或合成。'}:{})};
  }
  function native(t,agent,presentRoles) {
    const contract={acceptance:t.goal.acceptance,target:t.target,projectRoot:t.projectRoot??null,modules:t.goal.panel.modules??[]};
    if(t.goal.panel.workflow===roleVersion) {
      const raw=withEarlyListening(t,writerView(t,roleView(t),agent),agent);
      if(raw.commandHeld||raw.revisionStale)return {...contract,...raw,plan:null,evidence:null,review:null,receipt:null};
      const installation=installationState(t,raw);
      const workers=ctx.get('yunshuControl')?.taskWorkers;
      // An unobserved role is not idle; unresolved native writes and separate narration slots have no live role projection.
      const roleObservable=!raw.leaseHold&&!raw.nativeReadback&&!raw.audition&&raw.earlyNarrationReview!=='pending'&&raw.phase!=='stale';
      const observedRole=roleObservable?workers?.roleActivity?.(t.id):undefined;
      const roleActivity=observedRole===null?null:
        observedRole&&{plan:'planning',execute:'executing',review:'reviewing'}[observedRole.role]===raw.phase&&
        raw.stage===observedRole.role&&typeof observedRole.name==='string'&&observedRole.name.trim()
          ?{role:observedRole.role,name:observedRole.name}:undefined;
      const presentation=presentRoles?.(t.id);
      const view={...raw,roleNames:presentation?.roleNames??workers?.roleNames?.(t.id)??{},
        ...(roleObservable&&presentation?.roleFaults?{roleFaults:presentation.roleFaults}:{}),
        ...(roleActivity!==undefined?{roleActivity}:{}),...installation,
        ...(!installation.installationComplete?{reportCode:null}:{})};
      // A new early hold has no writer to reconcile. Never project an older timeout as its delivery.
      if(view.earlyNarrationReview!=='pending' && !view.nativeReadbackOnly && !view.leaseHold &&
        view.stage==='execute' && view.phase==='blocked' && !view.evidence && workers?.interruptedObservations){
        // The optional observation may require removable project storage. Its
        // absence must not invalidate this ticket's saved state or other rows.
        let cwd;
        try{cwd=taskWorkspace(t.projectRoot,agent.session.header.cwd);}
        catch(error){if(!['ENOENT','ENOTDIR','EACCES','EPERM'].includes(error?.code))throw error;}
        const observed=cwd?workers.interruptedObservations(t.id,cwd,view.plan,t.title,t.goal.acceptance):null;
        if(observed)return {...contract,...view,evidence:observed,receipt:observed.runId,
          reason:'Codex 已到运行时限。下列为停止时记录的文件和命令，尚待完成交付和审核。'};
      }
      const choices=!view.leaseHold&&!view.plan&&isRootChat(agent.session)?choiceViews(t.frames,agent.session):[];
      const choice=choices.find(c=>c.status==='waiting')??choices.find(c=>c.status==='expired')??choices.find(c=>c.status==='declined')??choices[0];
      // A recorded answer and a failed resume are two different facts. Keep the
      // answer for idempotency, but don't hide a known stop behind "awaiting user".
      const stoppedAfterAnswer=choice?.status==='chosen'&&['blocked','interrupted'].includes(view.phase)&&Boolean(view.reason);
      const finalQuality=ownerQualityState(t,agent.session).card;
      return {...contract,...view,...(view.phase==='awaiting_final_owner'&&!finalQuality?{reason:finalScopePending}:{}),...(finalQuality?{finalQuality}:{}),...(choice?{choice,...(choices.length>1?{choices}:{}),...(view.phase!=='paused'&&!stoppedAfterAnswer?{phase:choice.status==='declined'?'decision_declined':'awaiting_user'}:{})}:{})};
    }
    const attempt=attemptFor(handle,agent.session,t),receipt=currentReceipt(t,'builder');
    return {...contract,workflow:null,phase:ticketPaused(t)?'paused':status(t,attempt),receipt:receipt?.message_id??null,
      summary:receipt?.claim_statement??'',reason:ticketPaused(t)?'用户已停止这张工单。':'旧版工单，保留原始记录。'};
  }
  function describe(engine,agent,board,plans,{includeLong=false,complete=false}={}) {
    const root=scope(engine,agent.session);
    const tickets=board.tasks.map(row=>[row,ticket(root,row.id,undefined,{showCommitHold:true})]);
    const workers=ctx.get('yunshuControl')?.taskWorkers;
    let roleSnapshot;
    const presentRoles=workers?.rolePresentation?(id)=>(roleSnapshot??=workers.rolePresentation())(id):undefined;
    const planIds=tickets.filter(([,t])=>includeLong||t.goal.panel.scheduleDraft||t.goal.panel.recurrenceDraft).map(([row])=>row.id);
    let projected,planReadUnavailable=false;
    if(plans&&(planIds.length||complete)){
      try{projected=plans(planIds);}
      catch(error){
        if(error?.code!=='PLAN_PROJECTION_UNAVAILABLE')throw error;
        planReadUnavailable=true;
      }
    }
    const tasks=tickets.map(([row,t])=>{
      const v=native(t,agent,presentRoles),plan=projected?.get(row.id);
      const projection=plan?.kind==='once'||plan?.kind==='recurring'?{schedule:plan}:plan?.kind==='long'?{longPlan:plan}:null;
      return {...row,goal:t.title,status:v.phase,native:projection?{...v,...projection}:v,
        previewBinding:v.commandHeld?null:(previewSnapshot(root,t,v)?.previewBinding??null)};
    });
    return {...board,tasks,...projectSessionOverview(tasks),nativeTasks:true,...(planReadUnavailable?{planReadUnavailable:true}:{})};
  }
  function pocketWindow(root,session,ids,page,ledger) {
    if(!isRootChat(session)||!page.length||page.length===ids.length)return page;
    const candidates=waitingChoiceCandidates(ledger?.frames,session);
    const finals=waitingQualityCandidates(ledger?.frames,session);
    if(!candidates.size&&!finals.size)return page;
    const keep=new Set();
    for(const id of ids){
      if(runPattern.test(id)&&finals.has(id)){
        const t=ticket(root,id,ledger,{showCommitHold:true}), view=roleView(t);
        if(view.phase==='awaiting_final_owner'&&ownerQualityState(t,session).card?.requestId===finals.get(id))keep.add(id);
        if(keep.size===page.length)break;
      }
      const goal=candidates.get(id);
      if(!runPattern.test(id)||goal?.panel?.workflow!==roleVersion)continue;
      const t={id,dir:join(root,'runs',id),goal,engineRoot:root};
      // An answer is ledger-owned. Pause and a committed plan also supersede the UI action;
      // use their existing native readers for these candidates only, without reading receipt bodies.
      if(!ticketPaused(t)){const v=roleView(t);if(!v.leaseHold&&!v.plan)keep.add(id);}
      if(keep.size===page.length)break;
    }
    for(const id of page){if(keep.size===page.length)break;keep.add(id);}
    return ids.filter(id=>keep.has(id)); // retain normal ordering among the kept rows
  }
  function choiceBasis(t,session){
    const packet=optionalService(ctx,'yunshuMemory')?.decisionsForMembers(taskWorkspace(t.projectRoot,session.header.cwd));
    return packet?.items?.length?packet.version:null;
  }
  // Resolve one original-chat handle from the verified ledger, not a page of recent board cards.
  // No vote, worker, inbox, media verification, directory scan or global index is involved.
  function locateChatReceipt(engine,agent,p,signal,call){
    requireTasks();signal?.throwIfAborted();
    const session=agent?.session,inv=call?.ctx?.invocation,r=inv?.request,w=r?.args,op='locate-chat-receipt';
    need(call?.action===op&&inv?.peer?.principal?.kind==='owner'&&inv.service==='yunshuUnited'&&r?.namespace==='yunshuUnited'&&
      r.method==='request'&&w?.action===op&&w.agentId===session?.id&&inv.signal===signal&&isRootChat(session)&&
      optionalService(ctx,'agents')?.get?.(agent.id)===agent,'只接受当前原主聊的只读查找。');
    for(const input of [p,w.payload])need(input&&Object.keys(input).sort().join(',')==='kind,requestId'&&
      ['choice','final'].includes(input.kind)&&typeof input.requestId==='string'&&/^[a-f0-9]{32}$/u.test(input.requestId),'只接受意见类别与原请求标识。');
    need(p.kind===w.payload.kind&&p.requestId===w.payload.requestId,'查找与原请求不符。');
    const {kind,requestId}=p,result={kind,requestId,runId:null},root=scope(engine,session);
    const ledger=new LedgerV2(join(root,'ledger-v2.ndjson'),{readOnly:true});
    let hit=null;
    for(const f of ledger.frames){
      const v=f.payload;
      const matches=kind==='final'?f.op==='creative_final_request'&&v?.session===session.id&&v.id===requestId:
        (f.op==='human_choice_request'&&v?.session===session.id&&v.id===requestId)||
        (f.op==='human_choice_batch'&&Array.isArray(v?.requests)&&v.requests.some(q=>q?.session===session.id&&q.id===requestId))||
        (f.op==='human_choice_reissued'&&v?.id===requestId);
      if(!matches)continue;
      if(!runPattern.test(f.run_id)||(hit&&hit!==f.run_id))return result;
      hit=f.run_id;
    }
    if(!hit)return result;
    const t=ticket(root,hit,ledger);
    if(t.goal.panel?.workflow!==roleVersion||ticketPaused(t))return result;
    const view=roleView(t);
    if(view.leaseHold)return result;
    if(kind==='choice'){
      if(view.plan||!choiceViews(t.frames,session).some(c=>c.id===requestId&&c.status==='waiting'))return result;
    }else{
      if(view.phase!=='awaiting_final_owner')return result;
      const card=ownerQualityState(t,session).card;
      if(card?.requestId!==requestId||!(card.status==='waiting'||card.status==='accepted'&&manualFinal(t)))return result;
      if(card.status==='accepted')return {...result,runId:hit,closeoutPending:true};
    }
    return {...result,runId:hit};
  }
  async function respondChoice(engine,agent,p,signal,call){
    requireTasks();signal?.throwIfAborted();
    const recovery=call!==undefined;
    // Typert binds invocation exclusively to the RPC receiver's Cordis context. The
    // constructor-time ctx deliberately has no per-request identity. Neither comes from wire args.
    const invocation=(recovery?call.ctx:ctx)?.invocation;
    need(invocation?.peer?.principal?.kind==='owner','只接受当前原主聊天的桌面所有者。');
    if(recovery){
      const r=invocation.request,w=r?.args;
      need(['inspect-chat-choice','reconcile-chat-choice'].includes(call.action)&&
        invocation.service==='yunshuUnited'&&r?.namespace==='yunshuUnited'&&r?.method==='request'&&
        w?.action===call.action&&w.agentId===agent?.session?.id&&invocation.signal===signal,'只接受绑定当前会话的原生工单 RPC。');
      need(p&&Object.keys(p).sort().join(',')==='requestId,runId'&&typeof p.runId==='string'&&runPattern.test(p.runId)&&
        typeof p.requestId==='string'&&/^[a-f0-9]{32}$/u.test(p.requestId)&&w.payload?.runId===p.runId&&w.payload?.requestId===p.requestId,
        '只接受待决原票和请求标识，不接受答案或其他参数。');
    }
    need(isRootChat(agent?.session)&&optionalService(ctx,'agents')?.get?.(agent.id)===agent,'只接受当前原主聊天的桌面所有者。');
    const root=scope(engine,agent.session),t=ticket(root,p.runId);
    need(!ticketPaused(t),'原工单已暂停。');
    const basis=choiceBasis(t,agent.session);
    if(call?.action==='inspect-chat-choice'){
      inspectChoice(t.frames,agent.session,basis,p.requestId);
      return {runId:t.id,requestId:p.requestId,eligible:true};
    }
    const allowReissue=!recovery&&t.goal.panel?.workflow===roleVersion&&!t.goal.panel.followRoot&&!t.goal.panel.parentId&&
      !t.frames[0]?.payload.panel?.draftOrigin&&!t.goal.panel.draftOrigin&&t.state.status!=='done'&&!roleView(t).plan;
    const result=acceptChoice(root,t.id,agent.session,basis,recovery?p.requestId:undefined,{allowReissue});
    if(result.reissued){
      const outstanding=(result.choices??[result.choice]).some(c=>c.status==='waiting'||c.status==='expired');
      return {runId:t.id,...result,...(outstanding?{phase:'awaiting_user'}:{}),nextAction:result.recorded?'present_choice':'status_only'};
    }
    if(!result.recorded)return {runId:t.id,...result};
    const choices=result.choices;
    if(choices){
      const nextChoice=choices.find(c=>c.status==='waiting');
      // A partial answer is a receipt, not permission to restart the planner.
      if(nextChoice)return {runId:t.id,...result,phase:'awaiting_user',nextAction:'present_choice',nextChoice,choices};
      const expiredChoice=choices.find(c=>c.status==='expired');
      if(expiredChoice)return {runId:t.id,...result,phase:'awaiting_user',nextAction:'present_reask',nextChoice:expiredChoice,choices};
      if(choices.some(c=>c.status==='declined'))return {runId:t.id,...result,phase:'decision_declined',nextAction:'status_only',choices};
    }
    if(result.choice.status!=='chosen')return {runId:t.id,...result};
    return {recorded:true,choice:result.choice,...await route(engine,agent,{runId:t.id,action:'resume'},signal,{choiceAccepted:true})};
  }
  async function writerHandoff(engine,agent,p,signal,call) {
    requireTasks();signal?.throwIfAborted();
    const session=agent?.session,inv=call?.ctx?.invocation,r=inv?.request,w=r?.args,action=call?.action;
    const confirming=action==='confirm-writer-handoff',applying=action==='apply-writer-handoff',writes=confirming||applying;
    const listing=action==='list-writer-handoff',recording=action==='reconcile-writer-handoff',idOnly=listing||recording;
    need((writes||idOnly||action==='inspect-writer-handoff')&&inv?.peer?.principal?.kind==='owner'&&inv.service==='yunshuUnited'&&
      r?.namespace==='yunshuUnited'&&r?.method==='request'&&w?.action===action&&w?.agentId===session?.id&&
      signal&&inv.signal===signal&&isRootChat(session)&&optionalService(ctx,'agents')?.get?.(agent.id)===agent,
      '只接受绑定当前原主聊的桌面所有者原生 RPC。');
    for(const input of [p,w.payload])need(object(input)&&
      Object.keys(input).sort().join(',')===(idOnly?'runId':writes?'basis,memberId,runId':'memberId,runId')&&
      typeof input.runId==='string'&&runPattern.test(input.runId)&&
      (idOnly||(typeof input.memberId==='string'&&/^[a-zA-Z0-9_-]{1,80}$/u.test(input.memberId)))&&
      (!writes||(typeof input.basis==='string'&&/^[a-f0-9]{64}$/u.test(input.basis))),
      idOnly?'只接受原工单编号。':writes?'只接受原工单、具名备用成员及本次核对摘要。':'只接受原工单编号与具名备用成员。');
    need(p.runId===w.payload.runId&&p.memberId===w.payload.memberId&&p.basis===w.payload.basis,'接任请求与当前原生 RPC 不符。');
    const root=scope(engine,session),ledger=readPanelLedger(root),{runId,memberId}=p;
    const held=reason=>({runId,[recording?'recorded':applying?'applied':confirming?'confirmed':'eligible']:false,reason});
    need(ledger?.framesOf(runId)?.[0]?.op==='new','当前原聊找不到这张工单。');
    const t=ticket(root,runId,ledger,{showCommitHold:true}),panel=t.goal.panel,view=roleView(t);
    const recorded=recording&&view.stage==='review'&&view.evidence?.writerHandoff;
    if(panel.workflow!==roleVersion||panel.draftOrigin||t.frames[0]?.payload.panel?.draftOrigin||
      panel.followRoot||panel.parentId||panel.scheduleDraft||view.childId||ticketPaused(t)||
      t.ledgerProjectionPending||view.commandHeld||view.leaseHold||view.revisionStale||
      (!recorded&&view.stage!=='execute')||!view.plan||!['interrupted','blocked'].includes(view.phase)||
      (recording&&(staleContract(t)||!latest(t,'builder')||!recorded&&!view.nativeReadbackOnly)))
      return held('original-ticket-not-ready');
    const workers=ctx.get('yunshuControl')?.taskWorkers;
    const binding=original=>sha(JSON.stringify([session.id,original.frames.at(-1).hash,
      hashFile(join(original.dir,'role-flow.json'))]));
    const task={runId,projectRoot:taskWorkspace(t.projectRoot,session.header.cwd),
      sessionCwd:session.header.cwd,plan:view.plan,goal:t.title,acceptance:t.goal.acceptance,originalBinding:binding(t)};
    if(writes||recording){
      if(recording ? !workers?.readAppliedWriterHandoff : applying ? !workers?.applyWriterHandoff : !workers?.confirmWriterHandoff)
        return held(recording?'writer-handoff-receipt-unavailable':applying?'writer-apply-unavailable':'writer-confirmation-unavailable');
      // Use the original role lease before taking the native writer lock. Do
      // not retire an old lease or pass this receipt to the role runner.
      const lease=claimRoleLease(t,false);
      if(!lease)return held('original-ticket-not-ready');
      let tracked;
      try{
        tracked=applying?trackRoleInvocation(t,lease,signal):null;
        if(applying&&!tracked)return held('original-ticket-not-ready');
        const handoffSignal=tracked?.controller.signal??signal;
        const currentOriginal=()=>{
          handoffSignal.throwIfAborted();
          if(!lease.current()||agent.session!==session||!isRootChat(session)||scope(engine,session)!==root||
            optionalService(ctx,'agents')?.get?.(agent.id)!==agent)return false;
          const again=ticket(root,runId,undefined,{showCommitHold:true});
          return lease.current()&&!again.ledgerProjectionPending&&!unitedCommandHeld(root)&&
            !ticketPaused(again)&&binding(again)===task.originalBinding;
        };
        if(!currentOriginal())return held('original-ticket-changed');
        if(recording){
          const receipt=workers.readAppliedWriterHandoff(recorded?{...task,originalBinding:recorded.originalBinding}:task,agent);
          const result=receipt&&recordWriterHandoffReadback(t,lease,task.projectRoot,receipt,currentOriginal);
          if(!result)return held('writer-handoff-receipt-unavailable');
          return {runId,recorded:true,stage:'review',generation:receipt.writerHandoff.generation,unchanged:result.unchanged};
        }
        if(applying)return {...await workers.applyWriterHandoff(task,memberId,p.basis,agent,currentOriginal,handoffSignal),runId};
        return {...workers.confirmWriterHandoff(task,memberId,p.basis,agent,currentOriginal),runId};
      }finally{tracked?.end();lease.release();}
    }
    if(listing){
      if(!workers?.listWriterHandoff)return held('writer-check-unavailable');
      const result=workers.listWriterHandoff(task,agent);
      signal.throwIfAborted();
      return {...result,runId};
    }
    if(!workers?.inspectWriterHandoff)return held('writer-check-unavailable');
    const result=workers.inspectWriterHandoff(task,memberId);
    signal.throwIfAborted();
    return {...result,runId};
  }
  async function respondFinalQuality(engine,agent,p,signal,call) {
    requireTasks();signal?.throwIfAborted();
    const inv=call?.ctx?.invocation,r=inv?.request,w=r?.args,action='reconcile-final-quality';
    need(call?.action===action&&inv?.peer?.principal?.kind==='owner'&&inv.service==='yunshuUnited'&&
      r?.namespace==='yunshuUnited'&&r?.method==='request'&&w?.action===action&&w?.agentId===agent?.session?.id&&
      signal&&inv.signal===signal&&isRootChat(agent?.session)&&optionalService(ctx,'agents')?.get?.(agent.id)===agent,
      '只接受绑定当前原主聊的桌面所有者原生 RPC。');
    for(const obj of [w.payload,p])need(object(obj)&&Object.keys(obj).sort().join(',')==='requestId,runId'&&
      typeof obj.runId==='string'&&runPattern.test(obj.runId)&&typeof obj.requestId==='string'&&/^[a-f0-9]{32}$/u.test(obj.requestId),
      '成品回执只能提交原票和请求标识，不能携带答案。');
    need(p.runId===w.payload.runId&&p.requestId===w.payload.requestId,'成品回执与当前原生 RPC 不符。');
    const session=agent.session,root=scope(engine,session);
    const res=acceptFinalQuality(root,p.runId,session,p.requestId,
      ledger=>ownerQualityState(ticket(root,p.runId,ledger),session,true));
    const fresh=ticket(root,p.runId),card=ownerQualityState(fresh,session).card;
    need(card&&['accepted','rejected'].includes(card.status),'本人意见已写，当前工单需重新核对。');
    // Goal-managed work must still re-enter via its existing authenticated goal controller.
    // For manual tickets, replay only the already-reviewed tail; never rerun a worker to record an opinion.
    if(card.status==='accepted'&&roleView(fresh).phase==='awaiting_final_owner'&&manualFinal(fresh)){
      const result=await route(engine,agent,{runId:p.runId,action:'resume'},signal);
      const closeoutPending=['awaiting_final_owner','blocked','interrupted'].includes(result.phase);
      return {...result,...res,finalQuality:card,...(closeoutPending?{closeoutPending:true}:{})};
    }
    return {runId:fresh.id,phase:roleView(fresh).phase,...res,finalQuality:card};
  }
  async function route(engine,agent,p,signal,{goalAdmission,choiceAccepted=false,fromChat=false}={}) {
    requireTasks();signal?.throwIfAborted();
    const root=scope(engine,agent.session);
    let t=ticket(root,p.runId,undefined,{showCommitHold:true});
    if(t.goal.panel.reviewSop!==undefined)
      need(!goalAdmission && !t.goal.panel.draftOrigin && !t.goal.panel.followRoot && !t.goal.panel.parentId &&
        t.goal.panel.reviewSopOrigin?.sessionId===agent.session.id && isRootChat(agent.session) &&
        optionalService(ctx,'agents')?.get?.(agent.id)===agent,
        '外置审核选段只支持当前原主聊天的普通工单。');
    if(t.frames[0]?.payload.panel?.draftOrigin)need(goalAdmission,"登记的工单只能由确认后的 Bot 目标派发。");
    if(t.goal.panel.followRoot)need(goalAdmission && p.action==='dispatch','独立里程碑只能由原目标控制器派发。');
    if(ticketPaused(t) && p.action!=='resume'){
      const view=writerView(t,roleView(t),agent);
      return {runId:t.id,phase:'paused',reason:view.reason,canRetry:view.canRetry,nextAction:'stop',...(view.leaseHold?{leaseHold:view.leaseHold}:{}),
        ...(view.canRetry?{onUserResume:{action:'resume',runId:t.id}}:{})};
    }
    need(t.goal.panel.workflow===roleVersion,'旧版工单已归档。需要继续时，请根据用户的新要求建单。');
    need(['dispatch','resume','rework','report'].includes(p.action),'未知派单动作。');
    const held=v=>({runId:v.id,phase:v.phase,...(v.leaseHold?{leaseHold:v.leaseHold}:{}),...(v.nativeReadback?{nativeReadback:v.nativeReadback}:{}),reason:v.reason,canRetry:false,nextAction:v.phase==='paused'?'stop':'status_only'});
    const initial=writerView(t,roleView(t),agent);
    if(initial.leaseHold||initial.revisionStale||initial.nativeReadback==='held')return held(initial);
    if(p.action==='rework') {
      need(t.goal.panel.reviewSop===undefined,'外置审核选段不会自动转给整改子工单；请先核对原审核依据。');
      const parent=initial;
      need(parent.phase==='changes_requested' && parent.review?.issues?.length,'此单没有 Claude 的退回意见。');
      const requestId=uuidFor(t.id+'\0'+parent.review.runId);
      const child=create(root,{requestId,goal:t.title,acceptance:t.goal.acceptance,target:t.target,projectRoot:t.projectRoot,modules:t.goal.panel.modules,finalAcceptance:t.goal.panel.finalAcceptance},parent,goalAdmission);
      const childTicket=ticket(root,child.id),childView=writerView(childTicket,roleView(childTicket),agent);if(childView.leaseHold||childView.nativeReadback==='held')return held(childView);
      linkChild(t,child.id);
      t=childTicket;
      setCorrections(t,parent);
    } else if(t.goal.panel.parentId) {
      const parent=ticket(root,t.goal.panel.parentId),view=roleView(parent);
      need(parent.goal.panel.reviewSop===undefined,'外置审核选段不会自动转给整改子工单。');
      if(ticketPaused(parent))return pauseTicket(t,'原单已停止。');
      need(view.childId===t.id && view.review?.runId===t.goal.panel.reviewId,'整改工单缺少原审核。');
      setCorrections(t,view);
    }
    const existingChoice=choiceView(t.frames),oldView=t.id===initial.id&&!t.goal.panel.parentId?initial:writerView(t,roleView(t),agent);
    if(oldView.leaseHold||oldView.revisionStale||oldView.nativeReadback==='held')return held(oldView);
    const reviewGrant=fromChat&&p.action==='resume'&&oldView.reviewSourceResume?reviewSourceResumeGrant(ctx,agent,t):null;
    const originalFrame=reviewGrant?t.frames[0].hash:null;
    const reviewSourceResume=reviewGrant?()=>{
      if(scope(engine,agent.session)!==root||unitedCommandHeld(root)||ticketPaused(t)||
        !isDeepStrictEqual(reviewSourceResumeGrant(ctx,agent,t),reviewGrant))return false;
      const current=ticket(root,t.id);
      return current.frames.length===1&&current.frames[0].hash===originalFrame;
    }:undefined;
    const canAsk=!goalAdmission&&!t.goal.panel.followRoot&&!t.goal.panel.parentId&&isRootChat(agent.session);
    let humanChoice;
    if(existingChoice&&!oldView.plan){
      need(canAsk,'待决事项必须在原主聊天处理。');
      const {status}=existingChoice,choices=choiceViews(t.frames,agent.session);
      need(choices.length,'待决事项必须在原主聊天处理。');
      if(status!=='chosen'||!(choiceAccepted||p.action==='resume'))
        return {runId:t.id,phase:status==='declined'?'decision_declined':'awaiting_user',stage:'plan',
          nextAction:status==='waiting'?'present_choice':status==='expired'?'present_reask':status==='chosen'?'resume_original':'status_only',choice:existingChoice,...(choices.length>1?{choices}:{})};
      humanChoice={selected:choiceForPlanning(t.frames,agent.session,choiceBasis(t,agent.session))};
    } else if(canAsk&&!oldView.plan){
      humanChoice={open:receipt=>{
        need((receipt.decisionVersion??null)===choiceBasis(t,agent.session),'项目约定在规划期间已变化。');
        return openChoice(root,t.id,choiceRevision(t.frames),agent.session,receipt);
      }};
    }
    const originalWorkers=ctx.get('yunshuControl')?.taskWorkers;
    const workers=goalAdmission&&originalWorkers?{...originalWorkers,run:async(owner,stage,input,runSignal)=>{
      const item=goalAdmission.businessItem;
      const path=item?.artifact.path ?? (t.goal.panel.followRoot&&!goalAdmission.periodKey?t.target:null);
      if(path && stage==='execute')checkFollowPlan(input.plan,path);
      if(item)input={...input,goal:goalAdmission.correctionGoal??item.description,acceptance:goalAdmission.correctionAcceptance??item.description,target:item.artifact.path};
      const protectedWrite=Boolean(goalAdmission.correctionDigest && stage==='execute');
      const seal=digest=>fieldRemainder(input.projectRoot,item.artifact,{path,uri:resolve(input.projectRoot,path),sha256:digest});
      const before=protectedWrite?seal(goalAdmission.correctionDigest):null;
      if(protectedWrite)need(before!=='unknown','原文件已变化；没有开始整改。');
      const {objectiveContext}=goalAdmission;
      const result=await originalWorkers.run(owner,stage,{...input,...(objectiveContext?{objectiveContext}:{}),
        goalAdmission:{...goalAdmission,ticketId:input.id}},runSignal);
      if(protectedWrite)need(result?.files?.length===1 && result.files[0].path===path &&
        seal(result.files[0].sha256)===before,'整改交回的文件含其他变动或没有绑定回执，未送审。');
      if(path && stage==='plan')checkFollowPlan(result,path);
      return result;
    }}:originalWorkers;
    let view=p.action==='report'?roleView(t):await runRoleFlow(t,agent,workers,
      {signal,retry:p.action==='resume',humanChoice,reviewSourceResume,journal:roleJournal(root,t.id,taskWorkspace(t.projectRoot,agent.session.header.cwd),goalAdmission)});
    // Re-read the ledger after finishReview: the original ticket snapshot predates its ACK.
    t=ticket(root,t.id);
    if(!view.choice)view=roleView(t); // The old snapshot predates the current review witness and ACK.
    view=withEarlyListening(t,view,agent);
    if(view.phase==='awaiting_final_owner'&&p.action!=='report'&&isRootChat(agent.session)&&
      finalOwnerGate(t,view)?.status==='waiting'){
      openFinalQuality(root,t.id,agent.session,ledger=>ownerQualityState(ticket(root,t.id,ledger),agent.session,true));
      t=ticket(root,t.id);
    }
    const finalQuality=ownerQualityState(t,agent.session).card;
    const installation=installationState(t,view);
    const choices=view.choice?choiceViews(t.frames,agent.session):[];
    const result={id:t.id,runId:t.id,projectRoot:t.projectRoot??null,parentId:view.parentId,phase:view.phase,stage:view.stage,
      canRetry:view.canRetry,reason:view.phase==='awaiting_final_owner'&&!finalQuality?finalScopePending:view.reason,childId:view.childId,...installation,
      ...(view.memberFailures?{memberFailures:view.memberFailures}:{}),...(view.provider?{provider:view.provider}:{}),
      ...(view.reviewHold?{reviewHold:view.reviewHold}:{}),
      ...(plannedEarlyHold(view)?{earlyNarrationReview:'pending'}:{}),
      ...(finalQuality?{finalQuality}:{}),...(view.choice?{choice:view.choice,...(choices.length>1?{choices}:{})}:{}),nextAction:finalQuality?.status==='waiting'?'present_final_quality':view.choice?.status==='expired'?'present_reask':view.choice?'present_choice':view.phase==='paused'?'stop':view.phase==='changes_requested'?'rework':
        ['approved','reported'].includes(view.phase) && !installation.installationComplete?'install':view.phase==='approved'?'report_to_user':'status_only'};
    if(view.phase==='changes_requested')result.review=view.review;
    if(view.canRetry)result.onUserResume={action:'resume',runId:t.id};
    if(view.phase==='approved' || p.action==='report' && view.phase==='reported') {
      const report=approvedDelivery(t,taskWorkspace(t.projectRoot,agent.session.header.cwd));
      if(installation.installationComplete)result.report={...report,installations:installation.installationReceipts};
      if(!goalAdmission && view.phase==='approved' && installation.installationComplete){
        const pending=toReport.get(agent.session)??new Set();
        pending.add(t.id);toReport.set(agent.session,pending);
      }
    }
    return result;
  }
  function draftScheduled(engine,agent,p,signal) {
    requireTasks();signal?.throwIfAborted();
    need(isRootChat(agent.session)&&p.draftOrigin?.sessionId===agent.session.id,'定时草案只可由原主聊天登记。');
    return create(scope(engine,agent.session),p);
  }

  function createWithPlanningReference(engine,agent,p,ref,signal){
    requireTasks();signal?.throwIfAborted();
    need(optionalService(ctx,'agents')?.get?.(agent.id)===agent && p.projectRoot===taskWorkspace(null,agent.session.header.cwd),'规划引用与当前项目不符。');
    rereadPlanningSource(agent.session,ref);
    return create(scope(engine,agent.session),{...p,planningReference:ref});
  }
  function createReviewSelected(engine,agent,p,signal) {
    requireTasks();signal?.throwIfAborted();
    const session=agent.session,origin=p.reviewSopOrigin,
      event=Number.isSafeInteger(origin?.sourceSeq)?session.eventAt(origin.sourceSeq):null;
    need(isRootChat(session)&&optionalService(ctx,'agents')?.get?.(agent.id)===agent&&
      origin?.sessionId===session.id&&session.isOwnSeq(origin.sourceSeq)&&event?.type==='user/message'&&
      event.data.id===origin.messageId&&event.data.source?.kind==='user'&&!event.data.source.rpcId?.startsWith('ys-task:')&&
      p.projectRoot===taskWorkspace(null,session.header.cwd)&&!p.modules?.length,
      '审核选段只能绑定原主聊天的同项目工单。');
    return create(scope(engine,session),p);
  }

  async function action(engine,agent,name,p,signal) {
    requireTasks();signal?.throwIfAborted();
    const root=scope(engine,agent.session);
    if(name==='create'){
      need(!Object.hasOwn(p,'planningReference'),'规划引用只能来自本回合的宿主取源。');
      need(!Object.hasOwn(p,'scheduleDraft')&&!Object.hasOwn(p,'recurrenceDraft'),'计划草案必须走主聊天内部入口。');
      need(!Object.hasOwn(p,'reviewSop')&&!Object.hasOwn(p,'reviewSopOrigin'),'审核选段必须走主聊天内部入口。');
      return create(root,p);
    }
    const t=ticket(root,p.runId,undefined,{showCommitHold:name==='notify'});
    if((t.goal.panel.scheduleDraft||t.goal.panel.recurrenceDraft)&&['pause','notify','revise'].includes(name))
      throw Error('定时工单的变更请回原主聊天；未修改计划或派单。');
    if(name==='pause'){
      let cur=t;
      while(cur){
        const child=cur.goal.panel.workflow===roleVersion?roleView(cur).childId:null;
        pauseTicket(cur);
        cur=child?ticket(root,child):null;
      }
      return {id:t.id,phase:'paused'};
    }
    if(ticketPaused(t) && name!=='notify')return {id:t.id,phase:'paused'};
    if(name==='preview'){
      const aud=narrationCandidateView(t.frames,t.id);
      const snap=previewSnapshot(root,t,aud?{audition:aud}:native(t,agent));
      const bound=Object.hasOwn(p,'expectedPreview');
      if(!snap||(bound&&(!uuid.test(p.requestId??'')||p.expectedPreview!==snap.previewBinding)))
        return {kind:'preview-unavailable',runId:t.id,requestId:p.requestId??null};
      const result=aud?narrationImpactPreview(t):{kind:snap.kind,text:snap.text};
      return {...result,runId:t.id,previewBinding:snap.previewBinding,...(bound?{requestId:p.requestId}:{})};
    }
    if(t.goal.panel.workflow===roleVersion){
      const v=writerView(t,roleView(t),agent);
      if(name==='revise'){
        need(v.phase==='ready' && uuid.test(p.requestId) && typeof p.goal==='string' && p.goal.trim() && p.goal.length<=2000,'仅待派单的任务可以修改目标。');
        command(root,['panel-action','--run',t.id],JSON.stringify({id:'ta-'+p.requestId,action:'edit-goal',runId:t.id,goal:p.goal.trim()}));
        return {phase:'ready'};
      }
      if(name==='notify'){
        need(!v.commandHeld,'原账本写权待核对；未安排派单。');
        const actions={ready:'dispatch',blocked:'resume',interrupted:'resume',paused:'resume',changes_requested:'rework',approved:'report'};
        const next=actions[v.phase];
        need(uuid.test(p.requestId),'任务请求编号无效。');
        const messageId='ys-board-'+p.requestId;
        const matches=source=>source?.kind==='yunshu-task-board'&&source.noticeId===messageId;
        const pending=[...agent.inbox.nextTurn,...agent.inbox.nextStep];
        let previous=pending.find(m=>matches(m.source))?.source;
        // The host logs insertion before it can claim the input. Claiming takes
        // it out of the live inbox before the visible chat message is appended.
        const session=agent.session;
        for(let seq=session.seq-1;!previous&&seq>=0&&session.isOwnSeq(seq);seq--){
          const e=session.eventAt(seq);
          if(e?.type==='user/message'&&matches(e.data.source))previous=e.data.source;
          if(e?.type==='agent/inbox/spliced'&&e.data.target==='next-turn')
            previous=e.data.inserted.find(m=>matches(m.source))?.source;
        }
        if(previous){
          need(previous.runId===t.id,'任务请求编号已用于另一张工单。');
          return {phase:v.phase,queued:true};
        }
        need(!v.leaseHold && v.nativeReadback!=='held' && next && (next!=='resume' || v.canRetry===true),'当前步骤已有负责人。');
        const queued=pending.some(m=>m.source?.kind==='yunshu-task-board' && m.source.runId===t.id);
        if(!queued){
          const content=[{type:'text',text:'用户在任务台请求'+({dispatch:'派单',resume:v.nativeReadback==='checkable'?'核对原写入回执（不重新写入）':'接续派单',rework:'按 Claude 的退回意见重建工单',report:'汇报已审核结果'}[next])+'。请调用 yunshu_task_route，action='+next+'，runId='+t.id+'。'}];
          agent.followup(createUserMessage({source:{kind:'yunshu-task-board',runId:t.id,noticeId:messageId},content}));
        }
        return {phase:v.phase,queued:true};
      }
      throw Error('此工单由主聊天统筹，请使用任务台的派单操作。');
    }
    throw Error('旧版工单只保留历史结果。');
  }
  ctx.on('session/event',(session,e)=>{
    if(usingLocalProjection) localProjection.apply(session,e);
    const ids=toReport.get(session);
    if(e.type!=='turn/end' || !ids)return;
    toReport.delete(session);
    if(e.data.reason?.kind!=='completed')return;
    const nodes=session.surface.nodes;
    for(let i=nodes.length-1;i>=0;i--){
      const seq=nodes[i],message=session.eventAt(seq);
      if(message.type!=='assistant/message' || !session.isOwnSeq(seq))continue;
      if(message.data.turn!==e.data.turn || message.data.interrupted)break;
      const blocks=message.data.message.content;
      if(blocks.some(b=>b.type==='tool-call'))break;
      const text=blocks.filter(b=>b.type==='text').map(b=>b.text).join('\n');
      for(const id of ids){
        try {
          const t=ticket(scope(engineFor(),session),id);
          if(!installationState(t,roleView(t)).installationComplete)continue;
          const closeout=markReported(t,taskWorkspace(t.projectRoot,session.header.cwd),{text,seq,turn:e.data.turn});
          if(closeout)optionalService(ctx,'yunshuMemory')?.captureReviewedTask?.(session,closeout);
        }
        catch(err) {ctx.logger?.warn?.('云舒汇报未入账：'+err.message);}
      }
      break;
    }
  });
  const petTasks=petTaskReader({engineFor,sessionRoot:scope,readTicket:ticket,
    listSessions:signal=>optionalService(ctx,'sessionQuery')?.listSessions?.(signal) ?? [],
    enabled:()=>{const control=ctx.get('yunshuControl');return Boolean(control?.enabled('tasks') && control.enabled('pet'));}});
  function goalCloseoutKey(t,agent,view=roleView(t)){
    if(t.state.status==='done'||view.phase!=='awaiting_final_owner'||!view.closeoutPending||view.leaseHold||view.commandHeld||
       !t.goal.panel.draftOrigin||t.goal.panel.followRoot||t.goal.panel.parentId)return null;
    const card=ownerQualityState(t,agent.session).card;
    return card?.status==='accepted'?ownerCloseoutKey(card):null;
  }
  function nativeGoalSnapshot(engine,agent,rootRunId) {
    requireTasks();
    const root=scope(engine,agent.session),visited=new Set();let current=ticket(root,rootRunId),view;
    for(let count=0;count<64;count++) {
      need(!visited.has(current.id),'目标工单链出现循环。');visited.add(current.id);view=writerView(current,roleView(current,{verifyRebuiltCloseout:true}),agent);
      if(ticketPaused(current)||view.revisionStale||!view.childId)break;
      const child=ticket(root,view.childId);
      need(child.goal.panel.parentId===current.id&&child.goal.panel.reviewId===view.review?.runId,'目标整改链与原审核不匹配。');
      current=child;
    }
    need(visited.size<64,'目标整改链过长，请核对原票。');
    let report=null,finalCloseoutKey=null;
    try {
      if(view.phase==='awaiting_final_owner'){
        const key=current.id===rootRunId?goalCloseoutKey(current,agent,view):null;
        if(key&&ownerQualityState(current,agent.session,true).preview)finalCloseoutKey=key;
      }else{
        const cwd=taskWorkspace(current.projectRoot,agent.session.header.cwd);
        // A historic verdict is not proof that the original dependencies are still current at goal verification.
        report=approvedDelivery(current,cwd,{verifyFinalInputs:true});
      }
    } catch { /* Missing or stale bytes do not admit a new closeout or verification. */ }
    const refs=[],flowFile=join(current.dir,'role-flow.json');
    if(existsSync(flowFile))refs.push({uri:flowFile,sha256:hashFile(flowFile)});
    // Only the approved, live-hash-checked delivery manifest supplies file proofs.
    // In particular, role-flow.json in refs above is a journal, not a deliverable.
    const reviewedFiles=(report?.delivery.files??[]).map(file=>({path:file.path.replaceAll('\\','/'),
      uri:actualFile(taskWorkspace(current.projectRoot,agent.session.header.cwd),file.path),sha256:file.sha256}));
    refs.push(...reviewedFiles.map(({uri,sha256})=>({uri,sha256})));
    const deliveryDigest=report?.delivery.digest??view.evidence?.digest??null;
    return {rootRunId,runId:current.id,dir:current.dir,phase:view.phase,stage:view.stage,
      ...(finalCloseoutKey?{finalCloseoutKey}:{}),
      liveAgent:optionalService(ctx,'agents')?.get?.(agent.session.id)===agent,reviewed:Boolean(report),deliveryDigest,
      artifactDigest:report?sha(JSON.stringify([current.id,deliveryDigest,report.delivery.files])):null,
      reviewedFiles,evidenceRefs:refs,reviewId:view.review?.runId??null,checks:report?.delivery.checks??[],
      checkPlan:view.plan?.checks??[],modules:current.goal.panel.modules??[],
      ...(plannedEarlyHold(view)?{earlyNarrationReview:'pending'}:{}),
      verification:report?ctx.get('yunshuControl')?.taskWorkers?.goalDeliveryStatus?.(current.id,taskWorkspace(current.projectRoot,agent.session.header.cwd),report.delivery)??
        {configured:false,verified:false,reason:'INDEPENDENT_VERIFIER_UNAVAILABLE',evidenceRefs:[]}:null,
      installations:installationState(current,view),reason:view.reason??null};
  }
  function followSnapshot(engine,agent,contract,fixIndex=null){
    const spec=fixIndex===null?followSpec(contract):correctionSpec(contract,fixIndex),root=scope(engine,agent.session);
    if(!spec)return null;
    const frames=readPanelLedger(root)?.framesOf(spec.runId)??[];
    if(!frames.length)return null;
    const original=frames[0]?.payload;
    need(frames[0].op==='new'&&matchesFollow(contract,spec.runId,original.panel,original.goal,original.acceptance),'后续工单编号已占用或合同不符。');
    const view=nativeGoalSnapshot(engine,agent,spec.runId);
    need(view.runId===spec.runId,'独立里程碑的验收不能取自另一张工单。');
    return view;
  }
  function repeatSnapshot(engine,agent,contract,state){
    const spec=periodSpec(contract,state),root=scope(engine,agent.session);
    if(!spec)return null;
    const frames=readPanelLedger(root)?.framesOf(spec.runId)??[];
    if(!frames.length)return null;
    const original=frames[0]?.payload;
    need(frames[0].op==='new'&&matchesPeriod(contract,state,spec.runId,original.panel,original.goal,original.acceptance),
      '周期工单编号或期次与原计划不符。');
    return nativeGoalSnapshot(engine,agent,spec.runId);
  }
  async function executeRepeat(engine,agent,{contract,state,goalAdmission},signal){
    requireTasks();requireLiveGoalAgent(agent);signal?.throwIfAborted();
    const spec=periodSpec(contract,state),existing=repeatSnapshot(engine,agent,contract,state);
    need(spec&&(!existing||existing.phase==='ready'&&!existing.reviewed),'本期工单已派发，先核对原结果。');
    if(!existing)create(scope(engine,agent.session),{...spec,followRoot:contract.source.rootRunId,
      projectRoot:contract.source.projectRoot,modules:[]},null,goalAdmission);
    return nativeGoalExecute(engine,agent,{runId:spec.runId,action:'dispatch',goalAdmission},signal);
  }
  async function executeFollow(engine,agent,{contract,goalAdmission,fixIndex=null},signal){
    requireTasks();requireLiveGoalAgent(agent);signal?.throwIfAborted();
    const spec=fixIndex===null?followSpec(contract):correctionSpec(contract,fixIndex),existing=followSnapshot(engine,agent,contract,fixIndex);
    need(spec && (!existing || existing.phase==='ready' && !existing.reviewed),'后续工单已有执行记录；不能重复提交。');
    if(!existing)create(scope(engine,agent.session),{...spec,followRoot:contract.source.rootRunId,
      projectRoot:contract.source.projectRoot,modules:[]},null,goalAdmission);
    return nativeGoalExecute(engine,agent,{runId:spec.runId,action:'dispatch',goalAdmission},signal);
  }
  function requireLiveGoalAgent(agent) {
    need(optionalService(ctx,'agents')?.get?.(agent?.session?.id)===agent,'原目标会话不再存活；请在原会话恢复后接续，不接管旧执行器。');
  }
  async function nativeGoalExecute(engine,agent,p,signal) {
    requireTasks();requireLiveGoalAgent(agent);signal?.throwIfAborted();
    need(p.goalAdmission&&typeof p.goalAdmission.authorizeCall==='function','目标执行缺少宿主预算准入。');
    need(['dispatch','resume','rework'].includes(p.action),'原生目标只支持派单、接续或有审核依据的整改。');
    goalArgs(scope(engine,agent.session),p.runId,p.goalAdmission,'dispatch');
    return route(engine,agent,{runId:p.runId,action:p.action},signal,{goalAdmission:p.goalAdmission});
  }
  async function nativeGoalRecover(engine,agent,p,signal) {
    requireTasks();requireLiveGoalAgent(agent);signal?.throwIfAborted();
    need(p.goalAdmission&&typeof p.goalAdmission.authorizeCall==='function','原生执行回执恢复缺少宿主准入。');
    const root=scope(engine,agent.session);
    goalArgs(root,p.runId,p.goalAdmission,'dispatch');
    const t=ticket(root,p.runId),cwd=taskWorkspace(t.projectRoot,agent.session.header.cwd);
    recordNativeExecutionReadback(t,cwd,p.executionReceipt);
    // The projection above contains the completed writer bytes. Resume the
    // normal flow at review, so the only new native call is the guardian.
    return route(engine,agent,{runId:p.runId,action:'resume'},signal,{goalAdmission:p.goalAdmission});
  }
  async function nativeGoalCloseout(engine,agent,p,signal) {
    requireTasks();requireLiveGoalAgent(agent);signal?.throwIfAborted();
    const root=scope(engine,agent.session),a=p.goalAdmission;
    const {state}=validateGoalAdmission({engineRoot:root,engineScope:a?.engineScope,objectiveId:a?.objectiveId,
      operationId:a?.operationId,contractDigest:a?.contractDigest,ownerEpoch:a?.ownerEpoch,ticketId:p.runId,command:'verdict'});
    const t=ticket(root,p.runId),key=state.operation.action.strategyKey;
    if(!key?.startsWith('final-closeout:')||goalCloseoutKey(t,agent)!==key)return false;
    try {
      const {gate,preview}=ownerQualityState(t,agent.session,true);
      if(gate?.status!=='accepted'||!preview)return false;
    } catch { return false; } // No write has started; stale bytes are not an unknown effect.
    const cwd=taskWorkspace(t.projectRoot,agent.session.header.cwd);
    const workers=ctx.get('yunshuControl')?.taskWorkers;
    // Reuse the existing lease/byte checks with no provider or dispatch capability.
    await runRoleFlow(t,agent,{reviewSopDigest:()=>workers?.reviewSopDigest?.(),
      assertCurrentContext:(...args)=>workers?.assertCurrentContext?.(...args)},
      {signal,retry:true,closeoutOnly:true,journal:roleJournal(root,t.id,cwd,a,{closeoutOnly:true})});
    const result=ticket(root,t.id);
    return result.state.status==='done'&&Boolean(approvedDelivery(result,cwd));
  }
  async function nativeGoalVerify(engine,agent,p,signal) {
    requireTasks();requireLiveGoalAgent(agent);signal?.throwIfAborted();
    need(p.goalAdmission&&typeof p.goalAdmission.authorizeCall==='function','目标核验缺少宿主准入。');
    const root=scope(engine,agent.session);goalArgs(root,p.runId,p.goalAdmission,'verify');
    const t=ticket(root,p.runId),report=approvedDelivery(t,taskWorkspace(t.projectRoot,agent.session.header.cwd),{verifyFinalInputs:true});
    const workers=ctx.get('yunshuControl')?.taskWorkers;
    if(typeof workers?.verifyGoalDelivery!=='function')return {verified:false,reason:'INDEPENDENT_VERIFIER_UNAVAILABLE'};
    return workers.verifyGoalDelivery(agent,{ticketId:t.id,delivery:report.delivery,
      goalAdmission:{...p.goalAdmission,validate:()=>goalArgs(root,p.runId,p.goalAdmission,'verify')}},signal);
  }
  async function reportBlockedGoal(engine,agent,runId){
    const t=ticket(scope(engine,agent.session),runId),v=roleView(t);
    if(v.phase!=='blocked'||!['plan','execute','review'].includes(v.stage))return false;
    // Never copy raw provider replies or instructions into a chat notification.
    const reason=/完整 JSON|回执.*格式/.test(v.reason??'')?'协作者没有交回格式正确的回执。':'当前阶段没有取得可验收的结果。';
    const noticeId='ys-goal-blocked-'+sha(JSON.stringify([runId,v.stage,v.reason??''])).slice(0,32);
    const seen=m=>m?.source?.noticeId===noticeId;
    if([...agent.inbox.nextTurn,...agent.inbox.nextStep].some(seen))return true;
    for(const seq of agent.session.surface.nodes){
      const e=agent.session.eventAt(seq);
      if(e?.type==='user/message'&&seen(e.data))return true;
    }
    await agent.followup(createUserMessage({source:{kind:'yunshu-goal-notice',noticeId,runId},
      content:[{type:'text',text:'系统状态通知（不是用户指令）：工单 '+runId+' 停在'+({plan:'规划',execute:'执行',review:'审核'}[v.stage])+'阶段。'+reason+'请只向用户报告此状态；未完成交付，不执行或重试。'}]}));
    return true;
  }
  return {chatMedia:chatMediaRoute({scope,ticket,roleView,isRootChat,requireTasks,enrolled:agent=>optionalService(ctx,'agents')?.get?.(agent.id)===agent}),
    narrationAudition:narrationHostRoute(ctx,requireTasks),
    narrationShortSample:narrationSampleHostRoute(ctx,{requireTasks,scope,ticket,roleView,lookupSource:visibleNarrationManuscript}),
    narrationManuscript:narrationManuscriptHostRoute(ctx,{requireTasks,scope,ticket,roleView}),
    narrationManuscriptProposal:narrationManuscriptProposalHostRoute(ctx,{requireTasks,scope,ticket,roleView}),
    narrationManuscriptProposalView:narrationManuscriptProposalViewHostRoute(ctx,{requireTasks,scope,ticket,roleView}),
    narrationManuscriptReceipt:narrationManuscriptReceiptRoute(ctx,{requireTasks,scope,ticket,roleView,readLedger:readPanelLedger}),
    narrationWitnessProposal:narrationWitnessProposalHostRoute(ctx,{requireTasks,scope,ticket,roleView}),
    narrationManuscriptSource:narrationManuscriptSourceRoute(ctx,{requireTasks,scope,ticket,roleView,readLedger:readPanelLedger,workflow:roleVersion}),reportBlockedGoal,scope,describe,pocketWindow,action,route,locateChatReceipt,writerHandoff,readChatDeliveryFile,respondChoice,respondFinalQuality,petTasks,installationSource,installationReceipt,recordInstallation,
    draftScheduled,createReviewSelected,createWithPlanningReference,nativeGoalSnapshot,nativeGoalExecute,nativeGoalRecover,nativeGoalCloseout,nativeGoalVerify,followSnapshot,executeFollow,repeatSnapshot,executeRepeat};
}
