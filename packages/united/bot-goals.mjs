
export const operations = {create:['goal','acceptance','requestId'],pause:['objectiveId','version'],resume:['objectiveId','version']};

export async function handle({boardAction,statusForPanel},{agent,p,signal,authority}) {
  let feedback="";
  if(p.operation){authority.requireMain();await boardAction(agent,p,signal);feedback={create:'目标已提交。',pause:'已暂停后续推进。已发出的操作仍需结算。',resume:'目标已恢复推进。'}[p.operation];}
  const r=await statusForPanel(agent,{});const goals=r.goals.slice().reverse().map(g=>({id:g.objectiveId,runId:g.runId??null,
    budget:g.sessionId===agent.session.id&&g.budgetView?.runId===g.runId&&g.budgetView?.objectiveId===g.objectiveId&&g.budgetView?.version===g.version?g.budgetView:null,title:g.title??g.objectiveId,status:g.status,step:g.step??null,acceptance:g.acceptance??null,reason:g.wait?.detail??g.wait?.reason??g.reason??null,version:g.version??null,action:g.schedule||g.sessionId!==agent.session.id?null:g.status==='paused_by_user'?'resume':['succeeded','cancelled','failed_terminal','held'].includes(g.status)?null:'pause'}));
  return {goals,feedback};
}
