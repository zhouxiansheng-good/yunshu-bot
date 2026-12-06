import {action, need, sha} from './bot-authority.mjs';

const proposalPayload=p=>({proposalId:p.id,proposalDigest:p.proposalDigest,expectedRevision:p.revision});
const proposalBinding=p=>sha([p.id,p.proposalDigest,p.revision,p.status,p.presentation]);
const executionBinding=e=>sha([e.id,e.proposalId,e.proposalDigest,e.status,e.finishedAt,e.changedPaths]);
function executionView(e){return {id:e.id,kind:'execution',title:'维护执行 '+e.id.slice(-8),status:e.status,proposalId:e.proposalId,changedPaths:e.changedPaths??[],startedAt:e.startedAt,finishedAt:e.finishedAt};}
async function maintenanceDetail(authority,service,p,signal){
  if(p.operation==='inspect_diagnosis'){
    const {diagnosis:d}=await service.manage({action:'inspect',diagnosisId:p.diagnosisId},{signal});
    const {proposals}=await service.manage({action:'list',limit:100},{signal}),related=proposals.filter(v=>v.diagnosisId===d.id);
    return {id:d.id,kind:'diagnosis',title:d.component+' · '+d.code,status:'diagnosed',lines:['阶段：'+d.phase,'出现 '+d.count+' 次'],scope:d.baseHashes.map(v=>v.path),
      actions:related.map(v=>action('inspect_proposal',v.changeSummary,{proposalId:v.id})),note:related.length?'已有相关提案，请查看具体变更、验收与回退方案。':'尚无修复提案。需要先形成具体变更、验收与回退方案；故障记录不等于已修复。'};
  }
  if(p.operation==='inspect_execution'){
    const e=await service.executionInspect?.(p.executionId);need(e,'未找到维护执行记录。');
    const {proposal:v}=await service.manage({action:'inspect',proposalId:e.proposalId},{signal});
    const result={...executionView(e),scope:v.scopePaths,changeSummary:v.changeSummary,validation:v.validation,rollback:v.rollback,deployIncluded:v.deployIncluded,actions:[]};
    if(e.rollbackPending)result.note='回退正在进行或结果尚未确认；核对原执行记录后再处理。';
    if(e.status==='succeeded'&&!e.rollbackPending&&typeof service.rollbackApproved==='function')result.actions.push(authority.confirm('rollback_execution','回退此次修复',{executionId:e.id},executionBinding(e)));
    return result;
  }
  const checked=await service.manage({action:'check',proposalId:p.proposalId},{signal}),v=checked.proposal;
  need(v,'未找到维护提案。');
  const result={id:v.id,kind:'proposal',title:v.changeSummary,status:v.status,scope:v.scopePaths,changeSummary:v.changeSummary,validation:v.validation,rollback:v.rollback,deployIncluded:v.deployIncluded,presentation:v.presentation,
    revision:v.revision,proposalDigest:v.proposalDigest,baseMatches:checked.baseMatches===true,approvalValid:checked.approvalValid===true,executionEnabled:checked.executionEnabled===true,actions:[]};
  if(['proposed','revoked'].includes(v.status)){
    if(checked.baseMatches)result.actions.push(authority.confirm('approve_proposal','批准此提案',proposalPayload(v),proposalBinding(v)));
    result.actions.push(authority.confirm('reject_proposal','拒绝此提案',proposalPayload(v),proposalBinding(v)));
  }else if(v.status==='approved'){
    const runs=await service.executionList?.(100)??[],performed=runs.some(e=>e.proposalId===v.id&&['running','succeeded'].includes(e.status));
    if(checked.approvalValid&&checked.executionEnabled===true&&!performed&&typeof service.executeApproved==='function')result.actions.push(authority.confirm('execute_proposal','执行已批准修复',proposalPayload(v),proposalBinding(v)));
    result.actions.push(authority.confirm('revoke_proposal','撤销批准',proposalPayload(v),proposalBinding(v)));
  }
  if(!checked.baseMatches)result.note='文件已变动，此提案不再具备当前有效基线。';
  else if(!checked.executionEnabled)result.note='宿主修复器未启用；批准也不代表已执行。';
  return result;
}
async function changeMaintenance(authority,agent,service,p,signal){
  authority.requireMain();
  if(p.operation==='rollback_execution'){
    const e=await service.executionInspect?.(p.executionId);need(e?.status==='succeeded','只有已成功执行且未回退的修复可回退。');
    authority.consume(p,executionBinding(e));need(typeof service.rollbackApproved==='function','宿主回退执行器尚未加载。');
    const result=await service.rollbackApproved({executionId:e.id,signal});
    need(result?.rolledBack===true&&result.execution?.status==='rolled_back','宿主未确认回退成功，请核对原执行记录。');return '此次修复已回退。';
  }
  const {proposal:v}=await service.manage({action:'inspect',proposalId:p.proposalId},{signal});
  need(v,'未找到维护提案。');authority.consume(p,proposalBinding(v));
  if(p.operation==='execute_proposal'){
    const current=await service.manage({action:'check',proposalId:v.id},{signal});
    need(v.status==='approved'&&current.proposal?.revision===v.revision&&current.approvalValid&&current.executionEnabled===true,'提案没有当前有效批准，或宿主修复器未启用。');
    need(typeof service.executeApproved==='function','宿主修复执行器尚未加载。');
    const runs=await service.executionList?.(100)??[];need(!runs.some(e=>e.proposalId===v.id&&['running','succeeded'].includes(e.status)),'此提案已执行或正在执行，请查看原执行记录。');
    const result=await service.executeApproved({proposalId:v.id,proposalDigest:v.proposalDigest,signal});
    need(result?.validation===true&&result.execution?.status==='succeeded','宿主未返回修复验收成功回执，请核对原执行记录。');return '宿主已执行修复并完成其验收检查。';
  }
  const operation={approve_proposal:'approve',reject_proposal:'reject',revoke_proposal:'revoke'}[p.operation];
  need(operation&&(operation==='revoke'?v.status==='approved':['proposed','revoked'].includes(v.status)),'当前提案状态不支持此操作。');
  const userRef={kind:'owner-panel',sessionId:agent.session.id,receiptId:p.confirmation,operation,proposalId:v.id,proposalDigest:v.proposalDigest,expectedRevision:v.revision,presentationDigest:sha(v.presentation),confirmedAt:Date.now()};
  const result=await service.manage({action:operation,...proposalPayload(v)},{userRef,signal});
  need(result?.proposal?.status==={approve:'approved',reject:'rejected',revoke:'revoked'}[operation],'维护服务未确认此操作，请重新查看提案。');
  return {approve:'提案已批准，尚未执行修复。',reject:'提案已拒绝。',revoke:'已撤销批准。'}[operation];
}

