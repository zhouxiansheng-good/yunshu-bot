import { readFileSync,readdirSync,lstatSync,realpathSync } from 'node:fs';
import { basename,isAbsolute,join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { commandReceipts,fingerprint,observedCommandKey } from './command-evidence.mjs';
import { codexHomeDir } from './vendor/dsh-codex-peer/lib/locate.js';

// Only surface output for the last observed invocation of each agreed check.
// Codex exposes a combined stream, so never label it as separate stdout/stderr.
export function attachCheckOutput({eventsPath,threadId,commands,checks,cwd}){
  if(!checks?.length || !commands?.length || !threadId)return;
  try{
    const rows=readRows(eventsPath);
    const threads=rows.filter(row=>row.type==='thread.started');
    const items=rows.filter(row=>row.type==='item.completed'&&row.item?.type==='command_execution').map(row=>row.item);
    if(threads.length!==1 || threads[0].thread_id!==threadId || items.length!==commands.length)return;
    for(const check of checks){
      const key=fingerprint(check.argv,resolve(cwd,check.cwd??'.'));
      const i=commands.findLastIndex(row=>row.key===key);
      const item=items[i];
      if(!item || typeof item.aggregated_output!=='string' || item.exit_code!==commands[i].exitCode ||
        item.status!==commands[i].status)continue;
      const prefix=String(item.command??'').split('\n').find(line=>line.trim())?.trim()??'';
      if((prefix.length>120?prefix.slice(0,119)+'…':prefix)!==commands[i].command)continue;
      const text=item.aggregated_output;
      commands[i].output={stream:'combined',text:text.slice(0,2048),truncated:text.length>2048};
    }
  }catch{/* Missing optional log output leaves the observed exit code intact. */}
}

const digest = value=>createHash('sha256').update(value).digest('hex');
function readRows(path) {
  const stat=lstatSync(path);
  if(!stat.isFile()||stat.size>64*1024*1024)throw Error('Unavailable event log');
  return readFileSync(path,'utf8').split('\n').filter(s=>s.trim()).map(s=>JSON.parse(s));
}
function sessionLog(home,id,started) {
  // UUIDv7 encodes the creation day, including for a resumed thread.
  const date=id[14]==='7'?parseInt(id.replaceAll('-','').slice(0,12),16):started;
  const files=[];
  const sessions=realpathSync(join(home,'sessions'));
  for(const offset of [-1,0,1]){
    const day=new Date(date+offset*86400000).toISOString().slice(0,10).split('-');
    const dir=join(sessions,...day);
    let names;
    try{names=readdirSync(dir);}catch(error){if(error.code==='ENOENT')continue;throw error;}
    for(const name of names)if(name.startsWith('rollout-')&&name.endsWith('-'+id+'.jsonl')){
      const path=join(dir,name);
      if(realpathSync(path)!==path)throw Error('Unexpected rollout link');
      files.push(path);
    }
  }
  if(files.length!==1)throw Error('No unique rollout');
  return files[0];
}
function add(map,id,value){
  if(id)map.set(id,map.has(id)?null:value);
}
function localPath(value){
  if(typeof value!=='string')return '';
  const path=value.startsWith('file:')?fileURLToPath(value):value;
  return isAbsolute(path)?resolve(path):'';
}
function shellArgv(command){
  if(!Array.isArray(command)||command.length!==3||
    !/^(pwsh|powershell)(\.exe)?$/iu.test(basename(command[0]))||!/^-(?:c|command)$/iu.test(command[1]))return null;
  return {exe:resolve(command[0]).toLowerCase(),body:command[2]};
}
function printedShell(command){
  // Recent Windows CLI displays each quoted argument as a JSON string. Decode
  // only its exact, reversible representation before comparing the two logs.
  const encoded=typeof command==='string' && command.match(/^("(?:[^"\\]|\\.)*") (-c|-command) ("(?:[^"\\]|\\.)*")$/iu);
  if(encoded) {
    try {
      const exe=JSON.parse(encoded[1]),body=JSON.parse(encoded[3]);
      if(JSON.stringify(exe)===encoded[1] && JSON.stringify(body)===encoded[3] && isAbsolute(exe))
        return shellArgv([exe,encoded[2],body]);
    } catch { /* Older CLI versions display unescaped Windows paths. */ }
  }
  const match=typeof command==='string'&&command.match(/^(?:"([^"]+)"|([^\s]+))\s+-(?:c|command)\s+(['"])(.*)\3$/iu);
  if(!match)return null;
  const exe=(match[1]??match[2]).replace(/\\\\/gu,'\\');
  if(!isAbsolute(exe)||!/^(pwsh|powershell)(\.exe)?$/iu.test(basename(exe)))return null;
  return {exe:resolve(exe).toLowerCase(),body:match[4]};
}
function signature(shell,code,output,status,scope){
  if(!shell||typeof output!=='string'||!Number.isSafeInteger(code)||!['completed','failed'].includes(status))return null;
  // Use an arbitrary common base solely for comparing the shell syntax on the
  // two streams. The actual check key below uses the host-reported cwd.
  const body=observedCommandKey(shell.body,scope);
  return body?digest(JSON.stringify([shell.exe,body,code,status,digest(output)])):null;
}

