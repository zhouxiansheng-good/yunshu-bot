// One ephemeral raw-version witness for an individually observed native read. Never persist
// manuscript bytes or use client text as a pathname. Lost or expired observations require a new read.
import {isAbsolute,join,resolve as abs} from 'node:path';
import {inspectManuscriptBytes} from '../system/narration-manuscript-bytes.mjs';
import {sessionFile,hasPendingMutation} from './projection.mjs';

const ttl=600000,limit=32,hex=s=>typeof s==='string'&&/^[0-9a-f]{64}$/u.test(s);
const index=n=>Number.isSafeInteger(n)&&n>=0;
const stale=()=>{throw Object.assign(Error('请在原会话重新完整读回旁白文件。'),{code:'MANUSCRIPT_WITNESS_UNAVAILABLE'});};
const check=x=>{if(!x)throw Object.assign(Error('旁白文件回执的来源或版本不一致。'),{code:'MANUSCRIPT_WITNESS_MISMATCH'});};
const own=(s,n)=>typeof s?.isOwnSeq==='function'&&s.isOwnSeq(n)===true;
const rootSession=s=>s?.header&&s.header.isSeeded!==true&&s.header.parentSession==null&&(s.header.delegationDepth??0)===0&&
 (['main','primary','user'].includes(s.header.origin)||(s.header.origin===undefined&&s.header.version===4&&s.header.isSeeded===false));
const stamp=(call,other)=>other&&other.name==='read'&&call.id===other.id&&call.seq===other.seq&&call.step===other.step&&call.key===other.key;
const fields=o=>!!o&&typeof o==='object'&&!Array.isArray(o)&&Reflect.ownKeys(o).length===2&&
 ['turn','readSeq'].every(k=>Object.hasOwn(o,k)&&'value' in Object.getOwnPropertyDescriptor(o,k));

