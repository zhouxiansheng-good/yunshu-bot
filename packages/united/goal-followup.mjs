import {businessMethods,describeField} from './goal-business.mjs';
import {correctionSpec} from './goal-correction.mjs';
import {uuidFor} from './chat-plan.mjs';
import {matchesPeriod} from './goal-recurrence.mjs';

export const followMethod='next-reviewed-file-sha256';
export const consentLine=c=>c.method===businessMethods[1]?describeField(c.artifact):'下一工单：'+c.description+' ｜ 文件：'+c.artifact.path+' ｜ SHA256：'+c.artifact.sha256;

// This bounded route supports one successful prerequisite and one different file.
// Existing contracts never gain the authority to issue a new work item.
export function followCriterion(criteria) {
  if(!Array.isArray(criteria))throw Error('目标验收条件需要数组。');
  const items=criteria.filter(c=>[followMethod,businessMethods[1]].includes(c?.method));
  if(!items.length)return null;
  const [first,next]=criteria;
  if(criteria.length!==2 || items.length!==1 || first?.method!==(next?.method===businessMethods[1]?businessMethods[0]:'reviewed-file-sha256') ||
     ![businessMethods[1],followMethod].includes(next?.method) || !first.required || !next.required ||
     !next.artifact?.path || !first.artifact?.path ||
     first.artifact.path.toLowerCase()===next.artifact.path.toLowerCase() ||
     criteria.some(c=>/[\r\n]/u.test(c.description)||typeof c.description!=='string'||!c.description.trim()||
       c.artifact.path.split('/').some(s=>!s||s.startsWith('.')||/[<>:"\\|?*\x00-\x1f]/u.test(s)||
         /[. ]$/u.test(s)||/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|node_modules|credentials?|secrets?)(?:\.|$)/iu.test(s)))) {
    throw Error('后续工单需要两个不同的、已冻结的工作区文件条件。');
  }
  return next;
}
export function followSpec(contract){
  const c=followCriterion(contract.criteria);
  if(!c)return null;
  const requestId=uuidFor(JSON.stringify(['goal-follow-v1',contract.objectiveId,contract.contractDigest,c.id]));
  return {criterion:c,runId:'r-ui-'+requestId,requestId,key:'follow:'+c.id,
    goal:c.description,acceptance:consentLine(c),target:c.artifact.path};
}
export function matchesFollow(contract,runId,panel,goal,acceptance,state){
  if(contract.recurrence)return matchesPeriod(contract,state,runId,panel,goal,acceptance);
  const spec=[followSpec(contract),correctionSpec(contract,0),correctionSpec(contract,1)].find(s=>s?.runId===runId);
  return !!spec && runId===spec.runId && panel?.requestId===spec.requestId &&
    panel.followRoot===contract.source.rootRunId && panel.target===spec.target &&
    panel.workflow==='claude-codex-claude-v1' && !panel.parentId && !panel.reviewId && !panel.modules?.length &&
    (panel.projectRoot??null)===(contract.source.projectRoot??null) && goal===spec.goal && acceptance===spec.acceptance;
}
export function checkFollowPlan(plan,path){
  if(plan?.files?.length!==1 || plan.files[0]!==path || plan.requiresCommands ||
     ['checks','removeFiles','removeEmptyDirs','directoryCreates','directoryRenames','channels','imageOutputs','installations'].some(k=>plan[k]?.length))
    throw Error('后续工单的规划超出已授权的单文件范围。');
}
