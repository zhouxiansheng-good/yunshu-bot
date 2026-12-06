import {realpathSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {isRootChat} from './human-choice.mjs';
import {narrationReviewCapabilities} from './narration-revision.mjs';

const need=(yes,why)=>{if(!yes)throw Error(why);};
const digest=s=>typeof s==='string'&&/^[a-f0-9]{64}$/u.test(s);
const run=s=>typeof s==='string'&&/^r-ui-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(s);
const meta=['runId','registration','generation','sha256','requestSHA256'];
const scoped=['engineDir','projectRoot','sessionId',...meta];
const measured=[...meta,'pcmSHA256','samples','sampleRate','channels'];
function exact(x,keys) {
  return x!==null&&typeof x==='object'&&!Array.isArray(x)&&Reflect.ownKeys(x).length===keys.length&&
    keys.every(k=>Object.hasOwn(x,k))&&Reflect.ownKeys(x).every(k=>typeof k==='string'&&keys.includes(k));
}
const equal=(x,y,keys)=>keys.every(k=>x[k]===y[k]);
const canonical=p=>typeof p==='string'&&isAbsolute(p)&&realpathSync.native(p)===p;
const observed=(value,expected)=>exact(value,meta)&&equal(value,expected,meta);

// Internal Cordis service method; absent from the Typert remote schema and the model's tools.
// The privileged adapter is installed by a local host, never supplied as task data.
// There is no permission to call a paid reviewer, approve audio, or finalize delivery here.
export function narrationHostRoute(ctx,requireTasks) {
  const cached=new WeakMap();
  return async function narrationAudition(engine,agent,p,signal) {
    requireTasks();signal?.throwIfAborted();
    need(exact(p,['runId'])&&run(p.runId),'只接受原工单编号。');
    const cap=ctx.get('yunshuNarrationAudition');
    need(cap&&typeof cap.inspect==='function'&&typeof cap.receive==='function','当前宿主没有接入本地候审音频接收器。');
    const b=cap.binding;
    need(exact(b,scoped)&&run(b.runId)&&meta.filter(k=>k!=='generation'&&k!=='runId').every(k=>digest(b[k]))&&
      Number.isSafeInteger(b.generation)&&b.generation>=2,'受控接收器缺少当前音轨绑定。');
    const frozen=Object.freeze({...b});
    const verifyOwner=()=>{
      const session=agent?.session;
      need(ctx.get('yunshuNarrationAudition')===cap&&equal(cap.binding??{},frozen,scoped),'候审接收器或作用域已变化。');
      need(session&&isRootChat(session)&&session.id===frozen.sessionId&&ctx.get('agents')?.get?.(session.id)===agent,
        '只接受已登记的本机原主会话。');
      need(engine===frozen.engineDir&&canonical(engine)&&session.header.cwd===frozen.projectRoot&&canonical(session.header.cwd)&&
        p.runId===frozen.runId,'工单、项目或引擎不在本接收器作用域。');
    };
    verifyOwner();
    const current=await cap.inspect();
    verifyOwner();signal?.throwIfAborted();need(observed(current,frozen),'候审音轨身份或代次已变化。');
    const key=JSON.stringify(scoped.map(k=>frozen[k]));
    let hit=cached.get(agent);
    const reused=Boolean(hit&&hit.cap===cap&&hit.key===key);
    if(!reused) {
      // Install the single-flight promise before entering the receiver. Keep uncertain outcomes
      // quarantined for this mount rather than retrying a possibly completed call.
      const promise=Promise.resolve().then(async()=>{
        verifyOwner();
        need(observed(await cap.inspect(),frozen),'音频传输前工单发生变化。');
        verifyOwner();const proof=await cap.receive();
        need(exact(proof,measured)&&equal(proof,frozen,meta)&&digest(proof.pcmSHA256)&&
          Number.isSafeInteger(proof.samples)&&proof.samples>0&&Number.isSafeInteger(proof.sampleRate)&&proof.sampleRate>0&&
          Number.isSafeInteger(proof.channels)&&proof.channels>0,'接收端未返回与此工件相符的解码观察。');
        const receipt=Object.freeze(Object.fromEntries(measured.map(k=>[k,proof[k]])));
        need(observed(await cap.inspect(),frozen),'音频接收期间工单发生变化。');verifyOwner();
        return receipt;
      });
      hit={cap,key,promise};cached.set(agent,hit);
    }
    const receipt=await hit.promise;
    verifyOwner();signal?.throwIfAborted();
    return {...receipt,status:'received_unreviewed',replayed:reused,memberListeningVerified:false,reviewDecision:null,
      releaseGranted:false,capabilities:narrationReviewCapabilities()};
  };
}
