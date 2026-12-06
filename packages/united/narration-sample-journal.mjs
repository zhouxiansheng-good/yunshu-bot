// Internal journal of production only: neither an accessible CLI command nor an acceptance verdict.
// Callers supply frames from a verified LedgerV2 and hold exclusive project ownership while rendering/committing.
import {createHash} from 'node:crypto';
import {closeSync,fstatSync,lstatSync,openSync,readSync,realpathSync,unlinkSync} from 'node:fs';
import {basename,dirname,isAbsolute,join,resolve} from 'node:path';
import {isDeepStrictEqual as eq} from 'node:util';
import {LedgerV2,canonical,digestRequest} from './task-engine/bin/ledger-v2.mjs';

const op='narration_short_sample_produced',schema='narration-sample-render/v1';
const basisKeys=['projectRoot','ticketId','revision','generation','script','scriptSHA256','decisionVersion'];
const bindingKeys=[...basisKeys,'sessionId'];
const recordKeys=['schema','status','intentId','ticketId','revision','generation','scriptSHA256','decisionVersion','excerptSHA256','relative','assetSHA256','bytes','sampleRate','samples','channels'];
const flags=['replayed','recoveredReceipt'];
const sha=b=>createHash('sha256').update(b).digest('hex');
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/u.test(x);
const uuid=x=>typeof x==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(x);
const exact=(a,keys)=>a&&typeof a==='object'&&!Array.isArray(a)&&Object.getPrototypeOf(a)===Object.prototype&&
 Reflect.ownKeys(a).length===keys.length&&keys.every(k=>Object.hasOwn(a,k)&&'value' in Object.getOwnPropertyDescriptor(a,k));
