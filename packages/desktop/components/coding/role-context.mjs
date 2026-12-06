import {rulesBinding,sameRulesBinding} from '../persona/shared/community-rules.mjs';
const versionPattern=/^[a-f0-9]{64}$/u;
export const roleContextChanged=()=>Object.assign(Error('本工序采用的项目约定版本或共同体规则已变化或无法核实。请先在原工单核对依据，不重跑已发出的成员调用。'),{code:'ROLE_CONTEXT_STALE',retryable:false});

// These are exactly the two sources actually fed to this member. Neither the
// full memory library nor the latest version from another workspace is authority.
export function captureRoleContext(coordinator,cwd,agent){
  const packet=coordinator.memberDecisions?.(cwd)??null;
  if(packet&&(!Array.isArray(packet.items)||packet.items.length&&!versionPattern.test(packet.version)))throw roleContextChanged();
  const version=packet?.items.length?packet.version:null;
  const sharedRules=coordinator.sharedRulesFor?.(agent)??null;
  return {packet,sharedRules,stamp:{roleContextRev:1,decisionVersion:version,...(sharedRules?{sharedRules:rulesBinding(sharedRules)}:{})}};
}

export function sameRoleInputs(a,b){
  return a?.roleContextRev===1&&b?.roleContextRev===1&&Object.hasOwn(a,'decisionVersion')&&Object.hasOwn(b,'decisionVersion')&&
    a.decisionVersion===b.decisionVersion&&(!a.sharedRules&&!b.sharedRules||sameRulesBinding(a.sharedRules,b.sharedRules));
}
export function assertCurrentRoleContext(coordinator,agent,cwd,receipt){
  let current;
  try{current=captureRoleContext(coordinator,cwd,agent).stamp;}catch{throw roleContextChanged();}
  if(!sameRoleInputs(receipt,current))throw roleContextChanged();
  return true;
}
