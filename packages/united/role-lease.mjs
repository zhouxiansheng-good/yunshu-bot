// Original role ticket only. A dead host PID permits retiring the host lease;
// it is never evidence that a native writer stopped or that an operation failed.
import {randomUUID} from 'node:crypto';
import {closeSync,fstatSync,lstatSync,openSync,readSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const pathOf=t=>join(t.dir,'role-owner.json'),guardOf=t=>join(t.dir,'role-owner-recovery.json');
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
function owner(file){
  let st;try{st=lstatSync(file);}catch(e){return {kind:e.code==='ENOENT'?'absent':'unknown'};}
  if(!st.isFile()||st.nlink!==1||st.size<2||st.size>1024)return {kind:'unknown'};
  let fd;
  try{
    fd=openSync(file,'r');const opened=fstatSync(fd);
    if(opened.dev!==st.dev||opened.ino!==st.ino||opened.size!==st.size||opened.nlink!==1)return {kind:'unknown'};
    const buf=Buffer.alloc(st.size+1),n=readSync(fd,buf,0,buf.length,0);
    if(n!==st.size)return {kind:'unknown'};
    const row=JSON.parse(buf.toString('utf8',0,n));
    if(!Number.isSafeInteger(row?.pid)||row.pid<=0||typeof row.token!=='string'||!uuid.test(row.token))return {kind:'unknown'};
    return {kind:'record',pid:row.pid,token:row.token};
  }catch{return {kind:'unknown'};}finally{if(fd!==undefined)closeSync(fd);}
}
function inspect(file){
  const r=owner(file);if(r.kind!=='record')return r;
  if(r.pid===process.pid)return {...r,kind:'live'};
  try{process.kill(r.pid,0);return {...r,kind:'live'};}
  catch(e){return {...r,kind:e.code==='ESRCH'?'dead':'unknown'};}
}
// A lease can change its meaning without a role-flow or ledger event (including PID exit).
export function hasRoleLeaseMarker(t){
  return [pathOf(t),guardOf(t)].some(file=>{
    try{return Boolean(lstatSync(file,{throwIfNoEntry:false}));}
    catch{return true;} // An unreadable marker also requires a fresh role projection.
  });
}
export function roleLeaseState(t){
  // A partially written or abandoned recovery gate is held for reconciliation.
  return owner(guardOf(t)).kind==='absent'?inspect(pathOf(t)).kind:'unknown';
}
function take(file){
  const token=randomUUID();
  try{writeFileSync(file,JSON.stringify({pid:process.pid,token}),{flag:'wx'});}
  catch(e){if(e.code==='EEXIST')return null;throw e;}
  const current=()=>{const r=owner(file);return r.kind==='record'&&r.token===token&&r.pid===process.pid;};
  return {current,release(){if(current())unlinkSync(file);}};
}
export function claimRoleLease(t,retire){
  const file=pathOf(t),guard=guardOf(t);
  if(owner(guard).kind!=='absent')return null;
  const fresh=take(file);if(fresh||!retire)return fresh;
  const first=inspect(file);if(first.kind!=='dead')return null;
  // Serialize explicit reclaims. Never rename a replacement installed after our
  // earlier observation, even if that replacement has since stopped as well.
  const gate=take(guard);if(!gate)return null;
  try{
    const now=inspect(file);
    if(now.kind!=='dead'||now.token!==first.token||now.pid!==first.pid)return null;
    renameSync(file,join(t.dir,'abandoned-'+randomUUID()+'.json'));
    return take(file); // wx, never overwrite a concurrently acquired owner
  }finally{gate.release();}
}
