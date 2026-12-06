// Read-only bytes, not an approval or a general filesystem API.
// authority is assembled from the authenticated session and its *current* ticket. The
// dispatch revision and builder envelope's origin.digest must be independently verified
// by the adapter, NOT copied out of the submitted request or self-asserted by a worker.
import {createHash} from 'node:crypto';
import {lstat,open,realpath} from 'node:fs/promises';
import {isAbsolute,join,parse,resolve} from 'node:path';

const mib=1024*1024, fileCap=8*mib, totalCap=32*mib;
const hash=x=>createHash('sha256').update(x).digest('hex');
const digest=x=>typeof x==='string' && /^[a-f0-9]{64}$/u.test(x);
const id=x=>typeof x==='string' && /^[a-zA-Z0-9_-]{1,160}$/u.test(x);
const denied=()=>Object.assign(Error('当前工单没有可读取的该版媒体。'),{code:'TICKET_MEDIA_UNAVAILABLE'});
const need=ok=>{if(!ok)throw denied();};
const phases=new Set(['review','reviewing','awaiting_final_owner','approved','reported','changes_requested']);
const types={'video/mp4':'.mp4','audio/wav':'.wav'};
const count=(a,max)=>Array.isArray(a)&&a.length>0&&a.length<=max;
function safeName(s){
  return typeof s==='string'&&s.length>0&&s.length<=240&&s.split('/').every(part=>
    part&&part!=='.'&&part!=='..'&&!/[\\:\x00-\x1f\x7f*?"<>|%#]/u.test(part)&&
    !/[ .]$/u.test(part)&&! /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part));
}
function item(x){
  need(safeName(x?.path)&&typeof x.mime==='string'&&/^[-\w.+]+\/[-\w.+]+$/u.test(x.mime)&&
    digest(x.sha256)&&Number.isSafeInteger(x.bytes)&&x.bytes>0&&x.bytes<=fileCap);
}
const identity=x=>JSON.stringify([x.path,x.mime,x.bytes,x.sha256]);
function authorize(a){
  need(a&&id(a.sessionId)&&id(a.ticketId)&&typeof a.projectRoot==='string'&&isAbsolute(a.projectRoot)&&
    !a.projectRoot.startsWith('\\\\')&&resolve(a.projectRoot)===a.projectRoot&&a.projectRoot!==parse(a.projectRoot).root&&
    phases.has(a.phase)&&digest(a.head)&&digest(a.revision)&&a.deliveredRevision===a.revision&&digest(a.deliveryDigest)&&safeName(a.target));
  // A returned draft is visible for inspection only, never as an approved replacement.
  // Require independently sourced last-dispatch and receipt parent, not merely a current goal revision.
  if(a.phase==='changes_requested'||a.currentBuilderDispatch!==undefined||a.deliveredByDispatch!==undefined)
    need(id(a.currentBuilderDispatch)&&a.currentBuilderDispatch===a.deliveredByDispatch);
  const {digest:stored,...body}=a.delivery??{};
  need(stored===a.deliveryDigest&&count(body.files,256)&&count(body.channels?.receipts,32));
  const raw=JSON.stringify(body);need(Buffer.byteLength(raw,'utf8')<=2*mib&&hash(raw)===stored);
  // A target must occur exactly once in the ordinary file manifest AND the producer's graph.
  const graph=new Map(),versions=new Map(),files=new Map();
  for(const f of body.files){
    need(safeName(f?.path)&&digest(f.sha256)&&!files.has(f.path.toLowerCase()));files.set(f.path.toLowerCase(),f);
  }
  for(const receipt of body.channels.receipts){
    need(count(receipt?.artifacts,32));
    for(const out of receipt.artifacts){
      need(safeName(out?.path)&&!graph.has(out.path.toLowerCase()));graph.set(out.path.toLowerCase(),out);
    }
  }
  const target=graph.get(a.target.toLowerCase()),registered=files.get(a.target.toLowerCase());
  need(target?.path===a.target&&registered?.path===a.target&&registered.sha256===target.sha256&&
    Object.hasOwn(types,target.mime)&&a.target.toLowerCase().endsWith(types[target.mime]));
  const active=new Set(),done=new Set(),leaves=[];let total=0;
  const visit=(x,depth)=>{
    item(x);const key=x.path.toLowerCase(),sig=identity(x);
    need(depth<=16&&!active.has(key)&&(!versions.has(key)||versions.get(key)===sig));
    if(done.has(key))return;
    versions.set(key,sig);active.add(key);
    const own=graph.get(key);
    if(own){
      item(own);const f=files.get(key);
      need(identity(own)===sig&&f?.path===x.path&&f.sha256===x.sha256&&count(own.inputs,16));
      const used=new Set();
      for(const parent of own.inputs){item(parent);const pk=parent.path.toLowerCase();need(!used.has(pk));used.add(pk);visit(parent,depth+1);}
    }
    total+=x.bytes;need(total<=totalCap&&leaves.length<48);
    leaves.push({path:x.path,mime:x.mime,bytes:x.bytes,sha256:x.sha256});
    active.delete(key);done.add(key);
  };
  visit(target,0);
  const mediaBinding=hash(JSON.stringify(['ticket-media-v1',a.sessionId,a.ticketId,a.projectRoot,
    a.head,a.revision,a.phase,a.currentBuilderDispatch??null,stored,identity(target)]));
  return {descriptor:{ticketId:a.ticketId,mediaBinding,mime:target.mime,byteLength:target.bytes,sha256:target.sha256,
    phase:a.phase,reviewOnly:true},
    root:a.projectRoot,leaves,target:target.path};
}

