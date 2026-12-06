import {createHash, randomUUID} from 'node:crypto';
import {mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

export const PROXY_KEYS = Object.freeze(['HTTPS_PROXY','https_proxy','HTTP_PROXY','http_proxy','ALL_PROXY','all_proxy']);
export const hash = s => createHash('sha256').update(s).digest('hex');
export const plain = x => x !== null && typeof x === 'object' && !Array.isArray(x);

export function atomicWrite(path, bytes, mode=0o600) {
  mkdirSync(dirname(path),{recursive:true});
  const tmp=path+'.'+randomUUID()+'.tmp';
  try {
    writeFileSync(tmp,bytes,{flag:'wx',mode});
    renameSync(tmp,path);
  } finally { try {unlinkSync(tmp);} catch(e) {if(e.code!=='ENOENT')throw e;} }
}

export function snapshot(source) {
  let bytes, value, container;
  if (source.file) {
    bytes=readFileSync(source.file);
    value=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u,''));
    if (!plain(value)) throw Error('INVALID_CONFIG');
    container=source.section ? value[source.section] : value;
    if (source.section && container===undefined) container={};
    if (!plain(container)) throw Error('INVALID_SECTION');
  } else container=source.env;
  const proxies=Object.fromEntries(PROXY_KEYS.filter(k=>typeof container[k]==='string'&&container[k].trim()).map(k=>[k,container[k]]));
  return {value,bytes,container,proxies,stamp:hash(bytes??JSON.stringify(proxies))};
}

// Keep only the lock inode; SQLite's OS advisory lock is released by the
// kernel on process exit (an exclusive-create sentinel can strand repairs).
function acquire(source){
  if(!source.file)return null;
  const guard=new DatabaseSync(source.file+'.yunshu-guard.sqlite');
  try{guard.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');return guard;}
  catch(e){guard.close();throw e;}
}

// The short file lock coordinates cooperating hosts. Re-read after all async probes;
// if an editor changed anything, leave the newer configuration alone.
export function commit(source, before, keys, nextValue, check) {
  const guard=acquire(source);
  try {
    const current=snapshot(source);
    if(current.stamp!==before.stamp || !check(current)) return null;
    const target=source.file ? current.container : source.env;
    const previous=keys.map(key=>[key,target[key]]);
    for(const key of keys) {
      if(nextValue===null) delete target[key];
      else target[key]=nextValue;
    }
    let backupPath=null, afterStamp;
    if(source.file){
      backupPath=source.file+'.yunshu-proxy-'+randomUUID()+'.bak';
      writeFileSync(backupPath,before.bytes,{flag:'wx',mode:0o600});
      const bytes=Buffer.from(JSON.stringify(current.value,null,2)+'\n');
      atomicWrite(source.file,bytes,statSync(source.file).mode&0o777);
      afterStamp=hash(bytes);
    }else afterStamp=snapshot(source).stamp;
    return {backupPath,afterStamp,beforeHash:before.stamp,previous};
  } finally {guard?.close();}
}

// Reverse a failed post-switch verification only if no one edited the result.
export function undo(source,before,change) {
  const guard=acquire(source);
  try {
    if(snapshot(source).stamp!==change.afterStamp)return false;
    if(source.file)atomicWrite(source.file,before.bytes,statSync(source.file).mode&0o777);
    else for(const [key,raw] of change.previous)source.env[key]=raw;
    return true;
  } finally {guard?.close();}
}
