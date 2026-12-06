// Internal ledger for a bounded original-chat proposal; no file access to the project,
// no owner answer, and no authority to render, sign or publish a production artifact.
import {createHash,randomBytes} from 'node:crypto';
import {closeSync,fstatSync,lstatSync,openSync,realpathSync,unlinkSync} from 'node:fs';
import {basename,dirname,isAbsolute,join,resolve} from 'node:path';
import {isDeepStrictEqual as eq} from 'node:util';
import {LedgerV2,canonical,digestRequest} from './task-engine/bin/ledger-v2.mjs';

const OP='narration_manuscript_proposed',SCHEMA='narration-manuscript-proposal/v1',TTL=30*60*1000;
const basisKeys=['projectRoot','sessionId','ticketId','revision','decisionVersion'];
const inputKeys=['script','scriptSHA256','afterSeq'],viewKeys=['code','script','scriptSHA256','afterSeq','expiresAt'];
const payloadKeys=['schema','scopeSHA256','revision','decisionVersion',...viewKeys];
const hash=v=>createHash('sha256').update(v).digest('hex');
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/u.test(x);
const scope=b=>hash(b.projectRoot+'\0'+b.sessionId);
const slot=(ticket,rev,n)=>[OP,ticket,rev,n].join('/');
const exact=(o,keys)=>o&&typeof o==='object'&&Object.getPrototypeOf(o)===Object.prototype&&Reflect.ownKeys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k)&&'value' in Object.getOwnPropertyDescriptor(o,k));
const take=(o,keys)=>Object.fromEntries(keys.map(k=>[k,o[k]]));
const seq=x=>Number.isSafeInteger(x)&&x>=0;
const need=x=>{if(!x)throw Object.assign(Error('原定稿提案或当前工单有变化；未签发新码。'),{code:'NARRATION_PROPOSAL_RECONCILE'});};
function basis(v){
 need(exact(v,basisKeys)&&typeof v.projectRoot==='string'&&isAbsolute(v.projectRoot)&&resolve(v.projectRoot)===v.projectRoot&&
 typeof v.sessionId==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(v.sessionId)&&typeof v.ticketId==='string'&&
 /^r-ui-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(v.ticketId)&&hex(v.revision)&&hex(v.decisionVersion));
 return Object.freeze(take(v,basisKeys));
}
function input(i){
 need(exact(i,inputKeys)&&hex(i.scriptSHA256)&&seq(i.afterSeq));const s=i.script;
 need(typeof s==='string'&&s.length<=220&&/\.txt$/iu.test(s)&&!/^auditions(?:\/|$)/iu.test(s)&&s.split('/').every(p=>
 p&&!p.startsWith('.')&&!/[ .]$|[\\:*?"<>|~\u0000-\u001f]/u.test(p)&&!/^(?:node_modules|credentials?|secrets?|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(p)));
 return Object.freeze(take(i,inputKeys));
}
function sameSource(p,b,i){return p&&p.decisionVersion===b.decisionVersion&&p.script===i.script&&p.scriptSHA256===i.scriptSHA256;}
function history(frames,b){
 need(Array.isArray(frames));const fs=frames.filter(f=>f.run_id===b.ticketId);
 let rev=null,n=0,last=null,lastSeq=0,cursor=0;const codes=new Set();need(fs[0]?.op==='new');
 for(const f of fs){
  need(Number.isSafeInteger(f.seq)&&f.seq>cursor);cursor=f.seq;
  if(f.op==='new'||f.op==='revise'){
   need(f.op!=='new'||rev===null);need(hex(f.hash));rev=f.hash;n=0;last=null;
  }
  if(f.op!==OP&&!String(f.op_id).startsWith(OP+'/'))continue;
  const p=f.payload;
  need(f.op===OP&&exact(p,payloadKeys)&&p.schema===SCHEMA&&p.scopeSHA256===scope(b)&&p.revision===rev&&
    hex(p.decisionVersion)&&typeof p.code==='string'&&/^[a-f0-9]{12}$/u.test(p.code)&&!codes.has(p.code));
  input(take(p,inputKeys));need(p.afterSeq>=lastSeq&&Number.isSafeInteger(p.expiresAt)&&p.expiresAt>=TTL&&
   typeof f.at==='string'&&Number.isSafeInteger(Date.parse(f.at))&&new Date(Date.parse(f.at)).toISOString()===f.at&&p.expiresAt-Date.parse(f.at)===TTL);
  need(!sameSource(last,p,p)&&f.op_id===slot(b.ticketId,rev,n+1)&&f.req_digest===digestRequest({op:OP,payload:p})&&
   eq(f.receipt,{op_id:f.op_id,run_id:b.ticketId,seq:f.seq,at:f.at,result:'committed'}));
  const {hash:sum,...body}=f;need(sum===hash(f.prev_hash+canonical(body)));codes.add(p.code);last=p;n++;lastSeq=p.afterSeq;
 }
 need(rev===b.revision);return {last,n,lastSeq};
}
const project=p=>Object.freeze(take(p,viewKeys));
export function visibleNarrationManuscriptProposal(frames,anchor){
 const b=basis(anchor),{last}=history(frames,b);
 // Never revive a previous code; expiration remains visible to the host and cannot change it into a new proposal.
 return last?.decisionVersion===b.decisionVersion?project(last):null;
}
function existing(root,b){
 need(typeof root==='string'&&isAbsolute(root)&&resolve(root)===root&&basename(dirname(root))==='sessions'&&basename(root)===scope(b));
 const d=lstatSync(root,{bigint:true}),f=join(root,'ledger-v2.ndjson'),s=lstatSync(f,{bigint:true});
 need(d.isDirectory()&&!d.isSymbolicLink()&&d.ino!==0n&&realpathSync.native(root)===root&&s.isFile()&&!s.isSymbolicLink()&&s.nlink===1n&&s.ino!==0n&&s.size>0n&&realpathSync.native(f)===f);return f;
}
export function issueNarrationManuscriptProposal(root,anchor,packet,live,{now=Date.now()}={}){
 const b=basis(anchor),i=input(packet);
 need(typeof live==='function'&&seq(now)&&Number.isFinite(new Date(now+TTL).getTime()));
 const file=existing(root,b),lock=join(root,'.united.lock'),fd=openSync(lock,'wx',0o600);
 try{
  need(live()===true);existing(root,b);const ledger=new LedgerV2(file),{last,n,lastSeq}=history(ledger.frames,b);
  if(sameSource(last,b,i)){
   need(live()===true);return {proposal:project(last),replayed:true};
  }
  need(i.afterSeq>=lastSeq);
  const code=randomBytes(6).toString('hex');
  need(!ledger.frames.some(f=>f.op===OP&&f.payload?.code===code));
  const p={schema:SCHEMA,scopeSHA256:scope(b),revision:b.revision,decisionVersion:b.decisionVersion,code,...i,expiresAt:now+TTL};
  const opId=slot(b.ticketId,b.revision,n+1);need(!ledger.findByOp(opId)&&live()===true);
  const x=ledger.commit({op:OP,runId:b.ticketId,opId,payload:p,at:new Date(now).toISOString()});
  need(!x.replayed&&x.frame.run_id===b.ticketId&&x.frame.op_id===opId);return {proposal:project(p),replayed:false};
 }finally{
  try{const a=fstatSync(fd,{bigint:true}),z=lstatSync(lock,{bigint:true});need(a.dev===z.dev&&a.ino===z.ino);}
  finally{closeSync(fd);}
  unlinkSync(lock);
 }
}