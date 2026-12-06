// Internal original-chat ingress supplies a previously witnessed local manuscript. The journal
// records provenance, never opens the manuscript, never renders audio, and never authorizes a review.
import {createHash} from 'node:crypto';
import {openSync,closeSync,lstatSync,fstatSync,realpathSync,unlinkSync} from 'node:fs';
import {isAbsolute,resolve,dirname,basename,join} from 'node:path';
import {isDeepStrictEqual as eq} from 'node:util';
import {LedgerV2,canonical,digestRequest} from './task-engine/bin/ledger-v2.mjs';

const OP='narration_manuscript_frozen', SCHEMA='narration-manuscript-frozen/v1';
const basisKeys=['projectRoot','sessionId','ticketId','revision','decisionVersion'];
const inputKeys=['script','scriptSHA256','messageSeq','messageId','rpcId'];
const recordKeys=['schema','scopeSHA256','revision','generation','decisionVersion',...inputKeys];
const hash=s=>createHash('sha256').update(s).digest('hex');
const hex=x=>typeof x==='string'&&/^[0-9a-f]{64}$/u.test(x);
const uuid=x=>typeof x==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(x);
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype&&
 Reflect.ownKeys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k)&&'value' in Object.getOwnPropertyDescriptor(v,k));
const take=(o,keys)=>Object.fromEntries(keys.map(k=>[k,o[k]]));
const need=x=>{if(!x)throw Object.assign(Error('定稿原单、原聊来源或当前代次不一致；未登记新稿。'),{code:'NARRATION_MANUSCRIPT_RECONCILE'});};
const scope=b=>hash(b.projectRoot+'\0'+b.sessionId);
const slot=(ticket,revision,generation)=>[OP,ticket,revision,generation].join('/');
const positive=n=>Number.isSafeInteger(n)&&n>0;
function basis(b){
 need(exact(b,basisKeys)&&typeof b.projectRoot==='string'&&isAbsolute(b.projectRoot)&&resolve(b.projectRoot)===b.projectRoot&&
 typeof b.sessionId==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(b.sessionId)&&typeof b.ticketId==='string'&&
 b.ticketId.startsWith('r-ui-')&&uuid(b.ticketId.slice(5))&&hex(b.revision)&&hex(b.decisionVersion));return Object.freeze(take(b,basisKeys));
}
function source(i){
 need(exact(i,inputKeys));const s=i.script;
 need(typeof s==='string'&&s.length<=220&&/\.txt$/iu.test(s)&&!/^auditions(?:\/|$)/iu.test(s)&&
 s.split('/').every(p=>p&&!p.startsWith('.')&&!/[ .]$|[\\:*?"<>|~\u0000-\u001f]/u.test(p)&&!/^(?:node_modules|credentials?|secrets?|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(p))&&
 hex(i.scriptSHA256)&&Number.isSafeInteger(i.messageSeq)&&i.messageSeq>=0&&typeof i.messageId==='string'&&
 /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u.test(i.messageId)&&uuid(i.rpcId));
 return Object.freeze(take(i,inputKeys));
}
function project(b,r){return Object.freeze({...b,generation:r.generation,script:r.script,scriptSHA256:r.scriptSHA256});}
function verifyFrame(f,b,rev,generation){
 const p=f.payload;
 need(f.op===OP&&exact(p,recordKeys)&&p.schema===SCHEMA&&p.scopeSHA256===scope(b)&&p.revision===rev&&
 p.generation===generation&&positive(p.generation)&&hex(p.decisionVersion)&&f.op_id===slot(b.ticketId,p.revision,p.generation)&&
 f.req_digest===digestRequest({op:OP,payload:p})&&eq(f.receipt,{op_id:f.op_id,run_id:b.ticketId,seq:f.seq,at:f.at,result:'committed'}));
 source(take(p,inputKeys));
 const {hash:sum,...body}=f;need(sum===hash(f.prev_hash+canonical(body)));return p;
}
function history(frames,b){
 need(Array.isArray(frames));
 const own=frames.filter(f=>f.run_id===b.ticketId),ids=new Set(),rpcs=new Set();
 let rev=null,last=null,lastSeq=-1,priorFrame=0;
 need(own[0]?.op==='new');
 for(const f of own){
  need(Number.isSafeInteger(f.seq)&&f.seq>priorFrame);priorFrame=f.seq;
  if(f.op==='new'||f.op==='revise'){
   need(f.op!=='new'||rev===null);need(hex(f.hash));rev=f.hash;last=null;
  }
  if(f.op!==OP&&!String(f.op_id).startsWith(OP+'/'))continue;
  const row=verifyFrame(f,b,rev,(last?.generation??0)+1);
  need(row.messageSeq>lastSeq&&!ids.has(row.messageId)&&!rpcs.has(row.rpcId.toLowerCase()));
  need(!last||row.decisionVersion!==last.decisionVersion||row.script!==last.script||row.scriptSHA256!==last.scriptSHA256);
  ids.add(row.messageId);rpcs.add(row.rpcId.toLowerCase());lastSeq=row.messageSeq;last=row;
 }
 need(rev===b.revision);return {last,lastSeq,ids,rpcs};
}
export function visibleNarrationManuscript(frames,basisInput){
 const b=basis(basisInput),{last}=history(frames,b);
 // Do not search backwards: a changed voice decision cannot revive an older generation.
 return last?.decisionVersion===b.decisionVersion?project(b,last):null;
}
function safeExisting(root,b){
 need(typeof root==='string'&&isAbsolute(root)&&resolve(root)===root&&basename(dirname(root))==='sessions'&&basename(root)===scope(b));
 const d=lstatSync(root,{bigint:true}),file=join(root,'ledger-v2.ndjson'),f=lstatSync(file,{bigint:true});
 need(d.isDirectory()&&!d.isSymbolicLink()&&d.ino!==0n&&realpathSync.native(root)===root&&
 f.isFile()&&!f.isSymbolicLink()&&f.ino!==0n&&f.nlink===1n&&f.size>0n&&realpathSync.native(file)===file);
 return file;
}
export function freezeNarrationManuscript(root,basisInput,input,live){
 const b=basis(basisInput),i=source(input);need(typeof live==='function');
 const file=safeExisting(root,b),lock=join(root,'.united.lock'),fd=openSync(lock,'wx',0o600);
 try{
  need(live()===true);safeExisting(root,b);
  const ledger=new LedgerV2(file),{last,lastSeq,ids,rpcs}=history(ledger.frames,b);
  // A single native command is not authority to register manuscripts for two tickets.
  need(!ledger.frames.some(f=>f.run_id!==b.ticketId&&f.op===OP&&f.payload?.scopeSHA256===scope(b)&&
   (f.payload.messageSeq===i.messageSeq||f.payload.messageId===i.messageId||f.payload.rpcId?.toLowerCase()===i.rpcId.toLowerCase())));
  if(last&&last.decisionVersion===b.decisionVersion&&eq(i,take(last,inputKeys))){
   need(live()===true);return {binding:project(b,last),replayed:true};
  }
  need(i.messageSeq>lastSeq&&!ids.has(i.messageId)&&!rpcs.has(i.rpcId.toLowerCase()));
  // A fresh independent command can reconfirm the identical current manuscript. It is not a new edit.
  // Check sequence and unique native IDs first; an older registration can never become current again.
  if(last&&last.decisionVersion===b.decisionVersion&&last.script===i.script&&last.scriptSHA256===i.scriptSHA256){
   need(live()===true);return {binding:project(b,last),replayed:true};
  }
  const generation=(last?.generation??0)+1;need(positive(generation));
  const payload={schema:SCHEMA,scopeSHA256:scope(b),revision:b.revision,generation,decisionVersion:b.decisionVersion,...i};
  const opId=slot(b.ticketId,b.revision,generation);
  need(!ledger.findByOp(opId)&&live()===true);
  const result=ledger.commit({op:OP,opId,runId:b.ticketId,payload,at:new Date().toISOString()});
  need(!result.replayed&&result.frame.run_id===b.ticketId&&result.frame.op_id===opId);
  return {binding:project(b,payload),replayed:false};
 }finally{
  try{const a=fstatSync(fd,{bigint:true}),z=lstatSync(lock,{bigint:true});need(a.dev===z.dev&&a.ino===z.ino);}
  finally{closeSync(fd);}
  unlinkSync(lock);
 }
}