// Owner acceptance is a separate purpose from a planning choice. Only the original
// ticket ledger owns its request/answer; no panel state or model return supplies a vote.
import {randomUUID} from 'node:crypto';
import {openSync,closeSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {LedgerV2} from './task-engine/bin/ledger-v2.mjs';
import {isRootChat} from './human-choice.mjs';

const requestOp='creative_final_request',answerOp='creative_final_answer',purpose='creative_final';
const need=(ok,msg)=>{if(!ok)throw Error(msg);};
const hex=/^[a-f0-9]{64}$/u,short=/^[a-f0-9]{32}$/u;
const command=/^云舒成品 ([a-f0-9]{32}) (满意|退回)$/u;
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu;
const previewName=/(?:样片|样音|样稿|试听样|试看片|仅供预览|仅.*预览|本地预览|(?:^|[^a-z])(?:sample|preview|draft|demo)(?:$|[^a-z]))/iu;
function finalFile(t,preview){
 // Scope is the deliverable declared on the original ticket, not a model's guess from the last file.
 const target=t.frames[0]?.payload?.panel?.target;
 const original=t.frames[0]?.payload, intent=[t.title??original?.goal,original?.acceptance].filter(v=>typeof v==='string').join(' ');
 // Without a declared final scope an old sample/demonstration ticket cannot mint an owner acceptance.
 const finalIntent=/(?:完整|最终|正式)(?:成片|成品|作品|交付物|版本)|成品终验|final (?:deliverable|artifact|cut|film|product)/iu;
 if(!target||!preview.files.some(f=>f.path===target)||(original?.panel?.finalAcceptance!=='owner'&&!finalIntent.test(intent))||previewName.test(intent)||previewName.test(target))return null;
 return target;
}
function latest(frames,session,gate){
 if(!gate||gate.reason==='creative_reviewer_identity_unverified'||!isRootChat(session))return null;
 const f=frames.findLast(row=>row.op===requestOp||row.op==='revise'||row.op==='new');
 const req=f?.op===requestOp?f.payload:null;
 return req?.purpose===purpose&&req.session===session.id&&req.binding===gate.binding&&
   req.revision===gate.revision&&req.reviewId===gate.reviewId?req:null;
}
// Discover candidates from already verified frames. No work-directory walk or file hashing on panel reads.
export function waitingQualityCandidates(frames,session){
 const rows=new Map();
 if(!isRootChat(session)||!Array.isArray(frames))return rows;
 for(const f of frames){
  const id=f.run_id,p=f.payload;
  if(f.op==='revise')rows.delete(id);
  else if(f.op===requestOp){
   rows.delete(id);
   if(p?.session===session.id&&p.purpose===purpose&&short.test(p.id))rows.set(id,p.id);
  }else if(f.op===answerOp&&rows.get(id)===p?.requestId)rows.delete(id);
 }
 return rows;
}
export function qualityCard(t,session,gate,files){
 const req=latest(t.frames,session,gate);
 if(!req||!short.test(req.id)||!Array.isArray(files))return null;
 const target=finalFile(t,{files});if(!target)return null;
 const state=gate.status;
 return {requestId:req.id,status:state,binding:req.binding,revision:req.revision,reviewId:req.reviewId,target,
   files:files.map(({path,sha256})=>({path,sha256})),
   ...(state==='waiting'?{commands:['满意','退回'].map(word=>'云舒成品 '+req.id+' '+word)}:{})};
}
function locked(root,run,fn){
 const path=join(root,'.united.lock');let fd;
 try{fd=openSync(path,'wx');}catch(e){if(e.code==='EEXIST')throw Error('原工单正在提交，请稍后核对。');throw e;}
 try{
  const ledger=new LedgerV2(join(root,'ledger-v2.ndjson')),frames=ledger.framesOf(run);
  return fn(ledger,frames,(op,payload,opId)=>ledger.commit({runId:run,op,payload,opId,at:new Date().toISOString()}));
 }finally{try{closeSync(fd);}finally{unlinkSync(path);}}
}
export function openFinalQuality(root,run,session,checked){
 if(!isRootChat(session)||!Number.isSafeInteger(session.seq)||session.seq<0)return;
 return locked(root,run,(ledger,frames,commit)=>{
  const {t,gate,preview}=checked(ledger);
  if(!gate||gate.reason==='creative_reviewer_identity_unverified'||!preview||!finalFile(t,preview)||latest(frames,session,gate))return;
  need(hex.test(gate.revision)&&hex.test(gate.binding)&&typeof gate.reviewId==='string'&&gate.reviewId.length>0,'成品审核缺少版本。');
  const body={id:randomUUID().replaceAll('-',''),purpose,session:session.id,revision:gate.revision,binding:gate.binding,
    reviewId:gate.reviewId,afterSeq:session.seq};
  commit(requestOp,body,'final/request/'+run+'/'+gate.revision+'/'+gate.binding+'/'+gate.reviewId);
 });
}
function actualSettled(session){
 need(isRootChat(session)&&typeof session.eventAt==='function'&&typeof session.isOwnSeq==='function'&&
  Number.isSafeInteger(session.seq)&&session.seq>0&&Array.isArray(session.surface?.nodes),'无法核实原主聊回合。');
 const surface=new Set(session.surface.nodes.slice(-512));let turn,found;
 for(let i=session.seq-1;i>=Math.max(0,session.seq-512);i--){
  const e=session.eventAt(i);need(e&&session.isOwnSeq(i),'不能用继承的回合作成品意见。');
  if(e.type==='agent/inbox/spliced'&&e.data?.inserted?.length&&!Number.isInteger(turn))throw Error('原聊已有新输入，请在回合结束后核对。');
  if(e.type==='turn/end'){need(turn===undefined&&Number.isSafeInteger(e.data?.turn),'原聊回合不明确。');turn=e.data.turn;continue;}
  if(e.type==='turn/start'){
   need(turn!==undefined&&turn===e.data?.turn&&found,'只接受当前已结束原聊回合的成品意见。');return found;
  }
  if(e.type!=='user/message')continue;
  const d=e.data;
  need(turn!==undefined,'请等待本轮原聊结束。');
  if(['time-context','runtime-context','skill-catalog'].includes(d?.source?.kind)){need(!found,'原生输入排序不明确。');continue;}
  need(!found&&surface.has(i)&&d?.source?.kind==='user'&&d.source.principal===undefined&&typeof d.source.rpcId==='string'&&uuid.test(d.source.rpcId)&&
   typeof d.id==='string'&&d.id.length>0&&d.id.length<=160&&d.content?.length===1&&d.content[0]?.type==='text','只接受原聊本人输入，不接受代答。');
  const m=typeof d.content[0].text==='string'&&command.exec(d.content[0].text);need(m,'最近一条原聊回复不是完整成品验收指令。');
  found={requestId:m[1],decision:m[2]==='满意'?'accepted':'rejected',messageId:d.id,seq:i};
 }
 throw Error('无法核实成品验收所在回合。');
}
export function acceptFinalQuality(root,run,session,requestId,checked){
 const input=actualSettled(session);need(input.requestId===requestId,'原聊回复不属于此成品请求。');
 return locked(root,run,(ledger,frames,commit)=>{
  const {t,gate,preview}=checked(ledger),req=latest(frames,session,gate);
  need(req?.id===requestId&&Number.isSafeInteger(req.afterSeq)&&req.afterSeq>=0&&input.seq>=req.afterSeq&&
   preview&&finalFile(t,preview),'成品意见不属于当前完整版本，或明确目标缺失。');
  const existing=frames.findLast(f=>f.op===answerOp&&f.payload?.requestId===req.id);
  if(existing){need(existing.payload.decision===input.decision&&gate.status===input.decision,'此版成品已有不同意见。');return {recorded:false};}
  need(gate.status==='waiting','当前原票不在等待此次成品意见。');
  const body={purpose,session:req.session,revision:req.revision,binding:req.binding,reviewId:req.reviewId,...input};
  commit(answerOp,body,'final/answer/'+run+'/'+req.id);return {recorded:true};
 });
}