// Metadata-only: never opens an artifact and never returns file names, local paths or URLs.
export function describeTicketMedia(authority){
  try{return authorize(authority).descriptor;}catch{return null;}
}
const sameFile=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&
  a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs&&a.nlink===1n&&b.nlink===1n;
async function scoped(root,name){
  need(await realpath(root)===root&&(await lstat(root)).isDirectory());
  let path=root;const parts=name.split('/');
  for(const [i,part] of parts.entries()){
    path=join(path,part);
    const s=await lstat(path,{bigint:true});
    need(!s.isSymbolicLink()&&(i+1<parts.length?s.isDirectory():s.isFile()&&s.nlink===1n));
  }
  need(await realpath(path)===path);return path;
}
// Never release a stream/path. Hash the exact returned bytes, bound the read, check both
// handle and named file identities again, then re-check the live grant after filesystem I/O.
async function version(root,entry,keep){
  const path=await scoped(root,entry.path),first=await lstat(path,{bigint:true});
  need(first.isFile()&&first.size===BigInt(entry.bytes)&&first.nlink===1n);
  const fd=await open(path,'r');
  try{
    const before=await fd.stat({bigint:true});need(before.isFile()&&sameFile(first,before));
    const buf=Buffer.allocUnsafe(keep?entry.bytes:Math.min(entry.bytes,65536)),h=createHash('sha256');
    let pos=0;
    while(pos<entry.bytes){
      const offset=keep?pos:0,len=Math.min(buf.length-offset,entry.bytes-pos);
      const {bytesRead}=await fd.read(buf,offset,len,pos);need(bytesRead>0);
      h.update(buf.subarray(offset,offset+bytesRead));pos+=bytesRead;
    }
    need(h.digest('hex')===entry.sha256&&sameFile(before,await fd.stat({bigint:true}))&&
      path===await scoped(root,entry.path)&&sameFile(before,await lstat(path,{bigint:true})));
    return {bytes:keep?buf:null,path,stat:before};
  }finally{await fd.close();}
}
// Ordinary delivery preview shares the guarded reader but does not take a media grant.
export async function readVerifiedDeliveryText(root,name,sha256){
  need(isAbsolute(root)&&root!==parse(root).root&&safeName(name)&&/\.(?:txt|md|json)$/iu.test(name)&&digest(sha256));
  const path=await scoped(root,name);
  const current=await lstat(path);
  need(current.size<=256*1024);
  const {bytes}=await version(root,{path:name,bytes:current.size,sha256},true);
  return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
}
function magic(buf,mime){
  if(mime==='audio/wav')return buf.length>=12&&buf.toString('ascii',0,4)==='RIFF'&&buf.toString('ascii',8,12)==='WAVE';
  return mime==='video/mp4'&&buf.length>=16&&buf.toString('ascii',4,8)==='ftyp'&&
    buf.readUInt32BE(0)>=16&&buf.readUInt32BE(0)<=buf.length;
}
export async function readTicketMedia(loadCurrent,request){
  try{
    need(typeof loadCurrent==='function'&&request&&Object.keys(request).sort().join(',')==='mediaBinding,ticketId'&&
      id(request.ticketId)&&digest(request.mediaBinding));
    const {ticketId,mediaBinding}=request; // Never pass request paths or session IDs to a resolver.
    const current=async()=>{const g=authorize(await loadCurrent());need(g.descriptor.ticketId===ticketId&&
      g.descriptor.mediaBinding===mediaBinding);return g;};
    const g=await current(),stamps=[];let output=null;
    for(const leaf of g.leaves){
      const sample=await version(g.root,leaf,leaf.path===g.target);
      stamps.push([leaf.path,sample.stat]);
      if(sample.bytes)output={mime:leaf.mime,byteLength:leaf.bytes,sha256:leaf.sha256,bytes:sample.bytes};
    }
    need(output&&magic(output.bytes,output.mime));
    for(const [name,stat] of stamps){const path=await scoped(g.root,name);need(sameFile(stat,await lstat(path,{bigint:true})));}
    await current();return output;
  }catch{throw denied();}
}