export const operations = {inspect_diagnosis:['diagnosisId'],inspect_proposal:['proposalId'],check_proposal:['proposalId'],inspect_execution:['executionId'],
    approve_proposal:['proposalId','proposalDigest','expectedRevision','confirmation'],reject_proposal:['proposalId','proposalDigest','expectedRevision','confirmation'],
    revoke_proposal:['proposalId','proposalDigest','expectedRevision','confirmation'],execute_proposal:['proposalId','proposalDigest','expectedRevision','confirmation'],rollback_execution:['executionId','confirmation']};

export async function handle(service,{agent,p,signal,authority}) {
  const lines=[],items=[]; let detail=null,feedback="";
  
  if(p.operation==='check_proposal'){const r=await service.manage({action:'check',proposalId:p.proposalId},{signal});feedback=(r.baseMatches?'文件仍与提案基线一致。':'文件已经变动，原提案需重新核对。')+(r.approvalValid?'批准有效。':'没有当前有效的批准。');}
  else if(p.operation?.startsWith('inspect_'))detail=await maintenanceDetail(authority,service,p,signal);
  else if(p.operation){feedback=await changeMaintenance(authority,agent,service,p,signal);detail=await maintenanceDetail(authority,service,{...p,operation:p.executionId?'inspect_execution':'inspect_proposal'},signal);}
  const r=await service.manage({action:'list',limit:16},{signal});
  for(const d of r.diagnoses)items.push({id:d.id,kind:'diagnosis',title:d.component+' · '+d.code,status:'diagnosed',lines:['出现 '+d.count+' 次'],actions:[action('inspect_diagnosis','查看故障详情',{diagnosisId:d.id})]});
  const proposals=r.proposals.map(v=>({id:v.id,kind:'proposal',title:v.changeSummary,scope:v.scopePaths,validation:v.validation,rollback:v.rollback,status:v.status,actions:[action('inspect_proposal','查看提案并处理',{proposalId:v.id})]}));
  items.push(...proposals);
  const runs=await service.executionList?.(16)??[];for(const e of runs)items.push({...executionView(e),actions:[action('inspect_execution','查看执行详情',{executionId:e.id})]});
  lines.push(r.diagnoses.length+' 条诊断 · '+proposals.length+' 份提案 · '+runs.length+' 次执行（最近记录）');
  return {lines,items,proposals,detail,feedback};
}
