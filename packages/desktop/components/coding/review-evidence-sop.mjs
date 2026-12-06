import {createHash} from 'node:crypto';

// This named SOP is the evidence-checklist paragraph actually sent to a reviewer,
// not its entire prompt and not a skill inferred from the workspace catalog.
export const reviewEvidenceChecklist='主机在 delivery.incomplete 中列出的已确认缺项须逐项写入整改意见，并返回 changes_requested。commands 是实际观测到的命令记录，按每条验收分别核对命令、退出码和所需指标。';
const sha=value=>createHash('sha256').update(value,'utf8').digest('hex');
export const reviewSopSHA256=sha(reviewEvidenceChecklist);

const fingerprint=/^[a-f0-9]{64}$/u;
const excerptKeys=['name','section','sourceSha256','excerptSha256','text'];
export const reviewSopStale=()=>Object.assign(
  Error('原派单冻结的审核 SOP 与本成员不符，未调用审核成员。'),
  {code:'REVIEW_SOP_STALE',retryable:false});

/** Verify the data actually delivered to the adapter; only the host can select or authorize it. */
export function boundReviewSopExcerpt(value,expected){
  if(!value||Object.getPrototypeOf(value)!==Object.prototype||Object.keys(value).length!==excerptKeys.length||
     !excerptKeys.every(key=>Object.hasOwn(value,key)&&typeof value[key]==='string'))throw reviewSopStale();
  const {name,section,sourceSha256,excerptSha256,text}=value;
  if(name.length>64||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name)||
     /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/iu.test(name)||
     !section||section.length>80||section!==section.trim()||/[\x00-\x1f\x7f]/u.test(section)||
     !fingerprint.test(sourceSha256)||!fingerprint.test(excerptSha256)||
     !text||Buffer.byteLength(text,'utf8')>4096||text.includes('\0')||sha(text)!==excerptSha256)throw reviewSopStale();
  const digest=sha(JSON.stringify(['review-sop-composite/v1',reviewSopSHA256,[name,section,sourceSha256,excerptSha256]]));
  if(digest!==expected)throw reviewSopStale();
  return {digest,data:{name,section,sourceSha256,excerptSha256,text}};
}
