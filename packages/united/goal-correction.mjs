import {resolve,join} from 'node:path';
import {writeFileSync} from 'node:fs';
import {uuidFor} from './chat-plan.mjs';
import {businessMethods,fieldStatus,provesField} from './goal-business.mjs';

// One stable address per contracted file, NOT per model attempt or output hash.
export function correctionSpec(contract,i){
  const c=contract.criteria[i];
  if(![0,1].includes(i)||c?.method!==businessMethods[i]||contract.criteria.length!==2)return null;
  const requestId=uuidFor(JSON.stringify(['json-field-correction-v1',contract.objectiveId,contract.contractDigest,c.id]));
  return {index:i,criterion:c,requestId,runId:'r-ui-'+requestId,target:c.artifact.path,
    goal:'修正 '+c.artifact.path+' 的验收字段',acceptance:c.description+'；保留无关内容。'};
}
export function decodeCorrection(key){
  const m=/^fix:([01]):([a-f0-9]{64})$/u.exec(key??'');
  return m?{index:Number(m[1]),digest:m[2]}:null;
}
export function decodeRecovery(key){
  const m=/^recover:([01]):([a-f0-9]{64})$/u.exec(key??'');
  return m?{index:Number(m[1]),digest:m[2],recovery:true}:null;
}
export function correctionAction(contract,index,source,existing){
  const spec=correctionSpec(contract,index);
  if(!spec||existing||!source?.reviewed||!source.liveAgent)return null;
  const file=source.reviewedFiles?.find(f=>f.path===spec.target);
  if(fieldStatus(contract.scope.workspace,spec.criterion.artifact,file)!=='mismatch')return null;
  return {strategyKey:'fix:'+index+':'+file.sha256,workItemId:spec.runId};
}

export function admitCorrection({correction,contract,state,ledger,ticketId,command,input,nextId,need}){
  const {objectiveId,contractDigest}=contract;
  const {index,digest}=correction,spec=correctionSpec(contract,index),base=index===0?contract.source.rootRunId:nextId;
  try { writeFileSync(join(contract.scope.workspace,'..','debug-admit.txt'),JSON.stringify({index,digest,spec,base,ticketId,command,input,stateOperation:state.operation},(k,v)=>typeof v==='function'?undefined:v)); } catch {}
  need(spec && base && state.operation.action.workItemId===spec.runId &&
    (command==='new'?ticketId===contract.source.rootRunId && input.child?.followRoot===ticketId && input.child.requestId===spec.requestId:
    ticketId===spec.runId),'GOAL_OPERATION_MISMATCH','Invalid correction ticket or reservation.');
  const frames=ledger.framesOf(base).filter(f=>f.op==='recv' && f.payload.provenance?.mode==='goal-host' &&
    f.payload.provenance.objectiveId===objectiveId && f.payload.provenance.contractDigest===contractDigest);
  const reviewed=frames.findLast(f=>f.payload.from==='guardian'),delivery=frames.findLast(f=>f.payload.from==='builder');
  const uri=resolve(contract.scope.workspace,spec.target);
  need(reviewed?.payload.kind==='ack' && delivery?.payload.kind==='finding' && reviewed.seq>delivery.seq &&
    reviewed.payload.provenance.operationId===delivery.payload.provenance.operationId &&
    delivery.payload.evidence?.some(r=>r.sha256===digest && resolve(r.uri)===uri),
    'GOAL_RECEIPT_INVALID','Correction is not bound to the approved source delivery.');
  if(command==='new' || command==='native-call' && ['plan','execute'].includes(input.stage))
    need(fieldStatus(contract.scope.workspace,spec.criterion.artifact,{uri,path:spec.target,sha256:digest})==='mismatch',
      'GOAL_RECEIPT_INVALID','Reviewed bytes changed or no longer prove a wrong field.');
  if(index===1){
    const first=contract.criteria[0],prior=state.observation?.evaluation?.criteria?.find(c=>c.id===first.id);
    need(prior?.status==='pass' && prior.evidenceRefs.some(r=>provesField(contract.scope.workspace,first.artifact,{...r,path:first.artifact.path})),
      'GOAL_RECEIPT_INVALID','First business criterion is no longer verified.');
  }
}
