// Explicit rebuild projects an already committed manual hosted builder receipt. It
// never admits evidence, restarts a member, or reconstructs a superseded dispatch.
import {randomUUID} from 'node:crypto';
import {closeSync,fstatSync,fsyncSync,linkSync,lstatSync,openSync,readSync,realpathSync,unlinkSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {hostedReceiptId} from './receipt-generation.mjs';
import {verifyReceivedEnvelope} from './verdict-evidence.mjs';

const statOptions={bigint:true,throwIfNoEntry:false};
const sameFile=(a,b)=>b&&['dev','ino','size','mtimeNs','ctimeNs'].every(k=>a[k]===b[k]);
const unsafe=()=>{throw Error('收件投影文件或项目范围无法核对。');};
function receiptBytes(file,before,state,frame,staged=false){
  if(!before?.isFile()||before.size>8n*1024n*1024n||
    (staged&&before.nlink!==1n)||realpathSync.native(file)!==file)unsafe();
  const fd=openSync(file,'r');
  try {
    if(!sameFile(before,fstatSync(fd,{bigint:true})))unsafe();
    // Size is fixed by the already inspected inode, so growth cannot expand the read.
    const bytes=Buffer.alloc(Number(before.size));
    for(let pos=0;pos<bytes.length;){
      const n=readSync(fd,bytes,pos,bytes.length-pos,pos);
      if(!n)unsafe();
      pos+=n;
    }
    if(!sameFile(before,fstatSync(fd,{bigint:true}))||!sameFile(before,lstatSync(file,statOptions)))unsafe();
    verifyReceivedEnvelope(state,frame,JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,'')));
    return bytes;
  } finally {closeSync(fd);}
}

export function inspectHostedRecv(dir,frames,state){
  const current=frames.findLast(f=>f.op==='new'||f.op==='revise');
  const dispatch=frames.findLast(f=>f.op==='dispatch'&&f.payload.part==='builder'||
    f.op==='unknown_resolution'&&f.payload.dispatch?.part==='builder');
  if(!current||!dispatch||dispatch.seq<=current.seq||dispatch.op!=='dispatch'||dispatch.payload.execution_mode!=='manual')return null;
  const mid=dispatch.payload.message_id,id=hostedReceiptId(mid,'builder');
  const rows=frames.filter(f=>f.op==='recv'&&f.payload.parent_id===mid);
  const frame=rows.find(f=>f.payload.message_id===id&&f.payload.from==='builder'&&f.payload.kind==='finding'&&
    f.payload.provenance?.mode==='manual'&&f.op_id==='recv-'+id&&f.seq>dispatch.seq);
  if(!frame)return null;
  const report=code=>({issue:{code,seq:frame.seq,message_id:id}});
  if(rows.length!==1||!(/^[a-f0-9]{64}$/u.test(frame.payload.envelope_sha256??'')))return report('HOSTED_RECEIPT_UNVERIFIED');
  const root=resolve(dir),outDir=join(root,'out'),out=join(outDir,id+'.json'),art=join(root,'artifacts');
  try {
    if(!lstatSync(outDir,statOptions)?.isDirectory()||realpathSync.native(outDir)!==outDir)unsafe();
    const present=lstatSync(out,statOptions);
    if(present){
      receiptBytes(out,present,state,frame);
      return null;
    }
  } catch {return report('HOSTED_RECEIPT_OUTPUT_CONFLICT');}
  try {
    const stage=join(art,id+'.json');
    const bytes=receiptBytes(stage,lstatSync(stage,statOptions),state,frame,true);
    return {...report('HOSTED_RECEIPT_OUTPUT_MISSING'),out,bytes};
  } catch {return report('HOSTED_RECEIPT_STAGING_UNVERIFIED');}
}

export function restoreHostedRecv({out,bytes}){
  const tmp=join(dirname(out),'.restore-'+randomUUID()+'.part'),fd=openSync(tmp,'wx');
  try {
    try {writeFileSync(fd,bytes);fsyncSync(fd);}
    finally {closeSync(fd);}
    // Publish complete bytes without replacing anything that appeared after inspection.
    try {linkSync(tmp,out);}
    catch(e){if(e.code==='EEXIST')return false;throw e;}
    return true;
  } finally {unlinkSync(tmp);}
}
