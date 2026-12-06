// The main-chat adapter owns grants; tool arguments carry only a ticket or an
// opaque outbox ID. The original ledger records intent, claim and settlement.
import { createHash } from 'node:crypto';
import { realpathSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createExternalOutboxLedger } from './external-outbox-ledger.mjs';
import { queueExternalIntent, claimExternalIntent, settleExternalIntent, cancelExternalIntent,
  reconcileExternalIntent, externalAuthorizationBinding, validateAuthorization } from './external-outbox.mjs';
import { isRootChat, choiceRevision } from './human-choice.mjs';
import { userText } from './goal-business.mjs';
import { LedgerV2 } from './task-engine/bin/ledger-v2.mjs';
import { join } from 'node:path';

const need = (ok,code,message) => { if (!ok) throw Object.assign(Error(message),{code}); };
const sha = value => createHash('sha256').update(value).digest('hex');
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const idPattern = /^out-[a-f0-9-]{36}$/u;
const fields = (p,keys) => p && typeof p === 'object' && !Array.isArray(p) && Object.keys(p).every(key=>keys.includes(key));
const text = (value,max) => typeof value==='string'&&value.trim().length>0&&value.length<=max&&!/[\u0000-\u001f\u007f]/u.test(value);
const confirmation = row => '确认外发 ' + row.id + ' ' + row.intent.authorization.binding;
const key = path => process.platform === 'win32' ? path.toLowerCase() : path;

