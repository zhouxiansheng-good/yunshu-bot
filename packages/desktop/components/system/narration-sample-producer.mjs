// Checkout-only producer. This is a restricted local effect, not a model
// tool, preview renderer, hearing verdict, or authorization to make a film.
import {createHash,randomUUID} from 'node:crypto';
import {closeSync,fstatSync,fsyncSync,linkSync,lstatSync,mkdirSync,openSync,readSync,realpathSync,unlinkSync,writeFileSync} from 'node:fs';
import {isAbsolute,join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {cleanMediaPath} from './local-media-mux.mjs';
import {inspectShortWave,renderLocalNarration,requireNarrationVoice} from './local-narration.mjs';
import {selectNarrationSample} from './narration-sample-text.mjs';

const keys=['projectRoot','ticketId','revision','generation','script','scriptSHA256','decisionVersion'];
const maxWaveBytes=2*1024*1024;
const hash=b=>createHash('sha256').update(b).digest('hex');
const hex=s=>typeof s==='string' && /^[0-9a-f]{64}$/u.test(s);
const ticket=s=>typeof s==='string' && /^r-ui-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(s);
const need=(ok,code)=>{if(!ok)throw Object.assign(Error(code),{code});};
const probe=p=>lstatSync(p,{bigint:true,throwIfNoEntry:false});
const exact=(o)=>o && typeof o==='object' && !Array.isArray(o) && Reflect.ownKeys(o).length===keys.length &&
 keys.every(k=>Object.hasOwn(o,k));
const same=(a,b)=>exact(a) && keys.every(k=>a[k]===b[k]);
const basis=o=>Object.freeze(Object.fromEntries(keys.map(k=>[k,o[k]])));

function dirID(path){
 const st=probe(path);
 need(st?.isDirectory()&&!st.isSymbolicLink()&&st.ino!==0n&&realpathSync.native(path)===path,'SAMPLE_SCOPE_REDIRECTED');
 return [path,st.dev,st.ino];
}
function unchanged(dirs){
 for(const [p,d,i] of dirs){const [,dev,ino]=dirID(p);need(dev===d&&ino===i,'SAMPLE_DIRECTORY_CHANGED');}
}
function mkdir(p){
 try{mkdirSync(p,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}
 return dirID(p);
}
function readFile(p,max){
 const good=s=>s?.isFile()&&!s.isSymbolicLink()&&s.ino!==0n&&s.nlink===1n&&0n<s.size&&s.size<=BigInt(max);
 const equal=(a,b)=>good(a)&&good(b)&&['dev','ino','size','mtimeNs','ctimeNs'].every(k=>a[k]===b[k]);
 const st=probe(p);need(good(st)&&realpathSync.native(p)===p,'SAMPLE_INVALID_FILE');
 const fd=openSync(p,'r');
 try{
  need(equal(st,fstatSync(fd,{bigint:true})),'SAMPLE_FILE_CHANGED');
  const b=Buffer.alloc(Number(st.size));
  for(let n=0;n<b.length;){const k=readSync(fd,b,n,b.length-n,n);need(k>0,'SAMPLE_READ_INTERRUPTED');n+=k;}
  need(equal(st,fstatSync(fd,{bigint:true}))&&equal(st,probe(p))&&realpathSync.native(p)===p,'SAMPLE_FILE_CHANGED');
  return b;
 } finally{closeSync(fd);}
}
function readCanonical(path,max){
 const b=readFile(path,max);
 const o=JSON.parse(b.toString('utf8'));
 need(Buffer.from(JSON.stringify(o)).equals(b),'SAMPLE_INVALID_RECEIPT');
 return o;
}
function putExclusive(name,value){
 const fd=openSync(name,'wx',0o600);
 try{writeFileSync(fd,value);fsyncSync(fd);}finally{closeSync(fd);}
}
function publish(path,bytes,dirs){
 // The host must hold exclusive project ownership (no concurrent path replacement).
 // Non-replacing link covers an ordinary concurrent request, not a hostile parent rename.
 unchanged(dirs);
 const temp=path+'.'+randomUUID()+'.tmp';
 putExclusive(temp,bytes);
 const owner=probe(temp);
 try{unchanged(dirs);linkSync(temp,path);}
 finally{
  unchanged(dirs);
  const now=probe(temp);
  if(now&&owner?.dev===now.dev&&owner?.ino===now.ino)unlinkSync(temp);
 }
}

export function createNarrationSampleProducer({readCurrent,readDecision,render=renderLocalNarration}){
 need(typeof readCurrent==='function'&&typeof readDecision==='function'&&typeof render==='function','SAMPLE_HOST_UNAVAILABLE');
 return async function produce(expected,signal=new AbortController().signal){
  need(exact(expected)&&typeof expected.projectRoot==='string'&&isAbsolute(expected.projectRoot)&&ticket(expected.ticketId)&&
    hex(expected.revision)&&hex(expected.scriptSHA256)&&hex(expected.decisionVersion)&&
    Number.isSafeInteger(expected.generation)&&expected.generation>0,'SAMPLE_INVALID_BINDING');
  const b=basis(expected);
  const relative=cleanMediaPath(b.script,['.txt']);
  need(!/^auditions(?:\/|$)/iu.test(relative),'SAMPLE_SOURCE_IS_OUTPUT');
  const root=dirID(b.projectRoot),sourceParts=relative.split('/');
  const filename=sourceParts.pop(),srcDirs=[root];
  for(const part of sourceParts)srcDirs.push(dirID(join(srcDirs.at(-1)[0],part)));
  const source=join(srcDirs.at(-1)[0],filename);
  const current=()=>{
   signal.throwIfAborted();
   need(same(readCurrent(b.ticketId),b),'SAMPLE_STALE_BINDING');
   requireNarrationVoice(readDecision(b.projectRoot),b.decisionVersion);
   unchanged(srcDirs);
   const input=readFile(source,4096);
   need(hash(input)===b.scriptSHA256,'SAMPLE_STALE_MANUSCRIPT');
   return input;
  };
  const excerpt=Buffer.from(selectNarrationSample(current()),'utf8');
  const expectedHash=hash(JSON.stringify(b)),excerptSHA256=hash(excerpt);
  const sampleRelative=['auditions',b.ticketId,'g-'+b.generation+'-'+b.revision,'sample.wav'].join('/');
  const dirs=[root];
  for(const part of sampleRelative.split('/').slice(0,-1)){unchanged(dirs);dirs.push(mkdir(join(dirs.at(-1)[0],part)));}
  const target=dirs.at(-1)[0],intentPath=join(target,'intent.json'),preparedPath=join(target,'prepared.json'),
    sample=join(target,'sample.wav'),receiptPath=join(target,'receipt.json');
  const validIntent=o=>o?.schema==='narration-sample-intent/v1'&&o.bindingSHA256===expectedHash&&
   o.excerptSHA256===excerptSHA256&&o.relative===sampleRelative&&typeof o.id==='string'&&/^[0-9a-f-]{36}$/u.test(o.id)&&Object.keys(o).length===5;
  const receipt=(intent,bytes)=>({schema:'narration-sample-render/v1',status:'awaiting_independent_listening',
    intentId:intent.id,ticketId:b.ticketId,revision:b.revision,generation:b.generation,scriptSHA256:b.scriptSHA256,
    decisionVersion:b.decisionVersion,excerptSHA256,relative:sampleRelative,assetSHA256:hash(bytes),bytes:bytes.length,
    ...inspectShortWave(bytes)});
  const seal=(intent,record)=>({schema:'narration-sample-prepared/v1',intentId:intent.id,recordSHA256:hash(JSON.stringify(record))});
  function finish(r){
   current();unchanged(dirs);
   try{publish(receiptPath,JSON.stringify(r),dirs);}catch(e){if(e.code!=='EEXIST')throw e;}
   need(isDeepStrictEqual(readCanonical(receiptPath,2048),r),'SAMPLE_RECEIPT_MISMATCH');
  }
  if(probe(intentPath)){
   const intent=readCanonical(intentPath,2048);need(validIntent(intent),'SAMPLE_INTENT_MISMATCH');
   // Existing partial writes without a matching preparation and finalized file are quarantined.
   need(probe(preparedPath)&&probe(sample),'SAMPLE_OUTCOME_UNKNOWN');
   const bytes=readFile(sample,maxWaveBytes),r=receipt(intent,bytes);
   need(isDeepStrictEqual(readCanonical(preparedPath,2048),seal(intent,r)),'SAMPLE_PREPARATION_MISMATCH');
   if(probe(receiptPath)){
    need(isDeepStrictEqual(readCanonical(receiptPath,2048),r),'SAMPLE_RECEIPT_MISMATCH');
    current();unchanged(dirs);return {...r,replayed:true,recoveredReceipt:false};
   }
   finish(r);return {...r,replayed:true,recoveredReceipt:true};
  }
  need(![preparedPath,sample,receiptPath].some(probe),'SAMPLE_UNOWNED_OUTPUT');
  current();unchanged(dirs);
  const intent={schema:'narration-sample-intent/v1',id:randomUUID(),bindingSHA256:expectedHash,excerptSHA256,relative:sampleRelative};
  putExclusive(intentPath,JSON.stringify(intent)); // Write before invoking the local renderer.
  const sound=await render(Buffer.from(excerpt),signal);
  need(sound instanceof Uint8Array&&sound.byteLength<=maxWaveBytes,'SAMPLE_SIZE_INVALID');
  const audio=Buffer.from(sound),record=receipt(intent,audio);
  current();unchanged(dirs);
  need(isDeepStrictEqual(readCanonical(intentPath,2048),intent),'SAMPLE_INTENT_MISMATCH');
  publish(preparedPath,JSON.stringify(seal(intent,record)),dirs);
  publish(sample,audio,dirs);
  const saved=readFile(sample,maxWaveBytes);
  need(saved.equals(audio),'SAMPLE_OUTPUT_CHANGED');
  finish(record);
  return {...record,replayed:false,recoveredReceipt:false};
 };
}