export function createManuscriptWitness({fs,stateOf,enrolled,enabled,clock=Date.now,inspect=inspectManuscriptBytes}){
 const store=new WeakMap();
 function family(agent,s,root,signal){
  signal?.throwIfAborted();
  if(!agent||!s||agent.session!==s||!rootSession(s)||typeof s.id!=='string'||!s.id||agent.id!==s.id||
   enabled()!==true||enrolled(agent)!==true||!root||!isAbsolute(root)||root!==abs(root)||s.header.cwd!==root)stale();
  const state=stateOf(s);if(!state||state.root!==root)stale();return state;
 }
 function time(){const n=clock();check(index(n));return n;}
 function currentList(s){
  const list=store.get(s),n=time();if(list)for(const [k,row] of list)if(n<row.at||n-row.at>=ttl)list.delete(k);
  return list;
 }
 function address(state,root,file,target){
  if(!file||typeof file.relative!=='string'||!file.relative||file.relative.length>220||!/\.txt$/iu.test(file.relative)||/^auditions(?:\/|$)/iu.test(file.relative)||
    !file.relative.split('/').every(p=>p&&!p.startsWith('.')&&!/[ .]$|[\\:*?"<>|~\u0000-\u001f]/u.test(p)&&
     !/^(?:credentials?|secrets?|node_modules|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(p)))stale();
  const mapped=fs.processPath(target);
  if(mapped!==file.path||join(root,...file.relative.split('/'))!==file.path)stale();
  const expected=sessionFile(state,mapped);
  if(!expected||expected.key!==file.key||expected.relative!==file.relative||expected.path!==file.path)stale();
 }
 async function versionSize(row,current,signal){
  current();
  const v=await fs.stat(row.target,signal);current();
  if(!v||v.type!=='file'||!index(v.size)||v.size===0||v.size>4096||v.version!==row.version)stale();
  return v.size;
 }
 async function read(row,current,signal){
  const size=await versionSize(row,current,signal),proof=await inspect(row.root,row.file.relative,current,signal);
  current();check(await versionSize(row,current,signal)===size&&proof?.bytes===size&&hex(proof.scriptSHA256)&&proof.normalizedReadSHA256===row.textSHA256);
  current();return {script:row.file.relative,scriptSHA256:proof.scriptSHA256,bytes:size};
 }
 const wrap=async fn=>{
  try{return await fn();}catch(e){if(e?.code==='MANUSCRIPT_WITNESS_UNAVAILABLE'||e?.code==='ENOENT')return null;throw e;}
 };
 function capture({agent,turn,call,file,target,version,textSHA256},signal){return wrap(async()=>{
   const s=agent?.session,root=s?.header?.cwd;
   if(!index(turn)||!call||call.name!=='read'||typeof call.id!=='string'||!call.id||!index(call.seq)||!index(call.step)||typeof version!=='string'||!version||!hex(textSHA256))return null;
   const captured={name:'read',id:call.id,seq:call.seq,step:call.step,key:call.key};
   const row={turn,call:captured,file:{path:file?.path,relative:file?.relative,key:file?.key},target,version,textSHA256,root};
   const current=()=>{
    const state=family(agent,s,root,signal);address(state,root,row.file,target);
    if(state.turn!==turn||!own(s,captured.seq)||captured.key!==row.file.key||
     !Array.isArray(state.active?.calls)||state.active.calls.filter(c=>stamp(captured,c)).length!==1||hasPendingMutation(state.active.calls,captured.key))stale();
   };
   const proof=await read(row,current,signal);current();
   let list=currentList(s);if(!list){list=new Map();store.set(s,list);}
   const key=turn+':'+captured.seq,existing=list.get(key);
   if(existing){check(stamp(captured,existing.call)&&existing.raw===proof.scriptSHA256&&existing.version===version&&existing.file.path===row.file.path);return true;}
   while(list.size>=limit)list.delete(list.keys().next().value);
   list.set(key,{...row,raw:proof.scriptSHA256,bytes:proof.bytes,at:time()});return true;
  });}
 function collect(agent,p,signal,metadataOnly){return wrap(async()=>{
   if(!fields(p)||!index(p.turn)||!index(p.readSeq))return null;
   const {turn,readSeq}=p,s=agent?.session,root=s?.header?.cwd;
   let pinned=null;
   const current=()=>{
    const state=family(agent,s,root,signal),list=currentList(s);
    if(!list?.size||!own(s,readSeq)||typeof s.eventAt!=='function')stale();
    const entry=state.view?.turns?.[String(turn)];if(!entry||!['replied','ended'].includes(entry.end)||!Array.isArray(entry.files))stale();
    const hits=entry.files.filter(r=>r?.readSeq===readSeq);
    if(!hits.length)stale();check(hits.length===1);
    const f=hits[0];if(f.verification!=='matched')stale();
    const event=s.eventAt(readSeq),parents=event?.sourceEventSeqs;
    check(event?.type==='tool/result'&&event.seq===readSeq&&event.surfaceOp==='append'&&Array.isArray(parents)&&parents.length===1&&index(parents[0])&&parents[0]<readSeq);
    const row=list.get(turn+':'+parents[0]);if(!row||!own(s,parents[0]))stale();if(pinned&&pinned!==row)stale();
    const d=event.data,m=d?.message;
    check(row.turn===turn&&f.key===row.file.key&&f.relative===row.file.relative&&f.hash===row.textSHA256&&
     index(f.writeSeq)&&f.writeSeq<row.call.seq&&row.call.seq===parents[0]&&d?.turn===turn&&d.step===row.call.step&&!d.error&&m?.role==='tool'&&!m.isError&&
     m.toolCallId===row.call.id&&m.source?.kind==='tool'&&m.source.callId===row.call.id);
    if(hasPendingMutation(state.active?.calls??[],row.file.key))stale();
    address(state,root,row.file,row.target);pinned=row;
   };
   current();
   if(metadataOnly){
    // The card can present a prior witness; only resolve may re-read the manuscript for a commit.
    const size=await versionSize(pinned,current,signal);current();
    check(size===pinned.bytes&&hex(pinned.raw));
    return {script:pinned.file.relative,scriptSHA256:pinned.raw};
   }
   const proof=await read(pinned,current,signal);current();
   check(proof.scriptSHA256===pinned.raw&&proof.bytes===pinned.bytes);
   return {script:proof.script,scriptSHA256:proof.scriptSHA256};
  });}
 return {capture,peek:(agent,p,signal)=>collect(agent,p,signal,true),resolve:(agent,p,signal)=>collect(agent,p,signal,false)};
}
