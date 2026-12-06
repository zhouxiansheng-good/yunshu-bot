// Reconcile a host role receipt before staging files. The CLI remains the sole ledger writer.
// Matching receipt content proves idempotency, not that a manual sender was an independent reviewer.
import {createHash,randomUUID} from 'node:crypto';
import {linkSync,lstatSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {verifyReceivedEnvelope} from './task-engine/bin/verdict-evidence.mjs';
import {hostedReceiptId} from './task-engine/bin/receipt-generation.mjs';
const sha=x=>createHash('sha256').update(x).digest('hex');
const hold=()=>{throw Object.assign(Error('原派单、收件或交付凭据不一致，请先对账；未重发。'),{code:'HOST_RECEIPT_RECONCILIATION_REQUIRED',retryable:false});};
const check=x=>{if(!x)hold();};
const named=x=>typeof x==='string'&&x.trim().length>0&&x.length<=512;
const regular=path=>{const stat=lstatSync(path,{throwIfNoEntry:false});if(stat)check(stat.isFile()&&!stat.isSymbolicLink());return stat;};
const encoded=x=>JSON.stringify(x,null,2)+'\n';
const equivalent=(old,want)=>typeof old?.at==='string'&&Number.isFinite(Date.parse(old.at))&&same({...old,at:want.at},want);
const safeDir=path=>{const stat=lstatSync(path,{throwIfNoEntry:false});check(stat?.isDirectory()&&!stat.isSymbolicLink());};

// Publish a complete file without replacing a winner. A competing writer can only win
// with equivalent bytes/content; an existing, damaged staging file is never rewritten.
function stage(file,data,matches){
 const present=()=>{if(!regular(file))return false;check(matches(readFileSync(file)));return true;};
 if(present())return;
 const tmp=join(dirname(file),'.role-'+randomUUID()+'.part');
 writeFileSync(tmp,data,{flag:'wx'});
 try{try{linkSync(tmp,file);}catch(e){if(e.code!=='EEXIST')throw e;check(present());}}
 finally{unlinkSync(tmp);}
}
const validGrant=x=>named(x?.objectiveId)&&/^[a-f0-9]{64}$/u.test(x.contractDigest??'')&&named(x.operationId)&&Number.isSafeInteger(x.ownerEpoch)&&x.ownerEpoch>0;
const ownGrant=(a,b)=>validGrant(a)&&validGrant(b)&&a.objectiveId===b.objectiveId&&a.contractDigest===b.contractDigest;
const sameOperation=(a,b)=>ownGrant(a,b)&&a.operationId===b.operationId&&a.ownerEpoch===b.ownerEpoch;
// Keep the historical first receipt path; a later dispatch must never replace those bytes.
export function hostedDeliveryPath(t,mid){
 const art=join(t.dir,'artifacts'),legacy=join(art,'codex-delivery.json');
 const own=t.frames.filter(f=>f.run_id===t.id),d=own.findLast(f=>f.op==='dispatch'&&f.payload.part==='builder');
 check(d?.payload.message_id===mid);
 if(own.some(f=>f.op==='recv'&&f.payload.from==='builder'&&f.payload.parent_id===mid&&f.payload.evidence?.some(e=>e.uri===legacy))||
    !own.some(f=>f.seq<d.seq&&f.op==='dispatch'&&f.payload.part==='builder'))return legacy;
 return join(art,'codex-delivery-'+sha(mid)+'.json');
}
export function hostedRoleReceipt({ticket:t,role,mid,kind,statement,evidence,origin,admission,delivery,submit,now=()=>new Date().toISOString()}){
 const frames=t.frames.filter(f=>f.run_id===t.id),d=frames.findLast(f=>f.op==='dispatch'&&f.payload.part===role);
 const revision=frames.findLast(f=>f.op==='new'||f.op==='revise'),state=t.state;
 check(named(mid)&&named(origin?.kind)&&named(origin?.runId)&&named(origin?.sessionId)&&/^[a-f0-9]{64}$/u.test(origin?.digest??''));
 check((role==='builder'&&kind==='finding'||role==='guardian'&&['ack','decline'].includes(kind))&&d&&revision&&d.seq>revision.seq&&d.payload.message_id===mid&&
  state.run_id===t.id&&state.pending?.[mid]?.part===role&&
  (admission?d.payload.execution_mode==='goal-host'&&ownGrant(d.payload.goalOperation,admission):d.payload.execution_mode==='manual'));
 if(role==='guardian'){
   // The same media bytes may be submitted twice. A frozen review belongs to the
   // specific producer receipt, not merely its path or digest.
   const bd=frames.findLast(f=>f.op==='dispatch'&&f.payload.part==='builder');
   const b=frames.findLast(f=>f.op==='recv'&&f.payload.from==='builder'),refs=d.payload.artifact_evidence;
   check(bd&&b&&revision.seq<bd.seq&&bd.seq<b.seq&&b.seq<d.seq&&b.payload.kind==='finding'&&
    b.payload.parent_id===bd.payload.message_id&&named(b.payload.message_id)&&
    Array.isArray(refs)&&refs.length>0&&refs.every(e=>e?.from_message===b.payload.message_id)&&
    same(refs.map(({uri,sha256})=>({uri,sha256})),evidence));
 }
 const id=hostedReceiptId(mid,role);
 const want=JSON.parse(JSON.stringify({v:1,id,parent_id:mid,run_id:t.id,goal_id:state.goal_id,goal_rev:state.goal_rev,from:role,to:'self',
   kind,phase:role==='builder'?'execute':'review',at:now(),evidence,origin,
   ...(kind==='finding'?{claim:{statement,evidence:[]}}:{statement})}));
 const rows=frames.filter(f=>['recv','recv_stale'].includes(f.op)&&(f.payload.message_id===id||f.payload.parent_id===mid));
 const pending=state.pending[mid].status,art=join(t.dir,'artifacts'),proof=delivery!==undefined?hostedDeliveryPath(t,mid):null,file=join(art,id+'.json');
 safeDir(art);
 if(delivery!==undefined)check(role==='builder'&&typeof delivery==='string'&&
   evidence.some(e=>e.uri===proof&&e.sha256===sha(delivery)));
 if(rows.length){
   check(rows.length===1&&pending==='settled');
   const f=rows[0],p=f.payload,originProof=p.provenance,frozen=d.payload.goalOperation;
   check(f.op==='recv'&&f.seq>d.seq&&p.message_id===id&&/^[a-f0-9]{64}$/u.test(p.envelope_sha256??'')&&
    (admission?originProof?.mode==='goal-host'&&named(originProof.callId)&&sameOperation(originProof,frozen):
      originProof?.mode==='manual'));
   try{
     const out=join(t.dir,'out');safeDir(out);
     const saved=join(out,id+'.json');check(regular(saved));
     const stored=verifyReceivedEnvelope(state,f,JSON.parse(readFileSync(saved,'utf8')));
     check(equivalent(stored,want));
     if(delivery!==undefined)check(regular(proof)&&readFileSync(proof).equals(Buffer.from(delivery)));
   }catch{hold();}
   return id;
 }
 check(pending==='pending'&&(!admission||sameOperation(admission,d.payload.goalOperation)));
 const out=join(t.dir,'out');safeDir(out);check(!regular(join(out,id+'.json')));
 const matches=buf=>{try{return equivalent(JSON.parse(buf.toString('utf8')),want);}catch{return false;}};
 // Validate previously staged bytes before touching the builder proof. A staged-but-not-
 // committed local envelope can submit only the same receipt; it never restarts a worker.
 if(regular(file))check(matches(readFileSync(file)));
 if(delivery!==undefined)stage(proof,delivery,buf=>buf.equals(Buffer.from(delivery)));
 stage(file,encoded(want),matches);
 submit(file);
 return id;
}
