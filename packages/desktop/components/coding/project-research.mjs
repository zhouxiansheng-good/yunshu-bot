// Offline planning evidence. No URL fetching, prompt construction, tool registry or write API.
import {createHash} from 'node:crypto';
import {ReviewError} from './project-review-source.mjs';
const fail=code=>{throw new ReviewError(code);};
const digest=s=>createHash('sha256').update(s,'utf8').digest('hex');
const own=(o,k)=>Object.hasOwn(o,k);
const shortLine=(x,n)=>typeof x==='string'&&x.trim().length>0&&x.isWellFormed()&&x.length<=n&&!/[\u0000-\u001f\u007f\u0085\u2028\u2029]/u.test(x);
// A declared citation is not a fetch permission. No credentials, fragments or query tokens.
export function checkArchiveSource(s){
 if(s.kind!=='web-excerpt'){if(own(s,'originUrl'))fail('source-origin-kind');return;}
 if(!shortLine(s.originUrl,512)||s.startLine!==s.endLine||!/^https:\/\//u.test(s.originUrl)||/[\\\s?#]/u.test(s.originUrl))fail('archive-citation-invalid');
 let u;try{u=new URL(s.originUrl);}catch{fail('archive-citation-invalid');}
 if(!u.hostname||u.username||u.password||u.href!==s.originUrl)fail('archive-citation-invalid');
}
// Prevent relabeling the same declared archive hash as a contract or human answer within this request.
export function separateArchiveEvidence(sources){
 const archived=new Set(sources.filter(s=>s.kind==='web-excerpt').map(s=>s.sha256));
 if(sources.some(s=>['contract','user-answer'].includes(s.kind)&&archived.has(s.sha256)))fail('archive-authority-conflict');
}
export function prepareResearch(r,options,refs,binding){
 if(!r||typeof r!=='object'||Array.isArray(r)||Object.keys(r).length!==5||
   !['question','sourceId','expectedLine','beforeIndex','onMatchIndex'].every(k=>own(r,k))||
   !shortLine(r.question,300)||!shortLine(r.expectedLine,512))fail('research-schema');
 const source=refs.get(r.sourceId),choices=options?.alternatives;
 if(!source||source.kind!=='web-excerpt'||options?.applicability!=='applicable'||!options.sourceIds?.includes(source.id)||
    !Array.isArray(choices)||choices.length<2||choices.length>32||!choices.every(v=>typeof v==='string')||
    ![r.beforeIndex,r.onMatchIndex].every(i=>Number.isSafeInteger(i)&&i>=0&&i<choices.length)||
    choices[r.beforeIndex]!==options.selected)fail('research-options');
 const expected=digest(r.expectedLine);
 // A transparent input fingerprint, not proof that the model made a historical commitment.
 const citation={id:source.id,originUrl:source.originUrl,path:source.path,line:source.startLine,
   observedAt:source.observedAt,validUntil:source.validUntil??null};
 const basisSha256=digest(JSON.stringify([binding,r.question,citation,source.sha256,choices,r.beforeIndex,r.onMatchIndex,expected]));
 return {citation,before:r.beforeIndex,onMatch:r.onMatchIndex,expected,basisSha256};
}
export function researchProjection(p,result){
 const row=result.checkedSources.find(s=>s.id===p.citation.id),base={authority:'reference-only',originVerification:'caller-declared-not-fetched',semanticJudgment:'unverified',basisSha256:p.basisSha256,beforeIndex:p.before};
 if(result.status!=='structurally-ready'||!row?.lineSha256||row.issues.length)return {...base,state:'held',afterIndex:null};
 const match=p.expected===row.lineSha256,after=match?p.onMatch:p.before;
 return {...base,state:!match?'no-match':after===p.before?'supports-current':'change-proposed',afterIndex:after,
   source:{...p.citation,fileSha256:row.sha256,lineSha256:row.lineSha256}};
}
