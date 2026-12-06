/**
 * Derive the consequences of replacing a single immutable artifact, from one verified
 * generation's frozen channel receipts. This is not the writer, scheduler or quality gate.
 * "unaffected" describes this graph only: it does not attest that a file still exists.
 */
const hex=/^[a-f0-9]{64}$/u;
const requireValue=(v,m)=>{if(!v)throw Error(m);};
function ref(input){
  const path=input?.path,hash=input?.sha256;
  requireValue(typeof path==='string' && path.length<=512 && !path.includes('\\') &&
    !/[\x00-\x1f\x7f:]/u.test(path) && path.split('/').every(p=>p && p!=='.' && p!=='..'),
    'expected a canonical project-relative artifact name');
  requireValue(typeof hash==='string'&&hex.test(hash),'missing artifact digest');
  return {path,sha256:hash};
}
export const replacementImpact=(receipts,prior,replacementSha256)=>classify(receipts,prior,replacementSha256,false);
// Read-only explanations may keep proven branches; the planning interface above stays strict.
export const previewReplacementImpact=(receipts,prior,replacementSha256)=>classify(receipts,prior,replacementSha256,true);
function classify(receipts,prior,replacementSha256,partial){
  requireValue(Array.isArray(receipts)&&receipts.length>0,'missing frozen receipts');
  const changed=ref(prior);
  requireValue(typeof replacementSha256==='string'&&hex.test(replacementSha256),'missing replacement digest');
  const refs=new Map(),next=new Map(),degree=new Map(),outputs=new Set(),unknown=new Set();
  const remember=x=>{
    const item=ref(x),p=item.path;
    if(refs.has(p))requireValue(refs.get(p).sha256===item.sha256,'inconsistent frozen digest: '+p);
    else{refs.set(p,item);next.set(p,new Set());degree.set(p,0);}
    return p;
  };
  for(const receipt of receipts){
    requireValue(Array.isArray(receipt?.artifacts)&&receipt.artifacts.length>0,'missing channel outputs');
    for(const artifact of receipt.artifacts){
      const dest=remember(artifact);requireValue(!outputs.has(dest),'ambiguous producer: '+dest);outputs.add(dest);
      if(partial&&!Object.hasOwn(artifact,'inputs')){unknown.add(dest);continue;}
      requireValue(Array.isArray(artifact.inputs),'input lineage unknown: '+dest);
      for(const input of artifact.inputs){
        const src=remember(input);
        if(!next.get(src).has(dest)){next.get(src).add(dest);degree.set(dest,degree.get(dest)+1);}
      }
    }
  }
  requireValue(refs.get(changed.path)?.sha256===changed.sha256,'stale replacement basis');
  // Validate the entire DAG, including disconnected branches. Both passes are O(V+E).
  const sorted=[...refs.keys()].filter(p=>degree.get(p)===0);
  for(let i=0;i<sorted.length;i++)for(const d of next.get(sorted[i])){
    const n=degree.get(d)-1;degree.set(d,n);if(!n)sorted.push(d);
  }
  requireValue(sorted.length===refs.size,'cyclic artifact lineage');
  const stale=new Set(),different=changed.sha256!==replacementSha256;
  if(different)stale.add(changed.path);
  // Definite dependence wins over uncertainty at a join. Neither is a proof of file reuse.
  for(const p of sorted){
    if(stale.has(p))for(const d of next.get(p))stale.add(d);
    else if(unknown.has(p))for(const d of next.get(p))unknown.add(d);
  }
  const rows=paths=>paths.map(p=>refs.get(p));
  return {changed:different,replaced:different?{...changed,newSHA256:replacementSha256}:null,
    invalidated:rows(sorted.filter(p=>p!==changed.path&&stale.has(p))),
    unaffected:rows(sorted.filter(p=>!stale.has(p)&&!unknown.has(p))),
    ...(partial?{unresolved:rows(sorted.filter(p=>unknown.has(p)&&!stale.has(p)))}:{})};
}
