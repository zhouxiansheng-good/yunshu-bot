// M2/M3 maintenance executor.
// It never interprets model prose as a patch. A host-owned repairer must be
// registered in code, and an approved proposal must still match its base hashes.
import { existsSync, mkdirSync, openSync, closeSync, unlinkSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const copy=value=>structuredClone(value);
const plain=value=>value&&typeof value==='object'&&!Array.isArray(value);
const sha=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/u.test(value);
const id=(value,prefix)=>typeof value==='string'&&new RegExp('^'+prefix+'-[a-f0-9]{64}$','u').test(value);
const now=()=>Date.now();
const empty=()=>({schema:1,revision:0,runs:[]});
const need=(ok,message,code='MAINTENANCE_EXECUTION_FAILED')=>{if(!ok)throw Object.assign(new Error(message),{code});};

function atomic(file,value){
  mkdirSync(dirname(file),{recursive:true});
  const tmp=file+'.'+randomUUID()+'.tmp';
  writeFileSync(tmp,JSON.stringify(value,null,2)+'\n',{flag:'wx'});renameSync(tmp,file);
}
function validate(state){
  need(plain(state)&&state.schema===1&&Number.isSafeInteger(state.revision)&&Array.isArray(state.runs),
    '维护执行记录损坏。','MAINTENANCE_EXECUTION_CORRUPT');
  for(const run of state.runs){
    need(plain(run)&&id(run.id,'execution')&&id(run.proposalId,'proposal')&&hex(run.proposalDigest)&&
      ['running','succeeded','failed','rolled_back'].includes(run.status)&&Number.isSafeInteger(run.startedAt)&&
      (run.finishedAt===null||Number.isSafeInteger(run.finishedAt))&&Array.isArray(run.changedPaths)&&
      (run.error===null||typeof run.error==='string'), '维护执行条目损坏。','MAINTENANCE_EXECUTION_CORRUPT');
  }
  return state;
}

export function createMaintenanceExecutor({store,inventory,file,clock=now,repairers=[]}={}){
  need(store&&typeof store.manage==='function'&&typeof inventory==='function'&&typeof file==='string','维护执行器依赖不完整。','INVALID_CONFIG');
  const registry=new Map(), pending=new Set();
  for(const repairer of repairers)register(repairer);
  function register(repairer){
    need(plain(repairer)&&typeof repairer.id==='string'&&/^[a-z][a-z0-9._-]{1,80}$/u.test(repairer.id)&&
      typeof repairer.match==='function'&&typeof repairer.apply==='function'&&typeof repairer.rollback==='function',
      '维护修复器必须提供 id、match、apply 和 rollback。','INVALID_REPAIRER');
    need(!registry.has(repairer.id),'重复的维护修复器。','INVALID_REPAIRER');registry.set(repairer.id,repairer);return ()=>registry.delete(repairer.id);
  }
  function read(){
    if(!existsSync(file))return empty();
    let state;try{state=JSON.parse(readFileSync(file,'utf8'));}catch(error){throw Object.assign(new Error('维护执行记录无法解析。'),{code:'MAINTENANCE_EXECUTION_CORRUPT',cause:error});}
    return validate(state);
  }
  function write(state){validate(state);state.revision++;atomic(file,state);return copy(state);}
  function edit(fn){
    const lock=file+'.lock';let fd;try{fd=openSync(lock,'wx');}catch(error){if(error.code==='EEXIST')throw Object.assign(new Error('维护执行器正在工作，请稍后重试。'),{code:'MAINTENANCE_EXECUTION_BUSY'});throw error;}
    try{const state=read(),value=fn(state);write(state);return value;}finally{closeSync(fd);try{unlinkSync(lock);}catch{}}
  }
  async function tracked(work){const task=Promise.resolve().then(work);pending.add(task);try{return await task;}finally{pending.delete(task);}}
  async function current(proposalId,proposalDigest,signal){
    signal?.throwIfAborted();
    const checked=await store.manage({action:'check',proposalId},{signal});
    const proposal=checked.proposal;
    need(proposal?.proposalDigest===proposalDigest,'提案摘要已变化，请重新检查。','BASE_CHANGED');
    need(checked.approvalValid===true,'提案尚未获得当前有效批准。','NOT_APPROVED');
    const diagnosis=(await store.manage({action:'inspect',diagnosisId:proposal.diagnosisId},{signal})).diagnosis;
    return {checked,proposal,diagnosis};
  }
  function choose(diagnosis,proposal){
    return [...registry.values()].find(repairer=>repairer.match(diagnosis,proposal)===true)||null;
  }
  async function execute({proposalId,proposalDigest,signal}={}){
    return tracked(async()=>{
      const {proposal,diagnosis}=await current(proposalId,proposalDigest,signal),repairer=choose(diagnosis,proposal);
      need(repairer,'当前诊断没有已登记的宿主修复器。','NO_REPAIR_ADAPTER');
      const baseline=await inventory(signal);signal?.throwIfAborted();
      const expected=new Map(proposal.baseHashes.map(row=>[row.path,row.sha256]));
      need(proposal.scopePaths.every(path=>baseline.some(row=>row.path===path&&expected.get(path)===row.sha256)),
        '维护文件基线已变化，请重新诊断并审批。','BASE_CHANGED');
      const run={id:'execution-'+sha([proposal.id,proposal.proposalDigest,randomUUID()]),proposalId:proposal.id,proposalDigest:proposal.proposalDigest,
        repairerId:repairer.id,status:'running',startedAt:clock(),finishedAt:null,changedPaths:[],rollbackToken:null,error:null};
      // Claim inside the journal transaction, before invoking any repairer.
      // Panel confirmations, chat receipts and executor instances share this invariant.
      edit(state=>{
        need(!state.runs.some(row=>row.proposalId===proposal.id && ['running','succeeded'].includes(row.status)),
          '此提案正在执行或已经执行，请查看原执行记录。','MAINTENANCE_ALREADY_EXECUTED');
        state.runs.push(run);
      });
      try{
        const result=await repairer.apply({diagnosis:copy(diagnosis),proposal:copy(proposal),baseline:copy(baseline),signal});signal?.throwIfAborted();
        need(plain(result)&&Array.isArray(result.changedPaths)&&result.changedPaths.every(path=>proposal.scopePaths.includes(path)),
          '修复器返回了超出提案范围的文件。','SCOPE_DENIED');
        need(result.rollbackToken!==undefined&&result.rollbackToken!==null,'修复器没有返回可回退凭据。','ROLLBACK_UNAVAILABLE');
        const after=await inventory(signal);
        const validation=typeof repairer.validate==='function'?await repairer.validate({diagnosis:copy(diagnosis),proposal:copy(proposal),before:baseline,after:copy(after),result:copy(result),signal}):true;
        need(validation===true||validation?.ok===true,'修复后验证未通过。','VALIDATION_FAILED');
        const saved=edit(state=>{const row=state.runs.find(item=>item.id===run.id);row.status='succeeded';row.finishedAt=clock();row.changedPaths=[...result.changedPaths];row.rollbackToken=result.rollbackToken;return copy(row);});
        return {execution:saved,validation:true,repairer:repairer.id};
      }catch(error){
        edit(state=>{const row=state.runs.find(item=>item.id===run.id);row.status='failed';row.finishedAt=clock();row.error=String(error?.message??error).slice(0,600);return copy(row);});
        throw error;
      }
    });
  }
  async function rollback({executionId,signal}={}){
    return tracked(async()=>{
      const state=read(),run=state.runs.find(row=>row.id===executionId);need(run,'未找到维护执行记录。','NOT_FOUND');need(run.status==='succeeded','只有成功执行可以回退。','ROLLBACK_UNAVAILABLE');
      const repairer=registry.get(run.repairerId);need(repairer,'原修复器未加载，不能安全回退。','ROLLBACK_UNAVAILABLE');
      signal?.throwIfAborted();
      // Keep the claim if the process dies or the adapter fails after an unknown effect.
      // Automatic replay on an ambiguous rollback could overwrite newer user work.
      edit(state=>{
        const row=state.runs.find(item=>item.id===executionId);
        need(row?.status==='succeeded','此执行已回退或不支持回退。','ROLLBACK_UNAVAILABLE');
        need(!row.rollbackPending,'回退执行中或结果待核对，请勿重复回退。','MAINTENANCE_EXECUTION_BUSY');
        row.rollbackPending=true;
      });
      const result=await repairer.rollback({execution:copy(run),signal});signal?.throwIfAborted();need(result===true||result?.ok===true,'回退器未确认成功。','ROLLBACK_FAILED');
      const saved=edit(next=>{const row=next.runs.find(item=>item.id===run.id);delete row.rollbackPending;row.status='rolled_back';row.finishedAt=clock();return copy(row);});
      return {execution:saved,rolledBack:true};
    });
  }
  function list(limit=20){return read().runs.slice(-limit).reverse().map(copy);}
  function inspect(executionId){return copy(read().runs.find(row=>row.id===executionId)||null);}
  async function close(){await Promise.allSettled([...pending]);}
  return {register,execute,rollback,list,inspect,close,enabled:registry.size>0};
}
