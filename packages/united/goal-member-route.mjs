// Only identifiers travel in an authority frame. No environment, credentials or endpoint.
export const stages=Object.freeze(['plan','execute','review']);
// A grant purpose is an executable capability label, not free-form commentary.
// The worker derives the same label from the stage whenever it enters a named
// fallback, so a grant cannot be reused for a different kind of action.
export const backupPurpose=stage=>stages.includes(stage)?stage+'-fallback':null;
const fields=['memberId','connectionStamp','provider','adapter'];
const plain=x=>x!=null&&typeof x==='object'&&!Array.isArray(x);
const exact=(x,ks)=>plain(x)&&Object.keys(x).length===ks.length&&ks.every(k=>Object.hasOwn(x,k));
const id=x=>typeof x==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/u.test(x);
export const routeValid=x=>exact(x,fields)&&fields.every(k=>id(x[k]))&&['claude','codex'].includes(x.adapter);
export const sameRoute=(a,b)=>routeValid(a)&&routeValid(b)&&fields.every(k=>a[k]===b[k]);
export const validRoutes=x=>exact(x,stages)&&stages.every(k=>x[k]===null||routeValid(x[k]));
// A named backup is a detached ordered list captured with the goal contract.
// Empty lists preserve the legacy single-member contract.
export const validBackupRoutes=x=>exact(x,stages)&&stages.every(k=>Array.isArray(x[k])&&
  x[k].every(routeValid)&&new Set(x[k].map(route=>JSON.stringify(route))).size===x[k].length);
// Missing, disabled, or pre-upgrade directory is not permission. Copy before the first await.
export function captureRoutes(workers){
 const routes=workers?.goalPrimaryRoutes?.(),ok=validRoutes(routes);
 return Object.fromEntries(stages.map(s=>[s,ok&&routes[s]?{...routes[s]}:null]));
}

export function captureBackupRoutes(workers){
 if(typeof workers?.goalRouteCandidates!=='function')return null;
 const routes=workers?.goalRouteCandidates?.(),ok=validBackupRoutes(routes);
 return Object.fromEntries(stages.map(stage=>[stage,ok?routes[stage].slice(1).map(route=>({...route})):[]]));
}