const take=(o,keys)=>Object.fromEntries(keys.map(k=>[k,o[k]]));
const need=x=>{if(!x)throw Object.assign(Error('旁白短样与当前工单、账本或物理回执不一致。'),{code:'NARRATION_SAMPLE_RECONCILE'});};
const safeScript=s=>typeof s==='string'&&s.length<=220&&/\.txt$/iu.test(s)&&!/^auditions(?:\/|$)/iu.test(s)&&
 s.split('/').every(p=>p&&!p.startsWith('.')&&!/[ .]$|[\\:*?"<>|~\u0000-\u001f]/u.test(p)&&!/^(?:node_modules|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(p));
function checkBinding(b){
 need(exact(b,bindingKeys)&&typeof b.projectRoot==='string'&&isAbsolute(b.projectRoot)&&resolve(b.projectRoot)===b.projectRoot&&
  typeof b.sessionId==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(b.sessionId)&&typeof b.ticketId==='string'&&b.ticketId.startsWith('r-ui-')&&uuid(b.ticketId.slice(5))&&
  hex(b.revision)&&Number.isSafeInteger(b.generation)&&b.generation>0&&safeScript(b.script)&&hex(b.scriptSHA256)&&hex(b.decisionVersion));
}
const scope=b=>sha(b.projectRoot+'\0'+b.sessionId);
const slot=b=>[op,b.ticketId,b.revision,b.generation].join('/');
const fileRel=b=>['auditions',b.ticketId,'g-'+b.generation+'-'+b.revision,'sample.wav'].join('/');
function recordShape(r){
 return exact(r,recordKeys)&&r.schema===schema&&r.status==='awaiting_independent_listening'&&uuid(r.intentId)&&
  typeof r.ticketId==='string'&&r.ticketId.startsWith('r-ui-')&&uuid(r.ticketId.slice(5))&&hex(r.revision)&&
  Number.isSafeInteger(r.generation)&&r.generation>0&&[r.scriptSHA256,r.decisionVersion,r.assetSHA256,r.excerptSHA256].every(hex)&&
  r.relative===fileRel(r)&&r.channels===1&&Number.isSafeInteger(r.sampleRate)&&r.sampleRate>=8000&&r.sampleRate<=192000&&
  Number.isSafeInteger(r.samples)&&r.samples>0&&r.samples<=12*r.sampleRate&&r.bytes===44+2*r.samples&&r.bytes<=2*1024*1024;
}
function trustedRecord(r,b){
 need(recordShape(r)&&r.ticketId===b.ticketId&&r.revision===b.revision&&r.generation===b.generation&&r.scriptSHA256===b.scriptSHA256&&r.decisionVersion===b.decisionVersion);
 return take(r,recordKeys);
}
const opaquePathHash=b=>sha(b.script);
function payload(b,record){return {scopeSHA256:scope(b),scriptPathSHA256:opaquePathHash(b),record};}
function requireDir(p){const s=lstatSync(p,{bigint:true});need(s.isDirectory()&&!s.isSymbolicLink()&&s.ino!==0n&&realpathSync.native(p)===p);return s;}
function statRegular(p,max){const s=lstatSync(p,{bigint:true});need(s.isFile()&&!s.isSymbolicLink()&&s.ino!==0n&&s.nlink===1n&&s.size>0n&&s.size<=BigInt(max)&&realpathSync.native(p)===p);return s;}
const sameStat=(a,b)=>['dev','ino','size','ctimeNs','mtimeNs','nlink'].every(k=>a[k]===b[k]);
function bytes(p,max){
 const s=statRegular(p,max),fd=openSync(p,'r');
 try{need(sameStat(s,fstatSync(fd,{bigint:true})));const buf=Buffer.alloc(Number(s.size));
  for(let off=0;off<buf.length;){const n=readSync(fd,buf,off,buf.length-off,off);need(n>0);off+=n;}
  need(sameStat(s,fstatSync(fd,{bigint:true}))&&sameStat(s,statRegular(p,max)));return buf;
 }finally{closeSync(fd);}
}
function physical(b,r){
 // No user-provided output path is opened: every sibling is pinned to this generation.
 const path=join(b.projectRoot,fileRel(b)),d=dirname(path);requireDir(b.projectRoot);requireDir(d);
 const manuscript=bytes(join(b.projectRoot,b.script),4096);need(sha(manuscript)===b.scriptSHA256);
 const expectedBinding=sha(JSON.stringify(take(b,basisKeys)));
 const saved=bytes(join(d,'receipt.json'),2048);need(saved.equals(Buffer.from(JSON.stringify(r))));
 const prepared=bytes(join(d,'prepared.json'),2048),intent=bytes(join(d,'intent.json'),2048);
 need(prepared.equals(Buffer.from(JSON.stringify({schema:'narration-sample-prepared/v1',intentId:r.intentId,recordSHA256:sha(saved)}))));
 const info=JSON.parse(intent.toString('utf8'));
 need(Buffer.from(JSON.stringify(info)).equals(intent)&&eq(info,{schema:'narration-sample-intent/v1',bindingSHA256:expectedBinding,excerptSHA256:r.excerptSHA256,relative:r.relative,id:r.intentId}));
 const wav=bytes(path,2*1024*1024);
 need(wav.length===r.bytes&&sha(wav)===r.assetSHA256&&wav.toString('latin1',0,4)==='RIFF'&&wav.readUInt32LE(4)===wav.length-8&&
  wav.toString('latin1',8,16)==='WAVEfmt '&&wav.readUInt32LE(16)===16&&wav.readUInt16LE(20)===1&&wav.readUInt16LE(22)===1&&
  wav.readUInt32LE(24)===r.sampleRate&&wav.readUInt32LE(28)===r.sampleRate*2&&wav.readUInt16LE(32)===2&&wav.readUInt16LE(34)===16&&
  wav.toString('latin1',36,40)==='data'&&wav.readUInt32LE(40)===r.samples*2);
 return wav;
}
function current(frames,b){
 const own=frames.filter(f=>f.run_id===b.ticketId),rev=own.findLast(f=>f.op==='new'||f.op==='revise');
 need(own[0]?.op==='new'&&rev?.hash===b.revision&&own.filter(f=>f.op==='new').length===1);
 return {own,rev};
}
function ledgerSampleRecord(frames,b){
 checkBinding(b);const {own,rev}=current(frames,b);
 const found=own.filter(f=>f.op===op||f.op_id===slot(b));let result=null;
 for(const f of found){
  const p=f.payload,r=p?.record;need(f.op===op&&exact(p,['scopeSHA256','scriptPathSHA256','record'])&&hex(p.scopeSHA256)&&hex(p.scriptPathSHA256)&&recordShape(r)&&
   r.ticketId===b.ticketId&&f.op_id===slot(r)&&f.req_digest===digestRequest({op,payload:p})&&f.receipt?.result==='committed'&&
   f.receipt.run_id===b.ticketId&&f.receipt.op_id===f.op_id&&f.receipt.seq===f.seq&&f.receipt.at===f.at);
  const {hash,...body}=f;need(hash===sha(f.prev_hash+canonical(body)));
  if(r.revision!==b.revision)continue;
  // A stale source registration may never roll the current revision back to an older sample.
  need(r.generation<=b.generation);
  if(r.generation!==b.generation)continue;
  need(!result&&f.seq>rev.seq&&p.scopeSHA256===scope(b)&&p.scriptPathSHA256===opaquePathHash(b));
  result=trustedRecord(r,b);
 }
 return result;
}
// Metadata from the verified ledger only; neither a physical read nor a listening result.
export function shortNarrationSampleRecord(frames,b){
 const record=ledgerSampleRecord(frames,b);
 return record?Object.freeze(record):null;
}
export function visibleShortNarrationSample(frames,b){
 const result=ledgerSampleRecord(frames,b);
 if(result)physical(b,result);
 return result;
}
// A receipt view may preserve a registered sample while refusing to serve damaged local files.
// Validate the ledger outside the catch so a damaged authority log never becomes a normal status.
export function registeredShortNarrationSampleAvailability(frames,b,{allowUnavailable=false}={}){
 const record=ledgerSampleRecord(frames,b);
 if(!record)return null;
 try{physical(b,record);return {record,available:true};}
 catch(e){
  if(allowUnavailable&&(['ENOENT','ENOTDIR','NARRATION_SAMPLE_RECONCILE'].includes(e?.code)||e instanceof SyntaxError))
   return {record,available:false};
  throw e;
 }
}
/** The caller supplies verified LedgerV2 frames. Reject the wrong chat handle before touching any project file. */
export function readShortNarrationSample(frames,b,assertRecord){
 need(typeof assertRecord==='function');
 const found=ledgerSampleRecord(frames,b);
 if(!found)return null;
 const pinned=Object.freeze(take(b,bindingKeys)),record=Object.freeze(found);
 const decision=assertRecord(record);
 if(decision instanceof Promise)Promise.prototype.then.call(decision,undefined,()=>{});
 need(decision===undefined||decision===true);
 // Return the exact Buffer checked by physical(): the path is never reopened to supply the response.
 return {record,wav:physical(pinned,record)};
}
// Only a complete local delivery may be reconciled. This is not an authorization to generate or commit.
export function recoverableShortNarrationSample(b){
 checkBinding(b);
 const rel=fileRel(b),d=dirname(join(b.projectRoot,rel)),dirs=new Set([b.projectRoot]);
 for(const relative of [rel,b.script]){
  let parent=b.projectRoot;
  for(const part of relative.split('/').slice(0,-1)){parent=join(parent,part);dirs.add(parent);}
 }
 const paths=[[join(b.projectRoot,b.script),4096],[join(d,'intent.json'),2048],[join(d,'prepared.json'),2048],
  [join(d,'receipt.json'),2048],[join(d,'sample.wav'),2*1024*1024]];
 try{
  const dirIDs=[...dirs].map(p=>[p,requireDir(p)]),files=paths.map(([p,max])=>[p,max,statRegular(p,max)]);
  const raw=bytes(join(d,'receipt.json'),2048),record=trustedRecord(JSON.parse(raw.toString('utf8')),b);
  physical(b,record);
  // Close the between-files replacement window; the existing integrity checks pin each individual read.
  for(const [p,max,s] of files)need(sameStat(s,statRegular(p,max)));
  for(const [p,s] of dirIDs){const after=requireDir(p);need(s.dev===after.dev&&s.ino===after.ino);}
  return record;
 }catch(e){
  if(e?.code==='ENOENT'||e?.code==='ENOTDIR')return null; // no complete delivery
  if(e?.code==='NARRATION_SAMPLE_RECONCILE'||e instanceof SyntaxError)return null; // damaged/redirected, never rebuild
  throw e; // unknown I/O or permission failure is not evidence that nothing was produced
 }
}
// Presence is weaker than proof: even a broken link at a reserved leaf prevents rendering.
export function hasShortNarrationSampleState(b){
 checkBinding(b);
 let dir=b.projectRoot;requireDir(dir);
 for(const part of fileRel(b).split('/').slice(0,-1)){
  dir=join(dir,part);
  if(!lstatSync(dir,{throwIfNoEntry:false}))return false;
  requireDir(dir);
 }
 return ['intent.json','prepared.json','receipt.json','sample.wav'].some(n=>lstatSync(join(dir,n),{throwIfNoEntry:false})!==undefined);
}
// Compatibility with the previous conservative caller; never tell it an occupied slot is empty.
export function commitShortNarrationSample(root,b,proof,live){
 checkBinding(b);need(typeof live==='function'&&typeof root==='string'&&isAbsolute(root)&&resolve(root)===root&&
  basename(dirname(root))==='sessions'&&basename(root)===scope(b));
 need(exact(proof,[...recordKeys,...flags])&&flags.every(k=>typeof proof[k]==='boolean'));
 const record=trustedRecord(take(proof,recordKeys),b),dbFile=join(root,'ledger-v2.ndjson'),lock=join(root,'.united.lock');
 requireDir(root);statRegular(dbFile,Number.MAX_SAFE_INTEGER); // Never allow LedgerV2 to initialize new state.
 const fd=openSync(lock,'wx',0o600);
 try{
  need(live()===true);const db=new LedgerV2(dbFile),own=db.framesOf(b.ticketId);
  const previous=visibleShortNarrationSample(own,b),oldOp=db.findByOp(slot(b));
  if(previous){need(oldOp?.run_id===b.ticketId&&eq(previous,record)&&live()===true);return previous;}
  need(!oldOp);physical(b,record);need(live()===true);
  const f=db.commit({runId:b.ticketId,opId:slot(b),op,payload:payload(b,record),at:new Date().toISOString()}).frame;
  need(f.run_id===b.ticketId&&f.op===op);return record;
 }finally{
  try{const mine=fstatSync(fd,{bigint:true}),actual=lstatSync(lock,{bigint:true});need(mine.dev===actual.dev&&mine.ino===actual.ino);}
  finally{closeSync(fd);}
  unlinkSync(lock);
 }
}
