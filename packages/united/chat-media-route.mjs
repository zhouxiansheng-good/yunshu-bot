// Original-chat inspection only. No dispatch, inbox, chat synthesis, external URL or delivery acknowledgement.
import {createHash} from 'node:crypto';
import {closeSync,fstatSync,lstatSync,openSync,readSync,realpathSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {verifyReceivedEnvelope} from './task-engine/bin/verdict-evidence.mjs';
import {LedgerV2} from './task-engine/bin/ledger-v2.mjs';
import {describeTicketMedia,readTicketMedia} from './ticket-media-artifact.mjs';

const sha=b=>createHash('sha256').update(b).digest('hex');
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/u.test(v);
const rid=v=>typeof v==='string'&&/^[a-f0-9]{32}$/u.test(v);
const run=v=>typeof v==='string'&&/^r-ui-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(v);
const need=v=>{if(!v)throw Error('这版样片没有可核对的原聊天回执。');};
const isPlain=x=>x!=null&&Object.getPrototypeOf(x)===Object.prototype;

// Read metadata from the enrolled ticket only. Never interpret an envelope's file URI as a path to open.
function metadata(dir,name){
  const path=join(dir,name),p=resolve(path);
  need(realpathSync(p)===p);
  const s=lstatSync(p);need(s.isFile()&&!s.isSymbolicLink()&&s.nlink===1&&s.size>0&&s.size<=512*1024);
  const fd=openSync(p,'r');
  try{
    const st=fstatSync(fd);need(st.isFile()&&st.dev===s.dev&&st.ino===s.ino&&st.size===s.size&&st.nlink===1);
    const b=Buffer.alloc(s.size);let pos=0;
    while(pos<b.length){const n=readSync(fd,b,pos,b.length-pos,pos);need(n>0);pos+=n;}
    const end=fstatSync(fd);need(end.size===s.size&&end.mtimeMs===st.mtimeMs&&realpathSync(p)===p);
    return {value:JSON.parse(b.toString('utf8')),hash:sha(b)};
  }finally{closeSync(fd);}
}

export function mediaAuthorityFromTicket(session,t,v){
  need(run(t.id)&&t.state?.run_id===t.id&&!v?.leaseHold&&!v?.audition&&v?.id===t.id);
  const rows=t.frames;need(rows.length&&rows.every(f=>f.run_id===t.id));
  const rev=rows.findLast(f=>f.op==='new'||f.op==='revise');
  const sent=rows.findLast(f=>f.op==='dispatch'&&f.payload.part==='builder');
  const recv=rows.findLast(f=>f.op==='recv'&&f.payload.from==='builder');
  need(rev&&sent&&recv&&rev.seq<sent.seq&&sent.seq<recv.seq&&recv.payload.parent_id===sent.payload.message_id&&hex(recv.payload.envelope_sha256));
  const mid=recv.payload.message_id;need(/^m-[\w-]{1,120}$/u.test(mid));
  const env=verifyReceivedEnvelope(t.state,recv,metadata(join(t.dir,'out'),mid+'.json').value);
  need(env.kind==='finding'&&hex(env.origin?.digest)&&env.origin.digest===v.evidence?.digest);
  const root=resolve(t.projectRoot??session.header.cwd);
  // This first release accepts only a workspace-identical project (never a linked or fallback directory).
  need(root===resolve(session.header.cwd)&&realpathSync(root)===root);
  const targetPath=resolve(root,t.target);
  need(env.evidence.filter(x=>x?.uri===targetPath&&hex(x.sha256)&&v.evidence.files.some(f=>f.path===t.target&&f.sha256===x.sha256)).length===1);
  return {sessionId:session.id,ticketId:t.id,projectRoot:root,head:rows.at(-1).hash,revision:rev.hash,deliveredRevision:rev.hash,
    phase:v.phase,target:t.target,deliveryDigest:env.origin.digest,delivery:v.evidence,currentBuilderDispatch:sent.payload.message_id,deliveredByDispatch:recv.payload.parent_id};
}

export function originalMediaTicket(ledger,session,id){
  need(rid(id)&&Array.isArray(session.surface?.nodes));
  const answers=ledger.frames.filter(f=>f.op==='human_choice_answer'&&f.payload.requestId===id);
  if(answers.length!==1)return null;
  const a=answers[0],p=a.payload;
  const q=ledger.frames.filter(f=>f.run_id===a.run_id&&f.seq<a.seq&&f.op==='human_choice_request'&&f.payload.id===id&&f.payload.session===session.id);
  if(!run(a.run_id)||q.length!==1||![1,2].includes(p.selected)||!Number.isSafeInteger(p.seq)||!session.surface.nodes.includes(p.seq))return null;
  const e=session.eventAt(p.seq),m=e?.data;
  if(e?.type!=='user/message'||m?.source?.kind!=='user'||m.source.principal!==undefined||
     !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(m.source.rpcId??'')||m.id!==p.messageId||
     m.content?.length!==1||m.content[0].type!=='text'||m.content[0].text?.trim()!=='云舒选择 '+id+' '+p.selected)return null;
  return a.run_id;
}

export function chatMediaRoute({scope,ticket,roleView,isRootChat,enrolled,requireTasks}){
  return async(engine,agent,p,signal,{ctx,action})=>{
    requireTasks();signal?.throwIfAborted();
    const probe=action==='locate-chat-media',session=agent?.session,inv=ctx?.invocation,r=inv?.request,w=r?.args;
    need((probe||action==='read-chat-media')&&inv?.peer?.principal?.kind==='owner'&&inv?.service==='yunshuUnited'&&
      r?.namespace==='yunshuUnited'&&r?.method==='request'&&w?.action===action&&w.agentId===session?.id&&inv.signal===signal&&
      isRootChat(session)&&enrolled(agent)&&isPlain(p)&&same(p,w.payload)&&rid(p.requestId)&&
      Object.keys(p).sort().join(',')===(probe?'requestId':'mediaBinding,requestId,ticketId')&&(probe||run(p.ticketId)&&hex(p.mediaBinding)));
    const get=()=>{
      signal?.throwIfAborted();
      const root=scope(engine,session),ledger=new LedgerV2(join(root,'ledger-v2.ndjson'),{readOnly:true});
      const id=originalMediaTicket(ledger,session,p.requestId);need(id&&(probe||id===p.ticketId));
      const t=ticket(root,id,ledger);return mediaAuthorityFromTicket(session,t,roleView(t));
    };
    try{
      const a=get(),d=describeTicketMedia(a);need(d&&hex(d.mediaBinding)&&hex(d.sha256));
      const wire={sessionId:session.id,ticketId:d.ticketId,artifactId:d.sha256,revision:d.mediaBinding,mime:d.mime,sha256:d.sha256};
      if(probe)return {binding:wire,phase:a.phase}; // No media read until a person opens the player.
      need(d.mediaBinding===p.mediaBinding);
      const out=await readTicketMedia(get,{ticketId:p.ticketId,mediaBinding:p.mediaBinding});
      signal?.throwIfAborted();need(out.sha256===d.sha256&&out.mime===d.mime&&out.byteLength===d.byteLength);
      return {...wire,byteLength:out.byteLength,base64:out.bytes.toString('base64')};
    }catch{signal?.throwIfAborted();return null;} // Hide filesystem paths and stale versions from the UI.
  };
}
