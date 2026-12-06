import {createHash} from 'node:crypto';
import {writerHold} from './writer-authority.mjs';
import {plannedCheckResults} from './command-evidence.mjs';

// Bound metadata is a reason to offer a readback, never proof that another dispatch is allowed.
const hash=o=>createHash('sha256').update(JSON.stringify(o)).digest('hex');
export function nativeWriterReadback(coordinator,id,cwd,plan,goal,acceptance,verify=false){
 try{
  if(!/^r-ui-[0-9a-f-]{36}$/u.test(id)||!Array.isArray(plan?.files)||!plan.files.length||
    ['channels','removeFiles','removeEmptyDirs','directoryCreates','directoryRenames'].some(k=>plan[k]?.length))return null;
  const key='role-'+id,r=coordinator.readTicket(key),c=r?.contractSnapshot,a=r?.writerAuthority,last=r?.runs?.at(-1);
  if(!c||r.writerPolicy!==1||r.ticketId!==key||r.cwd!==cwd||c.cwd!==cwd||c.workspaceMode!=='direct'||r.workspaceMode!=='direct'||
    c.goal!==goal||c.acceptance!==acceptance||hash(c)!==r.contractHash||JSON.stringify(c.files)!==JSON.stringify(plan.files)||
    JSON.stringify(r.files)!==JSON.stringify(c.files)||writerHold(r)||r.scopeAudit!=='passed'||r.reconciliation?.required||
    !/^[a-f0-9]{64}$/.test(a.terminal?.sha256)||a.attemptId!==last?.attemptId||!last?.runId||!last.nativeSessionId||
    !['completed','timeout'].includes(last.status)||last.runnerStatus!==last.status||last.outcomeKnown!==true||
    last.cancellationRequested||!last.after||c.directoryRenames?.length||c.directoryCreates?.length||
    last.status==='timeout'&&(r.status!=='timeout'||r.provider!=='codex'))return null;
  if(verify){const before=hash(r);if(coordinator.reconciliationHold(key)!==null||hash(coordinator.readTicket(key))!==before)return null;}
  return {recordDigest:hash(r)};
 }catch{return null;}
}

// Read-time compatibility for writers settled before partial receipts were saved.
// These are historical observations; only the role workflow can accept a delivery.
export function interruptedObservations(coordinator,id,cwd,plan,goal,acceptance){
  if(!/^r-ui-[0-9a-f-]{36}$/u.test(id)||!plan)return null;
  const record=coordinator.readTicket('role-'+id), run=record?.runs?.at(-1);
  if(!run?.after || !run.before || !run.runId || record.ticketId!=='role-'+id ||
    record.provider!=='codex' || record.workspaceMode!=='direct' || record.cwd!==cwd ||
    record.contractSnapshot?.goal!==goal || record.contractSnapshot.acceptance!==acceptance ||
    record.scopeAudit!=='passed' || record.writerAuthority?.status!=='stopped' || run.status!=='timeout')return null;
  const planned=plan.files??[],removals=plan.removeFiles??[];
  if(JSON.stringify(record.files)!==JSON.stringify([...planned,...removals]))return null;
  const files=planned.filter(p=>run.after[p]).map(path=>({path,sha256:run.after[path]}));
  const removed=removals.filter(p=>run.after[p]===null && run.before[p]).map(path=>({path,beforeSha256:run.before[path]}));
  const commands=run.commands??[];
  return {runId:run.runId,sessionId:run.nativeSessionId,text:run.answer??'',interrupted:'timeout',
    files,removed,missing:planned.filter(p=>!run.after[p]),remaining:removals.filter(p=>run.after[p]),
    commands:commands.map(({command,exitCode})=>({command,exitCode})),checks:plannedCheckResults(plan.checks,commands,cwd)};
}
