// Local pilot admission: a build-owned allowlist. A supplied --root/ledger or an edited
// ticket cannot enable this writer in another engine. No installed desktop is enrolled.
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,writeFileSync,openSync,fsyncSync,closeSync,linkSync,unlinkSync,lstatSync,realpathSync} from 'node:fs';
import {join,resolve,dirname,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {reduce,diffState} from './reducer.mjs';
import {readReceived} from './verdict-evidence.mjs';
const repo=fileURLToPath(new URL('../../../../',import.meta.url));
// Enrollments live outside the release. A distributed install has no such authority.
const enrollment=()=>JSON.parse(pin(join(repo,'scripts/v3-audition/host_enrollment.json'),'694f4c025d9e98b6e1c864c50720eaea93a16364f08708e2339045791bc08f02'));
const sha=b=>createHash('sha256').update(b).digest('hex');
const local=p=>{assert.equal(realpathSync.native(p),resolve(p),'path redirection');return p;};
function bytes(p){local(p);const s=lstatSync(p);assert.ok(s.isFile()&&s.nlink===1&&s.size<=8*1024*1024,'unexpected linked or oversized input');return readFileSync(p);}
function pin(p,d){const b=bytes(p);assert.equal(sha(b),d,'content digest mismatch');return b;}
function once(dir,name,data){
 local(dir);const path=join(dir,name),tmp=join(dir,randomUUID()+'.pending');
 if(!existsSync(path)){
  const fd=openSync(tmp,'wx');try{writeFileSync(fd,data);fsyncSync(fd);}finally{closeSync(fd);}
  try {try{linkSync(tmp,path);}catch(e){if(e.code!=='EEXIST')throw e;}}finally{unlinkSync(tmp);}
 }
 assert.deepEqual(bytes(path),data,'immutable content-address conflict');
}
// Also applied before the standard engine lock, so rejected foreign scopes do not even gain a lock file.
export function admitNarrationPilot({root,runs,ledger,v2path}){
 const pilot=resolve(repo,enrollment().engine);assert.equal(resolve(root),pilot,'scope is not an enrolled narration pilot');
 assert.equal(local(root),pilot);assert.equal(local(runs),join(pilot,'runs'));
 assert.equal(local(v2path),join(pilot,'ledger-v2.ndjson'));assert.equal(resolve(ledger),join(pilot,'ledger.ndjson'));
 assert.ok(lstatSync(local(v2path)).nlink===1,'shared ledger file');
}
export function registerPilotNarration({a,root,ledger,commit}){
 const {run,request,origin:{session,scope,sha256:profile,manifest},staging}=enrollment();
 assert.deepEqual(Object.keys(a).sort(),['_','request','run']);assert.equal(a._.length,1);assert.equal(a.request,request);assert.equal(a.run,run);
 const origin=JSON.parse(pin(join(repo,manifest),profile)).root;
 pin(join(origin,'installed.json'),profile);const project=local(join(origin,'project'));
 assert.equal(sha(project+'\0'+session),scope);
 const stage=join(repo,staging,request);
 const q=JSON.parse(pin(join(stage,'request.json'),request));assert.equal(q.ticket,run);
 assert.equal(q.expectedRevision.goalRev,1);assert.equal(q.purpose,'proposed_builder_input_only');assert.equal(q.ownerDirection.scope,'this_sample_only');
 assert.deepEqual([q.liveRevisionCreated,q.builderReceiptIssued,q.reviewReceiptIssued,q.publishAuthorized],[false,false,false,false]);
 pin(join(repo,q.ownerDirection.source),q.ownerDirection.sha256);
 const sum=q.candidate.sha256, wav=pin(join(stage,sum+'.wav'),sum);
 assert.equal(q.candidate.file,sum+'.wav');assert.equal(wav.length,q.candidate.bytes);assert.deepEqual(wav,pin(join(repo,q.candidate.source),sum));
 const dir=local(join(root,'runs',run)),fs=ledger.framesOf(run), first=fs[0];
 assert.equal(fs.length,ledger.lastSeq,'unrelated scope');assert.equal(first.op,'new');
 const state=reduce(fs).state,cache=JSON.parse(bytes(join(dir,'state.json')));
 assert.equal(state.run_id,run);assert.equal(state.goal_rev,q.expectedRevision.goalRev);
 assert.deepEqual(diffState(state,cache),[],'state projection differs');assert.equal(sha(JSON.stringify(first.payload.panel)),sha(JSON.stringify(JSON.parse(bytes(join(dir,'goal.json'))).panel)));
 assert.equal(first.payload.panel.workflow,'claude-codex-claude-v1');assert.equal(first.payload.panel.target,'clip.mp4');
 assert.ok(!first.payload.panel.draftOrigin&&!first.payload.panel.followRoot&&!first.payload.panel.parentId);
 assert.ok(!['done','blocked'].includes(state.status)&&Object.values(state.pending).every(x=>x.status==='settled'));
 for(const name of ['paused-by-owner.json','role-owner.json'])assert.ok(!existsSync(join(dir,name)),'busy or paused');
 const revision=fs.findLast(f=>f.op==='new'||f.op==='revise');assert.equal(revision.hash,q.expectedRevision.revisionFrame);
 const old=fs.findLast(f=>f.op==='recv'&&f.payload.from==='builder'), last=fs.findLast(f=>f.op==='recv'&&f.payload.from==='guardian');
 assert.equal(last.hash,q.expectedHead);assert.equal(last.payload.kind,'decline');assert.ok(old.seq<last.seq);
 for(const f of [old,last]){
   assert.ok(fs.find(g=>g.op==='dispatch'&&g.payload.part===f.payload.from&&g.payload.message_id===f.payload.parent_id&&g.seq<f.seq));
   bytes(join(dir,'out',f.payload.message_id+'.json'));readReceived(dir,state,f);
 }
 const oldPath=join(project,'voice.wav'),videoPath=join(project,'clip.mp4'),assets=old.payload.evidence;
 assert.ok(assets.some(x=>x.uri===oldPath&&x.sha256===q.parentNarration.sha256));
 pin(oldPath,q.parentNarration.sha256);pin(join(project,'script.txt'),q.script.sha256);
 const video=assets.find(x=>x.uri===videoPath);assert.ok(video);pin(videoPath,video.sha256);
 const parent=local(join(dir,'artifacts')),cas=join(parent,'narration-audition'),id='audition-'+sha(run+'\0narration\0'+'2');
 const c={schema:'narration-audition/v1',slot:'narration',generation:2,expectedHead:q.expectedHead,baseRevision:revision.hash,requestSHA256:request,
  sha256:sum,asset:'sha256:'+sum,replacesSHA256:q.parentNarration.sha256,preserveVideoSourceSHA256:video.sha256,
  originalBuilderFrame:old.hash,originalGuardianFrame:last.hash,required:'independent_audio_review'};
 const previous=ledger.findByOp(id),payload={candidate:c};let frame;
 if(previous){
   assert.equal(ledger.headHash,previous.hash);assert.equal(previous.prev_hash,q.expectedHead);
   assert.equal(previous.op,'narration_candidate_registered');assert.deepEqual(previous.payload,payload);
   pin(join(cas,sum+'.wav'),sum);frame=previous;
 }else{
   assert.equal(ledger.headHash,q.expectedHead,'stale expected head');assert.ok(!fs.some(x=>x.op==='narration_candidate_registered'));
   if(!existsSync(cas))mkdirSync(cas);once(cas,sum+'.wav',wav);
   frame=commit('narration_candidate_registered',run,payload,id).frame;
 }
 return {ticket:run,seq:frame.seq,head:frame.hash,generation:2,sha256:sum,requestSHA256:request,replayed:Boolean(previous),status:'registered_unreviewed'};
}
