import {createHash} from 'node:crypto';
import {manualApprovalBound} from './host-review-witness.mjs';
import {nativeApprovalBound} from './goal-creative-review.mjs';
import {narrationCandidateView} from './narration-revision.mjs';
// The same rule protects report/read paths and the low-level done verdict.
// Inputs must be a verified ticket snapshot (never model-supplied receipt parameters).
const sha = /^[0-9a-f]{64}$/u;
const requestId = /^[0-9a-f]{32}$/u;
const media = /\.(?:mp4|m4v|mov|webm|mkv|avi|mpeg|mpg|wav|mp3|m4a|flac|opus|ogg|aac|aiff?|png|webp|jpe?g|gif|avif|svg)$/iu;
// An explicitly named software deliverable may ship screenshots or sample audio as evidence.
// Only an actual match to that target qualifies: the mere presence of some source file does not.
const technicalFile=/\.(?:[cm]?[jt]sx?|py|go|rs|java|c|cc|cpp|h|hpp|cs|fs|vb|ps1|sh|bash|cmd|bat|toml|ini|json|ya?ml|xml|sql|css|scss|wasm|exe|dll|msi|whl)$/iu;
const normalized=x=>typeof x==='string'?x.replaceAll('\\','/').replace(/^\.\//u,''):'';
const nonempty = x=>typeof x==='string' && x.trim().length>0 && x.length<=500;
const matchesOwnerContract = text=>typeof text==='string' &&
  /(?:本人|用户|委托人).{0,22}(?:确认|验收|满意|认可|接受).{0,12}(?:成品|成片|最终交付)|(?:成品|成片).{0,16}(?:本人|用户|委托人).{0,12}(?:确认|验收|满意|认可|接受)/u.test(text);

// Same stable action identity in the host projection and the locked verdict writer.
export function ownerCloseoutKey({requestId:id,revision,binding,reviewId}={}) {
  if(!requestId.test(id??'')||!sha.test(revision??'')||!sha.test(binding??'')||!nonempty(reviewId))return null;
  return 'final-closeout:'+createHash('sha256').update(JSON.stringify([id,revision,binding,reviewId])).digest('hex');
}

export function requiresFinalOwner(t,flow) {
  const original=t.frames?.find(f=>f.run_id===t.id && f.op==='new')?.payload??t.goal??{};
  // Legacy tickets have no typed policy. Natural-language contracts can only add a guard,
  // never remove one or authorise a transition. Target and output filenames cover old media work.
  const files=flow?.evidence?.files??[];
  const target=normalized(original.panel?.target??t.target);
  if(original.panel?.finalAcceptance==='owner' || original.finalAcceptance==='owner' ||
     matchesOwnerContract(original.acceptance) || media.test(target))return true;
  if(technicalFile.test(target) && files.some(file=>{
    const p=normalized(file?.path);return p===target || p.endsWith('/'+target);
  }))return false;
  return files.some(file=>media.test(file?.path??'') || /^(?:audio|video|image)\//u.test(file?.mime??''));
}

export function finalOwnerGate(t,flow) {
  // No old owner vote or guardian ACK may sign a replacement track. Preserve historical
  // planning choices: output-generation and user-contract identities are independent.
  const audio=narrationCandidateView(t.frames,t.id);
  if(audio)return {status:'waiting',binding:null,revision:audio.revision,reviewId:null};
  if(!requiresFinalOwner(t,flow))return null;
  const frames=(t.frames??[]).filter(f=>f.run_id===t.id);
  const i=frames.findLastIndex(f=>f.op==='new'||f.op==='revise');
  const binding=flow?.evidence?.digest??null,reviewId=flow?.review?.runId??null;
  const revision=frames[i]?.hash??null,gate={status:'waiting',binding,revision,reviewId};
  if(!sha.test(revision??'')||!sha.test(binding??'')||!nonempty(reviewId))return gate;
  const after=frames.slice(i+1);
  const k=after.findLastIndex(f=>f.op==='creative_final_request');
  if(!nativeApprovalBound(frames,reviewId)||!manualApprovalBound(frames,reviewId,binding,Infinity,flow.review))return {...gate,reason:'creative_reviewer_identity_unverified'};
  if(k<0)return gate;
  const q=after[k].payload,match=p=>p?.purpose==='creative_final'&&p.revision===revision&&
    p.binding===binding&&p.reviewId===reviewId;
  const owner=frames.find(f=>f.op==='new')?.payload?.panel?.draftOrigin?.sessionId;
  if(!match(q)||!requestId.test(q.id??'')||!nonempty(q.session)||(owner&&q.session!==owner)||
     !Number.isSafeInteger(q.afterSeq)||q.afterSeq<0)return gate;
  if(!nativeApprovalBound(frames,reviewId,after[k].seq)||!manualApprovalBound(frames,reviewId,binding,after[k].seq,flow.review))return {...gate,reason:'creative_reviewer_identity_unverified'};
  const answers=after.slice(k+1).filter(f=>f.op==='creative_final_answer'&&f.payload?.requestId===q.id);
  // No last-writer-wins fallback: conflicting/duplicate votes for a single request are not authority.
  if(answers.length!==1)return gate;
  const a=answers[0].payload;
  if(!match(a)||a.session!==q.session||!nonempty(a.messageId)||!Number.isSafeInteger(a.seq)||a.seq<q.afterSeq||
     !['accepted','rejected'].includes(a.decision))return gate;
  return {...gate,status:a.decision};
}
