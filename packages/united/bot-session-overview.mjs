// Project the already verified rows in this board response, not old shared or off-page records.
function category(task) {
  const { native } = task;
  const phase = native?.phase ?? task.status;
  if(native?.schedule?.kind==='once'||native?.schedule?.kind==='recurring'){
    const {status,outcome,operationStatus}=native.schedule;
    // An armed plan is a passive schedule until its window is due.  This
    // applies to both one-shot and recurring projections; recurring plans
    // used to fall through to the ordinary phase and showed up as a todo.
    if(status==='draft'||status==='waiting_schedule')return [null,5];
    if(status==='cancelled'||status==='paused_by_user'||status==='held')return null;
    if(status==='waiting_usage_reconciliation'||['unknown','usage_unknown'].includes(operationStatus))return ['attention',1];
    if(outcome==='claimed'&&status==='active'&&phase==='ready')return ['working',3];
  }
  if (phase === 'done' || phase === 'reported') return ['done', Infinity];
  if (phase === 'ready') return ['assigned', native?.workflow ? 4 : Infinity];
  if (!native?.workflow) return null;
  switch (phase) {
    case 'awaiting_final_owner':
      // Already accepted: leave it visible when quiet, not in the decision queue.
      return native.closeoutPending===true ? [null,5] : ['attention',0];
    case 'final_owner_rejected':
      return ['attention', 1];
    case 'awaiting_user':
      // The phase can remain unchanged after an answer is recorded on the original ticket.
      if (native.choice?.status === 'waiting') return ['attention', 0];
      if (native.choice?.status === 'chosen') return ['attention', 2];
      return null;
    case 'blocked':
    case 'interrupted':
    case 'stale':
      return ['attention', 1];
    case 'changes_requested':
      // Once linked, the corrective ticket is the one that can still be acted on.
      return native.childId ? null : ['attention', 1];
    case 'approved':
      return ['attention', 2]; // Waiting to hand back, not to make a human choice.
    case 'planning':
    case 'executing':
    case 'reviewing':
      return ['working', 3];
    default:
      return null;
  }
}

export function projectSessionOverview(tasks) {
  const summary = { runs: tasks.length, assigned: 0, working: 0, attention: 0, done: 0 };
  let currentTaskId = null, best = Infinity;
  for (const task of tasks) {
    const result = category(task);
    if (!result) continue;
    const [bucket, priority] = result;
    if(bucket)summary[bucket]++;
    // Preserve the existing board order when two tasks are equally urgent.
    if (priority < best) {
      currentTaskId = task.id;
      best = priority;
    }
  }
  return { summary, overview: { currentTaskId } };
}
