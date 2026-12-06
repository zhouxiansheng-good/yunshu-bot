import {digestRequest} from './ledger-v2.mjs';
import {createHash} from 'node:crypto';

export const hostedReceiptId=(messageId,role)=>'m-main-'+createHash('sha256').update(messageId+role).digest('hex').slice(0,20);

const sha256=/^[a-f0-9]{64}$/u;
const sopRefKeys=['name','section','sourceSha256','excerptSha256'];
export function normalizeReviewSopRef(ref) {
  const valid=ref&&Object.getPrototypeOf(ref)===Object.prototype&&Object.keys(ref).length===sopRefKeys.length&&
    sopRefKeys.every(k=>Object.hasOwn(ref,k)&&typeof ref[k]==='string')&&
    ref.name.length<=64&&/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(ref.name)&&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/u.test(ref.name)&&
    ref.section.length>0&&ref.section.length<=80&&ref.section===ref.section.trim()&&!/[\x00-\x1f\x7f]/u.test(ref.section)&&
    sha256.test(ref.sourceSha256)&&sha256.test(ref.excerptSha256);
  if(!valid)throw Error('REVIEW_SOP_REF_INVALID: 外置审核 SOP 引用需要规范的项目技能名、二级标题和两个完整摘要。');
  const {name,section,sourceSha256,excerptSha256}=ref;
  return {name,section,sourceSha256,excerptSha256};
}
export function reviewSopFor(builtinSha,ref) {
  if(builtinSha===undefined&&ref===undefined)return null;
  if(typeof builtinSha!=='string'||!sha256.test(builtinSha))throw Error('审核 SOP 必须有完整内置摘要。');
  const id='review.evidence-checklist';
  if(ref===undefined)return {id,sha256:builtinSha};
  const {name,section,sourceSha256,excerptSha256}=normalizeReviewSopRef(ref);
  const composite=JSON.stringify(['review-sop-composite/v1',builtinSha,[name,section,sourceSha256,excerptSha256]]);
  return {id,sha256:createHash('sha256').update(composite,'utf8').digest('hex'),
    external:{name,section,source_ref:'.dsh/skills/'+name+'/SKILL.md',source_sha256:sourceSha256,excerpt_sha256:excerptSha256}};
}

// Freeze task semantics, including referenced artifacts and their evidence; retry transport
// IDs, timestamps and delivery mode are independently checked, not semantic inputs.
export function taskInputDigest(env) {
  return digestRequest({schema:'united-task-input-v1',v:env.v,run:env.run_id,goal:env.goal_id,revision:env.goal_rev,
    from:env.from,to:env.to,kind:env.kind,phase:env.phase,deadlineMs:env.deadline_ms,task:env.task,context:env.context});
}
export function checkIssuedTask(env,basis,messageId,requireFrozen=false) {
  if(env.id!==messageId || env.kind!=='task' || env.execution_mode!==basis.mode)
    throw Error('TASK_INPUT_CHANGED: 任务身份或执行方式与原派单不一致。');
  if(!basis.inputDigest){
    if(requireFrozen)throw Error('TASK_INPUT_UNSEALED: 老派单无已登记的输入摘要，不能依据当前文件直接重派。');
    return; // historical direct receipts retain their pre-seal provenance checks
  }
  if(taskInputDigest(env)!==basis.inputDigest)throw Error('TASK_INPUT_CHANGED: 输入与权威派单不一致。');
}

/** The caller supplies verified, ordered LedgerV2 frames. Eligibility follows the
 * dispatch's contract, not a version supplied by a worker or the completion time. */
export function dispatchContractBasis(frames,runId,messageId,part) {
  let contract=null;
  const sent=new Map();
  const remember=(id,entry)=>{if(sent.has(id))throw Error('派单编号不唯一');sent.set(id,entry);};
  for(const f of frames){
    if(f.run_id!==runId)continue;
    const p=f.payload;
    if(f.op==='new'||f.op==='revise'){contract=f.hash;continue;}
    if(f.op==='dispatch')remember(p.message_id,{contract,part:p.part,mode:p.execution_mode,input:p.input_sha256,sop:p.review_sop?.sha256,frame:f.hash});
    // An explicit redispatch clones the original task's inputs; a fresh ID does
    // not prove any re-planning took place under the current revision.
    if(f.op==='unknown_resolution'&&p.dispatch){
      const parent=sent.get(p.message_id),d=p.dispatch;
      if((parent?.input??null)!==(d.input_sha256??null))throw Error('重派帧与其原派单的输入依据不符。');
      remember(d.message_id,{contract:parent&&parent.part===d.part?parent.contract:null,part:d.part,mode:d.execution_mode,input:parent?.input,sop:parent?.sop,frame:f.hash});
    }
  }
  const job=sent.get(messageId);
  if(!job||job.part!==part||!job.contract||!contract)throw Error('回执没有可核验的同单、同角色派单与修订依据');
  return {dispatchFrame:job.frame,issuedRevision:job.contract,currentRevision:contract,mode:job.mode,...(job.input?{inputDigest:job.input}:{}),...(job.sop?{reviewSopSHA256:job.sop}:{}),stale:job.contract!==contract};
}