/** Supplement a CLI result with cwd observed by Codex itself. Do not infer cwd
 * from the task or model arguments. A missing/ambiguous journal leaves no key. */
export function recoverCommandCwds({home,eventsPath,threadId,cwd,startedAt,endedAt,commands}){
  if(!Array.isArray(commands)||!commands.length||commands.every(row=>row.key)||
    !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(threadId??''))return commands;
  try{
    const start=Date.parse(startedAt),end=Date.parse(endedAt);
    if(!Number.isFinite(start)||!Number.isFinite(end)||end<start)return commands;
    const events=readRows(eventsPath);
    const threads=events.filter(e=>e.type==='thread.started');
    const finished=events.filter(e=>e.type==='item.completed'&&e.item?.type==='command_execution').map(e=>e.item);
    if(threads.length!==1||threads[0].thread_id!==threadId||finished.length!==commands.length)return commands;
    const rows=readRows(sessionLog(home,threadId,start));
    const meta=rows.filter(e=>e.type==='session_meta');
    if(meta.length!==1||meta[0].payload.id!==threadId)return commands;
    const window=rows.filter(e=>Date.parse(e.timestamp)>=start&&Date.parse(e.timestamp)<=end);
    const contexts=window.filter(e=>e.type==='turn_context');
    if(contexts.length!==1||localPath(contexts[0].payload.cwd)!==resolve(cwd))return commands;
    const turnId=contexts[0].payload.turn_id;
    if(!turnId)return commands;
    const seen=new Map(),native=new Map(),nativeIds=new Set();
    for(let i=0;i<finished.length;i++){
      const e=finished[i],row=commands[i];
      const line=String(e.command??'').split('\n').find(part=>part.trim())?.trim()??'';
      const saved=line.length>120?line.slice(0,119)+'…':line;
      if(saved!==row.command||(e.exit_code??null)!==(row.exitCode??null)||(e.status??null)!==(row.status??null))return commands;
      add(seen,signature(printedShell(e.command),e.exit_code,e.aggregated_output,e.status,cwd),i);
    }
    for(const e of window){
      const p=e.payload,item=p?.item;
      if(e.type!=='event_msg'||p.type!=='item_completed'||p.thread_id!==threadId||p.turn_id!==turnId||
        item?.type!=='CommandExecution')continue;
      if(!item.id||nativeIds.has(item.id))return commands;
      nativeIds.add(item.id);
      const shell=shellArgv(item.command),dir=localPath(item.cwd);
      const sig=signature(shell,item.exit_code,item.aggregated_output,item.status,cwd);
      add(native,sig,dir&&shell?observedCommandKey(shell.body,dir):null);
    }
    const result=commands.map(row=>({...row}));
    for(const [sig,index] of seen)if(index!==null&&native.get(sig)&&!result[index].key)result[index].key=native.get(sig);
    return result;
  }catch{return commands;}
}

// The caller has already verified the writer's signed input, terminal receipt
// and captured outcome. Replay only the matching local logs; never run a check.
export function recoverWriterCheckReceipts({input,outcome,attempt,checks,acceptance,cwd}) {
  if(!checks?.length || outcome?.status!=='completed' || !Array.isArray(outcome.commands) ||
      !outcome.commands.length || outcome.cwd!==cwd || input?.request?.cwd!==cwd ||
      !attempt?.nativeSessionId || outcome.threadId!==attempt.nativeSessionId || outcome.runId!==attempt.runId ||
      !/^codex-[0-9]{8}-[0-9]{6}-[a-z0-9]+$/u.test(outcome.runId) ||
      !isAbsolute(input.config?.stateDir??'') ||
      outcome.eventsPath!==join(input.config.stateDir,'runs',outcome.runId,'events.jsonl')) return [];
  const replay={home:codexHomeDir(input.config),eventsPath:outcome.eventsPath,
    threadId:outcome.threadId,startedAt:outcome.startedAt,endedAt:outcome.endedAt,cwd};
  // Historical snapshots can contain provisional keys and output. Reconstruct
  // both from the two journals. A contradictory old key makes the row unusable.
  const rows=outcome.commands.map(({command,exitCode,status})=>({command,exitCode,status}));
  const commands=recoverCommandCwds({...replay,commands:rows});
  commands.forEach((row,i)=>{
    if(outcome.commands[i].key && outcome.commands[i].key!==row.key)delete row.key;
  });
  attachCheckOutput({...replay,commands,checks});
  return commandReceipts(commands,acceptance,checks,cwd);
}