export function createExternalOutboxHost({ctx, engineFor, tasks, authorizeUser, clock=Date.now}) {
  need(typeof engineFor==='function' && typeof authorizeUser==='function','BAD_HOST','发件箱缺少原聊授权入口。');
  const active = new Map();
  function owner(agent) {
    need(isRootChat(agent?.session),'MAIN_USER_REQUIRED','请在原主聊天操作发件箱。');
    need(ctx.get('agents')?.get?.(agent.id)===agent,'LIVE_AGENT_REQUIRED','原主会话已不活跃。');
    need(ctx.get('yunshuControl')?.enabled?.('tasks')!==false,'TASKS_DISABLED','任务台已关闭。');
  }
  async function environment(agent) {
    owner(agent);
    const api=await tasks, engine=engineFor({readOnly:true});
    owner(agent);
    const root=api.scope(engine,agent.session);
    need(realpathSync(root)===resolve(root),'OUTBOX_SCOPE_INVALID','原聊账本目录已改变。');
    return {api,engine,root,db:createExternalOutboxLedger(root)};
  }
  function observe(env,agent,runId) {
    owner(agent);
    const observed=env.api.nativeGoalSnapshot(env.engine,agent,runId);
    need(observed?.runId===runId && observed.reviewed===true && hex(observed.artifactDigest),
      'OUTBOX_DELIVERY_UNVERIFIED','当前原单尚无同版已审成品。');
    const frames=new LedgerV2(join(env.root,'ledger-v2.ndjson'),{readOnly:true}).framesOf(runId);
    const first=frames.find(f=>f.op==='new'),revision=choiceRevision(frames);
    need(first && hex(revision),'OUTBOX_TICKET_INVALID','外发缺少当前原单修订。');
    const projectRoot=resolve(first.payload.panel?.projectRoot??agent.session.header.cwd);
    need(key(realpathSync(projectRoot))===key(projectRoot),'OUTBOX_PROJECT_CHANGED','原单项目目录已变化。');
    return {ticketId:runId,revision,artifactDigest:observed.artifactDigest,projectRoot,
      files:observed.reviewedFiles??[]};
  }
  function stillCurrent(db,basis) {
    need(choiceRevision(db.framesOf(basis.ticketId))===basis.revision,'OUTBOX_STALE','原单修订已变化。');
    for(const file of basis.files)
      need(sha(readFileSync(file.uri))===file.sha256,'OUTBOX_STALE','当前成品内容已变化。');
  }
  function rowFor(env,agent,id) {
    need(idPattern.test(id??''),'OUTBOX_NOT_FOUND','外发标识无效。');
    const row=env.db.read(id);
    need(row && row.intent.authorization.sessionId===agent.session.id,'OUTBOX_NOT_FOUND','原聊没有此发件箱记录。');
    return row;
  }
  function sourceCurrent(agent,source) {
    const current=authorizeUser(agent);
    need(current.sessionId===source.sessionId&&current.messageId===source.messageId&&current.sourceSeq===source.sourceSeq,
      'OUTBOX_USER_TURN_CHANGED','原聊请求已改变，请核对这次外发。');
  }
  function view(row) {
    return {...row,outboxId:row.id,confirmation:row.state==='queued'?confirmation(row):null,
      nextAction:row.state==='queued'?'confirm_in_original_chat':row.state==='unknown'||row.state==='sending'?'reconcile':'status',
      deliveryKind:'text',readByRecipient:null};
  }
  async function preview(agent,p,signal) {
    signal?.throwIfAborted();
    need(fields(p,['action','runId','channel','kind','target','text','expiresAt'])&&p.action==='preview'&&
      ['runId','channel','target','text','expiresAt'].every(key=>Object.hasOwn(p,key))&&
      text(p.runId,160)&&text(p.target,240)&&text(p.text,12000)&&typeof p.expiresAt==='string'&&
      (p.channel==='qq'?['private','group'].includes(p.kind):p.channel==='wechat'&&p.kind===undefined),
      'INTENT_INVALID','外发预览参数不完整或格式无效。');
    const source=authorizeUser(agent),env=await environment(agent),now=clock();
    const basis=observe(env,agent,p.runId),{files,...bound}=basis;
    const expires=Date.parse(p.expiresAt);
    need(Number.isFinite(expires)&&expires>now&&new Date(expires).toISOString()===p.expiresAt,'AUTH_EXPIRED','外发到期时间必须是未来 UTC 时间。');
    const intent={...bound,channel:p.channel,target:p.target,text:p.text,...(p.kind?{kind:p.kind}:{})};
    const binding=externalAuthorizationBinding(intent);
    const auth={id:'auth-'+sha(agent.session.id+'\0'+binding+'\0'+p.expiresAt),sessionId:agent.session.id,
      scope:basis.projectRoot,expiresAt:p.expiresAt,binding};
    const result=env.db.transact((store,db)=>{
      sourceCurrent(agent,source);
      stillCurrent(db,basis);
      // Inject the source into the first queue write so a crash cannot leave a
      // durable queued row without the exact confirmation event it requires.
      const queueStore={list:()=>store.list(),read:id=>store.read(id),
        write:row=>store.write({...row,previewSource:source,confirmationSource:null})};
      return queueExternalIntent(queueStore,{...intent,authorization:auth},now);
    });
    return {...view(result.row),replayed:result.replayed};
  }
  async function send(agent,p,signal) {
    signal?.throwIfAborted();
    need(fields(p,['action','outboxId'])&&p.action==='send'&&Object.hasOwn(p,'outboxId'),'INTENT_INVALID','发送只接受原外发标识。');
    const source=authorizeUser(agent),env=await environment(agent),previous=rowFor(env,agent,p.outboxId);
    if(previous.state!=='queued')return {...view(previous),replayed:true};
    const content=agent.session.eventAt(source.sourceSeq)?.data?.content;
    need(source.messageId!==previous.previewSource?.messageId && userText(content)===confirmation(previous),
      'OUTBOX_CONFIRMATION_REQUIRED','请在原聊确认此版本、正文和收件目标后再发送。');
    const basis=observe(env,agent,previous.intent.ticketId);
    need(basis.revision===previous.intent.revision && basis.artifactDigest===previous.intent.artifactDigest &&
      basis.projectRoot===previous.intent.projectRoot,'OUTBOX_STALE','外发预览已过期，请核对当前原单。');
    const control=ctx.get('yunshuControl');
    need(typeof control?.dispatchExternalClaim==='function' && control.externalAvailability?.()[previous.intent.channel]===true,
      'OUTBOX_SENDER_UNAVAILABLE','对应渠道未连接，外发仍未领取。');
    const claimed=env.db.transact((store,db)=>{
      sourceCurrent(agent,source);
      stillCurrent(db,basis);
      const row=store.read(previous.id);
      if(row.state!=='queued')return null;
      store.write({...row,confirmationSource:source});
      return claimExternalIntent(store,row.id,clock());
    });
    if(!claimed)return {...view(rowFor(env,agent,previous.id)),replayed:true};
    const token={};active.set(env.root+'\0'+claimed.id,token);
    const live=()=>{
      signal?.throwIfAborted();owner(agent);sourceCurrent(agent,source);
      validateAuthorization(claimed.intent.authorization,clock());
      const row=env.db.read(claimed.id);
      need(active.get(env.root+'\0'+claimed.id)===token&&row?.state==='sending'&&
        row.intent.authorization.binding===claimed.intent.authorization.binding,'OUTBOX_STALE','外发领取已失效。');
      stillCurrent(new LedgerV2(join(env.root,'ledger-v2.ndjson'),{readOnly:true}),basis);
      return true;
    };
    let outcome={status:'unknown'},bridge;
    try {
      // The bridge invokes live immediately before its first possible effect.
      bridge=await control.dispatchExternalClaim({...claimed.intent,agent,signal},live);
      let receipt;try{receipt=JSON.parse(bridge?.summary??'');}catch{}
      const receiptId=receipt?.message_id??receipt?.data?.message_id;
      if((receipt?.ok===true||receipt?.status==='ok'||receipt?.retcode===0)&&
        (typeof receiptId==='string'&&receiptId.length>0||Number.isSafeInteger(receiptId)))
        outcome={status:'succeeded',platformReceiptId:String(receiptId)};
      else if(receipt?.status==='failed'&&Number.isInteger(receipt.retcode)&&receipt.retcode!==0)
        outcome={status:'failed',code:'PLATFORM_REJECTED_'+receipt.retcode};
    } catch (error) {
      // Once claimed, cancellation/timeout cannot prove that the platform did
      // not receive the original request. Preserve its ID for reconciliation.
      bridge={errorCode:error?.code??'BRIDGE_RESULT_UNKNOWN'};
    } finally {active.delete(env.root+'\0'+claimed.id);}
    let settled;
    try {
      settled=env.db.transact(store=>settleExternalIntent(store,claimed.id,outcome,clock()));
    } catch (settlementError) {
      // A commit error cannot undo a platform effect. Read back the same ID:
      // a completed commit stays complete; a durable claim stays frozen for
      // reconciliation. Preserve the observed receipt even if the ledger is
      // currently unreadable, and never retry a possibly committed mutation.
      let current=claimed;
      try { current=env.db.read(claimed.id)??claimed; } catch {}
      if(['succeeded','failed'].includes(current.state))return {...view(current),bridge};
      return {...view(current),resultKnown:false,bridge,
        settlement:{status:'unknown',errorCode:settlementError?.code??'SETTLEMENT_UNKNOWN'}};
    }
    return {...view(settled),bridge};
  }
  async function status(agent,p,signal) {
    signal?.throwIfAborted();need(fields(p,['action','outboxId']),'INTENT_INVALID','查询只接受原外发标识。');
    need(p.action==='status'&&Object.hasOwn(p,'outboxId'),'INTENT_INVALID','查询只接受原外发标识。');
    const env=await environment(agent),row=rowFor(env,agent,p.outboxId);
    if(row.state==='sending'&&!active.has(env.root+'\0'+row.id))return {...view(row),nextAction:'reconcile',resultKnown:false};
    return view(row);
  }
  async function cancel(agent,p,signal) {
    signal?.throwIfAborted();need(fields(p,['action','outboxId'])&&p.action==='cancel'&&Object.hasOwn(p,'outboxId'),'INTENT_INVALID','取消只接受原外发标识。');
    const source=authorizeUser(agent),env=await environment(agent),row=rowFor(env,agent,p.outboxId);
    return view(env.db.transact(store=>{sourceCurrent(agent,source);return cancelExternalIntent(store,row.id,clock());}));
  }
  // Internal platform adapter only; never a model or panel action accepting a
  // caller-supplied success. A missing lookup result preserves uncertainty.
  async function reconcileFromHost(agent,id,lookup,signal) {
    signal?.throwIfAborted();
    need(typeof lookup==='function','PLATFORM_LOOKUP_REQUIRED','缺少平台原操作对账器。');
    const env=await environment(agent),row=rowFor(env,agent,id);
    need(!active.has(env.root+'\0'+id),'OUTBOX_IN_FLIGHT','原发送仍在途。');
    signal?.throwIfAborted();
    const result=await lookup(row,signal);
    signal?.throwIfAborted();
    return env.db.transact(store=>{
      if(store.read(id).state==='sending')settleExternalIntent(store,id,{status:'unknown'},clock());
      return reconcileExternalIntent(store,id,result,clock());
    });
  }
  return {preview,send,status,cancel,reconcileFromHost};
}
