import {randomUUID} from 'node:crypto';
import {closeSync,openSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {LedgerV2,digestRequest} from './task-engine/bin/ledger-v2.mjs';

const requestOp='human_choice_request',answerOp='human_choice_answer';
const need=(ok,msg)=>{if(!ok)throw Error(msg);};
const hex=/^[a-f0-9]{64}$/u;
const reask=/^云舒重问 ([a-f0-9]{32})$/u;
const reply=/^云舒选择 ([a-f0-9]{32}) ([012])$/u;
const line=(s,n)=>typeof s==='string'&&s.trim()===s&&s.length>0&&s.length<=n&&!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(s);
export const isRootChat=s=>Boolean(s?.header&&s.header.isSeeded!==true&&s.header.parentSession==null&&
 (s.header.delegationDepth??0)===0&&(['main','primary','user'].includes(s.header.origin)||
 (s.header.origin===undefined&&s.header.version===4&&s.header.isSeeded===false)));
export const choiceRevision=frames=>frames.findLast(f=>f.op==='new'||f.op==='revise')?.hash;
const batchOp='human_choice_batch',reissuedOp='human_choice_reissued';
// Planning choices only, not permissions. This host policy is frozen per issuance.
const planningTtlMs=24*60*60*1000;
const expired=(row,now)=>!row.answer&&(!Number.isSafeInteger(row.request.expiresAt)||now>=row.request.expiresAt);
const keyPattern=/^[a-z][a-z0-9._-]{0,63}$/u;
// A planning round is one atomic frame. Historical single requests need no migration.
// An answer can complete only its own row, never the last-opened sibling.
function rows(frames){
 const requests=new Map(),slots=new Map();
 const add=request=>{const row={request,answer:null};requests.set(request.id,row);slots.set(request.blockerKey??'legacy:planning',row);};
 for(const f of frames){
  if(f.op==='new'||f.op==='revise'){requests.clear();slots.clear();continue;}
  if(f.op===requestOp||f.op===batchOp){
   for(const request of f.op===batchOp?f.payload.requests:[f.payload])
    add(request);
  }else if(f.op===reissuedOp){
   const p=f.payload,old=requests.get(p.previousId);
   need(old&&!old.answer&&!requests.has(p.id),'重问记录没有可核验的当前父请求。');
   requests.delete(p.previousId);add({...old.request,id:p.id,expiresAt:p.expiresAt});
  }else if(f.op===answerOp){
   const row=requests.get(f.payload.requestId);if(row&&!row.answer)row.answer=f.payload;
  }
 }
 return [...slots.values()];
}
const focus=(items,now)=>items.find(r=>!r.answer&&!expired(r,now))??items.find(r=>expired(r,now))??items.find(r=>r.answer?.selected===0)??items[0];
function view(row,now){
 if(!row)return null;
 const {id,proposal:{question,options}}=row.request;
 const isExpired=expired(row,now);
 return {id,question,options,expiresAt:row.request.expiresAt??null,...(row.request.blockerKey?{blockerKey:row.request.blockerKey}:{}),status:row.answer?(row.answer.selected?'chosen':'declined'):isExpired?'expired':'waiting',
  ...(row.answer?{selected:row.answer.selected}:{}),
  ...(row.answer?{}:isExpired?{reaskCommand:'云舒重问 '+id}:{commands:[1,2,0].map(n=>'云舒选择 '+id+' '+n)})};
}
function visible(frames,session){
 const rev=choiceRevision(frames);
 return rows(frames).filter(r=>r.request.revision===rev&&(!session||isRootChat(session)&&r.request.session===session.id));
}
export const choiceViews=(frames,session)=>{const now=Date.now();return visible(frames,session).map(r=>view(r,now));};
export const choiceView=(frames,session)=>{const now=Date.now();return view(focus(visible(frames,session),now),now);};
// Only inspect the already chain-verified ledger of this conversation. Never open run bodies
// to discover candidates; a ticket's ordinary read/verification still decides what is shown.
export function waitingChoiceCandidates(frames,session){
 const rows=new Map(),candidates=new Map();
 if(!isRootChat(session)||typeof session.id!=='string'||!Array.isArray(frames))return candidates;
 for(const f of frames)if((f.op===requestOp&&f.payload?.session===session.id||f.op===batchOp&&f.payload.requests.some(r=>r.session===session.id)))rows.set(f.run_id,[]);
 if(!rows.size)return candidates;
 for(const f of frames)if(f.op==='new'||f.op==='revise'||f.op===requestOp||f.op===batchOp||f.op===reissuedOp||f.op===answerOp)
   rows.get(f.run_id)?.push(f);
 for(const [id,history] of rows)if(history[0]?.op==='new'&&choiceView(history,session)?.status==='waiting')
   candidates.set(id,history[0].payload);
 return candidates;
}
function locked(root,runId,fn){
 const path=join(root,'.united.lock');let fd;
 try{fd=openSync(path,'wx');}
 catch(error){if(error.code==='EEXIST')throw Error('原工单正在提交，请稍后读取状态。');throw error;}
 try{
  const ledger=new LedgerV2(join(root,'ledger-v2.ndjson')),frames=ledger.framesOf(runId);
  need(frames[0]?.op==='new'&&hex.test(choiceRevision(frames)),'原工单账本不可验证。');
  const now=Date.now();
  return fn(ledger,frames,(op,payload,opId)=>ledger.commit({runId,op,payload,opId,at:new Date(now).toISOString()}),now);
 }finally{try{closeSync(fd);}finally{unlinkSync(path);}}
}
export function openChoice(root,runId,revision,session,receipt){
 need(isRootChat(session)&&typeof session.id==='string','待决只回到原主聊天。');
 const batch=Array.isArray(receipt.choice),items=batch?receipt.choice:[receipt.choice];
 need(!batch||items.length>=2&&items.length<=3,'一轮最多合并三个不同的规划问题。');
 const proposals=items.map(item=>{
  const {question,options,blockerKey}=item??{};
  need(line(question,240)&&Array.isArray(options)&&options.length===2&&options.every(x=>line(x,100))
   &&options[0]!==options[1],'规划问题需给出两个不同的简短选项。');
  need(!batch&&blockerKey===undefined||typeof blockerKey==='string'&&keyPattern.test(blockerKey),'批量规划问题需要稳定且不同的阻塞标识。');
  return {key:blockerKey??'legacy:planning',proposal:{question,options:[...options]}};
 });
 need(new Set(proposals.map(p=>p.key)).size===items.length,'阻塞标识重复。');
 need(hex.test(receipt.binding)&&(receipt.decisionVersion==null||hex.test(receipt.decisionVersion)),'规划依据缺少版本。');
 const basis=receipt.decisionVersion??null;
 return locked(root,runId,(ledger,frames,commit,now)=>{
  need(choiceRevision(frames)===revision,'原工单已修订，旧问题不能发布。');
  const prior=rows(frames),known=new Map(prior.map(r=>[r.request.blockerKey??'legacy:planning',r]));
  need(prior.every(r=>r.request.session===session.id&&r.request.revision===revision&&r.request.basis===basis),'该版待决不属于本会话或当前项目决定。');
  // Validate the entire patch before journaling it: existing rows are immutable,
  // a repeated subset is free, and independent arrivals can join an open round.
  const fresh=proposals.filter(({key,proposal})=>{
   const row=known.get(key);if(!row)return true;
   need(digestRequest(proposal)===digestRequest(row.request.proposal),'该阻塞已登记不同选项，不能替换原请求。');
   return false;
  });
  if(!fresh.length)return view(focus(proposals.map(p=>known.get(p.key)),now),now);
  need(!prior.length||prior.some(r=>!r.answer),'该轮规划决定已结算，不能追加新问题。');
  need(prior.length+fresh.length<=3,'一轮最多合并三个不同的规划问题。');
  const requests=fresh.map(({key,proposal})=>({id:randomUUID().replaceAll('-',''),session:session.id,revision,proposal,basis,expiresAt:now+planningTtlMs,
    ...(key!=='legacy:planning'?{blockerKey:key}:{})}));
  const opKey='choice/request/'+runId+'/'+revision+(prior.length?'/add/'+digestRequest(fresh.map(p=>p.key).sort()):'');
  commit(requests.length>1?batchOp:requestOp,requests.length>1?{requests}:requests[0],opKey);
  return view({request:requests[0]},now);
 });
}
// This recovery operation authenticates the caller at the remote boundary, then reads the
// command from the last settled native turn, never from RPC parameters or a prior turn.
// Limit work to the most recent 512 events; on ambiguity leave the ticket untouched.
function settledReply(session){
 const tail=session.seq;need(Number.isSafeInteger(tail)&&tail>0,'原聊回合不可验证。');
 const start=Math.max(0,tail-512),surface=new Set(session.surface?.nodes?.slice(-512)??[]);
 let ended,command;
 for(let at=tail-1;at>=start;at--){
  const e=session.eventAt(at);need(e&&session.isOwnSeq(at),'原聊回合不可验证。');
  if(ended===undefined&&e.type==='agent/inbox/spliced'&&e.data?.inserted?.length)
   throw Error('原聊已有下一条排队输入，请等当前回合结算。');
  if(e.type==='turn/end'){
   need(ended===undefined&&Number.isSafeInteger(e.data.turn),'原聊回合不可验证。');
   ended=e.data.turn;continue;
  }
  if(e.type==='turn/start'){
   need(ended!==undefined&&e.data.turn===ended&&command,'请等原聊当前回合结束，并确认本回合有完整选择指令。');
   return command;
  }
  if(e.type!=='user/message')continue;
  need(ended!==undefined,'请等原聊当前回合结束。');
  const d=e.data,kind=d?.source?.kind;
  if(['time-context','runtime-context','skill-catalog'].includes(kind)){
   // These are inert native context frames, not an answer; never inspect their words.
   need(!command,'原聊输入来源不明确。');continue;
  }
  need(!command&&kind==='user'&&d.source.principal===undefined&&surface.has(at)&&typeof d.source.rpcId==='string'&&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(d.source.rpcId)&&
    typeof d.id==='string'&&d.id.length>0&&d.id.length<=160&&
    d.content?.length===1&&d.content[0]?.type==='text','只接受原主聊的真实用户回复。');
  const m=typeof d.content[0].text==='string'&&reply.exec(d.content[0].text.trim());
  need(m,'原聊最近一条真实回复不是完整选项指令。');
  command={id:m[1],selected:Number(m[2]),messageId:d.id,seq:at};
 }
 throw Error('原聊当前回合不可验证，请先查看原工单。');
}
function actualReply(session){
 need(isRootChat(session),'只接受原主聊天的用户决定。');
 need(Array.isArray(session.surface?.nodes),'原主聊消息不可验证。');
 // A tool can be called after assistant/tool events; find the most recent user
 // message, but never skip an inherited, synthetic, or otherwise invalid one.
 for(let i=session.surface.nodes.length-1;i>=0;i--){
  const at=session.surface.nodes[i],e=session.eventAt(at);
  if(e?.type!=='user/message')continue;
  const d=e.data,part=d.content;
  need(session.isOwnSeq(at)&&d.source?.kind==='user'&&d.source.principal===undefined&&!String(d.source.rpcId??'').startsWith('ys-task:')&&
   typeof d.id==='string'&&d.id.length>0&&d.id.length<=160&&part?.length===1&&part[0].type==='text',
   '只接受原主聊的真实用户回复。');
  const txt=typeof part[0].text==='string'?part[0].text.trim():'';
  const renewal=reask.exec(txt);
  if(renewal){
   need(typeof d.source.rpcId==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(d.source.rpcId),'重问需要可核验的原生用户输入。');
   return {kind:'reask',id:renewal[1],messageId:d.id,seq:at};
  }
  const m=reply.exec(txt);
  need(m,'请由用户在原主聊发送完整选项指令。');
  return {id:m[1],selected:Number(m[2]),messageId:d.id,seq:at};
 }
 throw Error('原主聊尚无用户选择。');
}
function checkedRow(input,frames,session,currentBasis,allowRecorded,now){
 const row=rows(frames).find(r=>r.request.id===input.id);
 need(row?.request.id===input.id&&row.request.session===session.id&&row.request.revision===choiceRevision(frames),
  '选项不属于原会话的当前工单版本。');
 if(row.answer){
  need(allowRecorded&&row.answer.selected===input.selected,'该选项已处理，不能执行另一分支。');
 }else {
  need(!expired(row,now),'当前请求已到期；须在原主聊天显式重问。');
  need(row.request.basis===currentBasis,'项目决定已更正；旧选项不能接续。');
 }
 return row;
}
function recoveryInput(session,expectedRequestId){
 need(isRootChat(session),'只接受原主聊天的用户决定。');
 const input=settledReply(session);
 need(input.id===expectedRequestId,'选项不属于当前请求。');return input;
}
// Pure snapshot preflight. The commit path repeats these checks against the locked ledger.
export function inspectChoice(frames,session,currentBasis,expectedRequestId){
 checkedRow(recoveryInput(session,expectedRequestId),frames,session,currentBasis,false,Date.now());
}
// Reissue names a specific expired generation. Its successor inherits scope and options.
// Legacy unanswered frames have no established deadline: require reissue, never mint a
// fresh lifetime during read/recovery. Already accepted answers retain their history.
function renew(input,ledger,frames,session,basis,commit,now,runId){
 const key='choice/reask/'+runId+'/'+input.id,prior=ledger.findByOp(key);
 const current=rows(frames),row=current.find(r=>r.request.id===(prior?prior.payload.id:input.id));
 need(row&&row.request.session===session.id&&row.request.revision===choiceRevision(frames)&&row.request.basis===basis,'重问不属于当前请求、原会话或当前项目决定。');
 // Return the whole round at this lock boundary. The renewed card is only a
 // replacement for its own slot; sibling decisions remain visible and unchanged.
 const projected=(recorded,replacement)=>({recorded,reissued:true,choice:view(replacement,now),
   ...(current.length>1?{choices:current.map(r=>view(r===row?replacement:r,now))}:{})});
 if(prior){
  need(prior.op===reissuedOp&&prior.run_id===runId&&prior.payload.previousId===input.id,'原请求的重问回执不一致。');
  return projected(false,row);
 }
 need(expired(row,now),'只对已经到期且未回答的请求重问。');
 const id=randomUUID().replaceAll('-',''),expiresAt=now+planningTtlMs;
 commit(reissuedOp,{previousId:input.id,id,expiresAt,messageId:input.messageId,seq:input.seq},key);
 return projected(true,{request:{...row.request,id,expiresAt}});
}
export function acceptChoice(root,runId,session,currentBasis,expectedRequestId,{allowReissue=false}={}){
 const input=expectedRequestId===undefined?actualReply(session):recoveryInput(session,expectedRequestId);
 return locked(root,runId,(ledger,frames,commit,now)=>{
  if(input.kind==='reask'){
   need(expectedRequestId===undefined&&allowReissue,'重问只能由原主聊在仍待规划的原工单上明确提出。');
   return renew(input,ledger,frames,session,currentBasis,commit,now,runId);
  }
  const row=checkedRow(input,frames,session,currentBasis,true,now);
  if(row.answer)return {recorded:false,choice:view(row,now)};
  const answer={requestId:input.id,selected:input.selected,messageId:input.messageId,seq:input.seq};
  commit(answerOp,answer,'choice/answer/'+runId+'/'+input.id);
  // Derive the remaining group inside the same write lock. Concurrent answers
  // cannot both observe themselves as the last one and start the planner twice.
  const group=visible(frames,session).map(r=>view(r.request.id===input.id?{...r,answer}:r,now));
  return {recorded:true,choice:view({...row,answer},now),...(group.length>1?{choices:group}:{})};
 });
}
export function choiceForPlanning(frames,session,basis){
 const current=rows(frames),revision=choiceRevision(frames);
 if(!current.length)return null;
 need(isRootChat(session)&&current.every(r=>r.request.session===session.id&&r.request.revision===revision&&r.request.basis===basis),'当前项目决定或原会话已变化；不能接续旧选择。');
 if(current.some(r=>!r.answer?.selected))return null;
 const decisions=current.map(({request:r,answer:a})=>({id:r.id,question:r.proposal.question,selected:r.proposal.options[a.selected-1],
   ...(r.blockerKey?{blockerKey:r.blockerKey}:{})}));
 return decisions.length===1?decisions[0]:{decisions};
}
