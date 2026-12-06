import {createHash} from 'node:crypto';
import {closeSync,fstatSync,openSync,readSync,realpathSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {narrationCandidateView} from './narration-revision.mjs';
import {previewReplacementImpact} from './task-engine/bin/artifact-impact.mjs';
import {verifyReceivedEnvelope} from './task-engine/bin/verdict-evidence.mjs';
const need=ok=>{if(!ok)throw Error('unbound narration lineage');};
const sha=x=>createHash('sha256').update(x).digest('hex');
const hex=s=>typeof s==='string'&&/^[a-f0-9]{64}$/u.test(s);
// Open only two small ticket-local JSON files; never resolve/open artifact URIs from a receipt.
function localJSON(path){
 need(realpathSync.native(path)===resolve(path));
 const fd=openSync(path,'r');
 try{
   const s=fstatSync(fd);need(s.isFile()&&s.nlink===1&&s.size>0&&s.size<=2*1024*1024);
   const bytes=Buffer.alloc(s.size);let at=0;
   while(at<bytes.length){const n=readSync(fd,bytes,at,bytes.length-at,null);need(n>0);at+=n;}
   const end=fstatSync(fd);need(end.size===s.size&&end.mtimeMs===s.mtimeMs);
   return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u,''));
 }finally{closeSync(fd);}
}
const names=rows=>{const top=rows.map(x=>x.path).sort();return top.slice(0,8).join('、')+
  (top.length>8?' 等 '+top.length+' 项':'');};
// Called only by an explicit per-ticket preview, never by board polling, dispatch, or approval.
export function narrationImpactPreview(t){
 const view=narrationCandidateView(t.frames,t.id);
 if(!view)return null;
 const label=view.generation?'第 '+view.generation+' 版旁白':'本次旁白';
 const binding={kind:'narration-impact',runId:t.id,revision:view.revision,generation:view.generation};
 const unknown={...binding,text:label+'的工件血缘未核实，暂不列出可沿用或需重做的文件。尚未独立听审。'};
 if(view.status!=='registered_unreviewed')return unknown;
 try{
   const own=t.frames.filter(f=>f.run_id===t.id),reg=own.find(f=>f.hash===view.revision),c=reg?.payload?.candidate;
   need(reg?.op==='narration_candidate_registered');
   // The registration names these historical parents. A later receipt from the same role is not their replacement.
   const parent=(hash,part)=>own.find(f=>f.hash===hash&&f.op==='recv'&&f.payload.from===part);
   const source=parent(c.originalBuilderFrame,'builder'),guard=parent(c.originalGuardianFrame,'guardian');
   const base=own.find(f=>f.hash===c.baseRevision);
   need(base&&source&&guard&&base.seq<source.seq&&source.seq<guard.seq&&guard.seq<reg.seq&&
     guard.hash===c.expectedHead&&
     source.payload.kind==='finding'&&hex(source.payload.envelope_sha256));
   const mid=source.payload.message_id;need(/^m-[\w-]+$/u.test(mid));
   const envelope=verifyReceivedEnvelope(t.state,source,localJSON(join(t.dir,'out',mid+'.json')));
   const flow=localJSON(join(t.dir,'role-flow.json'));need(flow.id===t.id);
   const {digest,...body}=flow.evidence;need(hex(digest)&&digest===envelope.origin?.digest&&sha(JSON.stringify(body))===digest);
   const graph=body.channels.receipts,all=graph.flatMap(r=>r.artifacts);
   const voice=all.filter(a=>a.mime==='audio/wav'&&a.sha256===c.replacesSHA256);
   // The pilot's preserveVideoSourceSHA256 pins the historical *mixed output*,
   // not an independently verified reusable video stream.
   const mix=all.filter(a=>a.path===t.target&&a.mime==='video/mp4'&&a.sha256===c.preserveVideoSourceSHA256);
   need(voice.length===1&&mix.length===1);
   const impact=previewReplacementImpact(graph,voice[0],c.sha256);
   const isMix=a=>a.path===mix[0].path&&a.sha256===mix[0].sha256;
   // Contradictory complete lineage is not the same as an unmapped branch.
   if(impact.changed)need(impact.invalidated.some(isMix)||impact.unresolved.some(isMix));
   return {...binding,text:[label+' · 返工范围',impact.changed?'替换音轨：'+voice[0].path:'音轨内容摘要未变。',
     '上一版混合成片：'+mix[0].path+'（历史回执，不是本版成片的回执，也不能据此确认画面可单独复用）。',
     '计划沿用原画面，实际是否沿用，要核对新版成片的视频轨。',
     impact.invalidated.length?'待重新生成：'+names(impact.invalidated):null,
     impact.unresolved.length?'依赖未记全，暂不判断：'+names(impact.unresolved):null,
     impact.unaffected.some(a=>!isMix(a))?'血缘未受影响：'+names(impact.unaffected.filter(a=>!isMix(a))):null,
     '以上按原回执计算，未检查文件现状，也未重新合成。新版旁白尚未独立听审。'].filter(Boolean).join('\n')};
 }catch{return unknown;}
}
