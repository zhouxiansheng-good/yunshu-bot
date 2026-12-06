import {DatabaseSync} from 'node:sqlite';
import {mkdir} from 'node:fs/promises';
import {dirname,isAbsolute} from 'node:path';
import {createHash} from 'node:crypto';

// M0/M1 only. Neither this store nor its tool starts an executor, deploys a
// patch, reads a requested path, or claims that an approved proposal is repaired.
// inventory is a trusted host adapter over a fixed allowlist, never model input.
const plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&[Object.prototype,null].includes(Object.getPrototypeOf(v));
const canonical=v=>Array.isArray(v)?'['+v.map(canonical).join(',')+']':plain(v)?'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}':JSON.stringify(v);
const hash=v=>createHash('sha256').update(canonical(v)).digest('hex');
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/u.test(v);
const integer=v=>Number.isSafeInteger(v)&&v>=0;
const sqliteBusy=error=>Number.isInteger(error?.errcode)&&(error.errcode&255)===5;
const copy=v=>structuredClone(v);
const id=(v,prefix)=>typeof v==='string'&&new RegExp('^'+prefix+'-[a-f0-9]{64}$','u').test(v);
const phases=new Set(['startup','planning','executing','reviewing','installing','loading','runtime','unknown']);
const components=new Set(['host','task','claude','codex','installation','plugin','channel','goal','memory']);
const codes=new Set(['EINVAL','EACCES','EPERM','ENOENT','ECONNREFUSED','ECONNRESET','ETIMEDOUT','ENOTFOUND','EADDRINUSE',
  'MODULE_NOT_FOUND','ERR_MODULE_NOT_FOUND','ABORT_ERR','AUTHENTICATION_FAILED','RATE_LIMITED','BUDGET_EXHAUSTED',
  'INVALID_RECEIPT','SOURCE_DRIFT','USAGE_UNKNOWN','OTHER_ERROR','MEMORY_INDEX_RECOVERED','MEMORY_INDEX_RECOVERY_FAILED']);
export class MaintenanceError extends Error {
  constructor(code,message){super(message);this.name='MaintenanceError';this.code=code;}
}
const need=(condition,code,message)=>{if(!condition)throw new MaintenanceError(code,message);};
function shape(value,allowed,required=allowed){
  need(plain(value)&&Object.keys(value).every(key=>allowed.includes(key))&&required.every(key=>Object.hasOwn(value,key)),
    'INVALID_INPUT','自维护参数含缺失或未允许的字段。');
}
const bounded=(v,max)=>typeof v==='string'&&v.trim().length>0&&v.length<=max&&!/[\x00-\x1f\x7f]/u.test(v);
const scopePath=v=>bounded(v,400)&&/^[a-zA-Z0-9_@][a-zA-Z0-9_@./-]*$/u.test(v)&&v.split('/').every(p=>p&&!p.startsWith('.'));
function safeText(value,max){
  need(typeof value==='string'&&value.trim()&&value.length<=max,'INVALID_INPUT','提案说明为空或过长。');
  return value.replace(/Bearer\s+\S+/giu,'[redacted]')
    .replace(/\bsk-[\w-]{8,}/giu,'[redacted]')
    .replace(/(?:api[_ -]?key|token|password|secret|密钥|密码|令牌)\s*[:=：]\s*[^\s,，;；]+/giu,'[redacted]')
    .replace(/https?:\/\/[^\s)）]+/giu,'[redacted-url]')
    .replace(/[a-z]:[\\/][^\s,，;；)）]+|\\\\[^\s,，;；)）]+/giu,'[redacted-path]')
    .replace(/(^|[\s(（])\/(?:[^\s,，;；)）]+\/)*[^\s,，;；)）]+/gu,'$1[redacted-path]')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/giu,'[redacted-contact]')
    .replace(/\b1[3-9]\d{9}\b/gu,'[redacted-contact]').replace(/[\x00-\x1f\x7f]/gu,' ').trim();
}
function notes(value){
  need(Array.isArray(value)&&value.length>0&&value.length<=12,'INVALID_INPUT','验证和回退各需 1 到 12 条说明。');
  return value.map(item=>safeText(item,600));
}
function inventoryOf(value,allowEmpty=false){
  need(Array.isArray(value)&&(allowEmpty||value.length>0)&&value.length<=128,'INVALID_INVENTORY','宿主维护文件清单不可用。');
  const paths=new Set();
  const result=value.map(item=>{
    shape(item,['path','sha256']);
    need(scopePath(item.path)&&hex(item.sha256)&&!paths.has(item.path),'INVALID_INVENTORY','宿主维护文件清单无效。');
    paths.add(item.path);return {path:item.path,sha256:item.sha256};
  });
  return result.sort((a,b)=>a.path.localeCompare(b.path));
}
function userReference(value){
  // Desktop owner clicks are their own authority. Never disguise a panel
  // confirmation as a user/message event or accept its reference from a model.
  if(value?.kind==='owner-panel'){
    shape(value,['kind','sessionId','receiptId','operation','proposalId','proposalDigest','expectedRevision','presentationDigest','confirmedAt']);
    need(bounded(value.sessionId,160)&&bounded(value.receiptId,160)&&
      ['approve','reject','revoke'].includes(value.operation)&&id(value.proposalId,'proposal')&&
      hex(value.proposalDigest)&&integer(value.expectedRevision)&&value.expectedRevision>=1&&
      hex(value.presentationDigest)&&integer(value.confirmedAt),
      'USER_REQUIRED','维护审批需要绑定具体提案和完整展示内容的桌面确认回执。');
    return copy(value);
  }
  shape(value,['sessionId','messageId','sourceSeq','presentationMessageId','presentationSeq']);
  need(bounded(value.sessionId,160)&&bounded(value.messageId,160)&&integer(value.sourceSeq)&&
    (value.presentationMessageId===null||bounded(value.presentationMessageId,160))&&
    (value.presentationSeq===null||integer(value.presentationSeq))&&
    (value.presentationSeq===null)===(value.presentationMessageId===null)&&
    (value.presentationSeq===null||value.presentationSeq<value.sourceSeq),
    'USER_REQUIRED','维护审批需要宿主核对的本轮真人用户事件引用。');
  return copy(value);
}
const diagnosisBody=d=>({component:d.component,phase:d.phase,code:d.code,runId:d.runId,nativeSessionId:d.nativeSessionId,
  ...(d.reason!==undefined?{reason:d.reason}:{}),baseHashes:d.baseHashes});
const proposalBody=p=>({diagnosisId:p.diagnosisId,baseHashes:p.baseHashes,scopePaths:p.scopePaths,changeSummary:p.changeSummary,
  validation:p.validation,rollback:p.rollback,deployIncluded:p.deployIncluded});
const empty=()=>({schema:1,revision:0,diagnoses:[],proposals:[]});
function validateState(state){
  shape(state,['schema','revision','diagnoses','proposals']);
  need(state.schema===1&&integer(state.revision)&&Array.isArray(state.diagnoses)&&state.diagnoses.length<=200&&
    Array.isArray(state.proposals)&&state.proposals.length<=200,'CORRUPT_STORE','自维护记录无效，已停止写入。');
  const diagnoses=new Set(),proposals=new Set();
  for(const d of state.diagnoses){
    shape(d,['id','revision','component','phase','code','runId','nativeSessionId','reason','baseHashes','firstSeenAt','lastSeenAt','count'],
      ['id','revision','component','phase','code','runId','nativeSessionId','baseHashes','firstSeenAt','lastSeenAt','count']);
    need(id(d.id,'diagnosis')&&d.id==='diagnosis-'+hash(diagnosisBody(d))&&!diagnoses.has(d.id)&&d.revision===1&&
      components.has(d.component)&&phases.has(d.phase)&&codes.has(d.code)&&integer(d.firstSeenAt)&&integer(d.lastSeenAt)&&
      integer(d.count)&&d.count>0&&(d.reason===undefined||typeof d.reason==='string'&&d.reason.length<=2000),
      'CORRUPT_STORE','诊断记录无效。');
    inventoryOf(d.baseHashes,true);diagnoses.add(d.id);
  }
  for(const p of state.proposals){
    shape(p,['id','diagnosisId','baseHashes','scopePaths','changeSummary','validation','rollback','deployIncluded',
      'proposalDigest','revision','status','createdAt','history']);
    need(id(p.id,'proposal')&&p.id==='proposal-'+p.proposalDigest&&hex(p.proposalDigest)&&hash(proposalBody(p))===p.proposalDigest&&
      !proposals.has(p.id)&&diagnoses.has(p.diagnosisId)&&integer(p.createdAt)&&Array.isArray(p.history)&&p.history.length<=100&&
      p.revision===p.history.length+1&&['proposed','approved','rejected','revoked'].includes(p.status),
      'CORRUPT_STORE','提案记录无效。');
    const d=state.diagnoses.find(row=>row.id===p.diagnosisId),base=inventoryOf(p.baseHashes);
    need(Array.isArray(p.scopePaths)&&p.scopePaths.length>0&&p.scopePaths.length===base.length&&
      p.scopePaths.every((path,index)=>path===base[index].path&&d.baseHashes.some(item=>item.path===path&&item.sha256===base[index].sha256))&&
      safeText(p.changeSummary,1200)===p.changeSummary&&canonical(notes(p.validation))===canonical(p.validation)&&
      canonical(notes(p.rollback))===canonical(p.rollback)&&typeof p.deployIncluded==='boolean','CORRUPT_STORE','提案基线或说明无效。');
    let previous=null,status='proposed';
    for(let index=0;index<p.history.length;index++){
      const h=p.history[index];shape(h,['action','expectedRevision','proposalDigest','userRef','at','previousDigest','digest']);
      const {digest,...body}=h;
      need(['approve','reject','revoke'].includes(h.action)&&h.expectedRevision===index+1&&h.proposalDigest===p.proposalDigest&&
        h.previousDigest===previous&&hex(digest)&&hash(body)===digest&&integer(h.at),'CORRUPT_STORE','审批历史无效。');
      userReference(h.userRef);status={approve:'approved',reject:'rejected',revoke:'revoked'}[h.action];previous=digest;
    }
    need(status===p.status,'CORRUPT_STORE','审批状态与历史不符。');proposals.add(p.id);
  }
  return state;
}
function viewProposal(p){
  const result=copy(p);
  result.presentation=['自维护提案 '+p.id,'范围：'+p.scopePaths.join('、'),'变更：'+p.changeSummary,
    '验证：'+p.validation.join('；'),'回退：'+p.rollback.join('；'),'部署：'+(p.deployIncluded?'包含':'不包含'),
    '批准后由宿主已登记的修复器执行；未登记修复器时返回具体缺口。'].join('\n');
  return result;
}
function envelope(state,result,mode={}){return {stage:mode.executionEnabled?'M2/M3':'M0/M1',executionEnabled:mode.executionEnabled===true,repairing:false,revision:state.revision,...result};}

export class MaintenanceStore {
  constructor({file,inventory,clock=Date.now}){
    need(typeof file==='string'&&isAbsolute(file)&&typeof inventory==='function'&&typeof clock==='function',
      'INVALID_CONFIG','自维护服务需要宿主固定存储和文件清单。');
    this.file=file;this.inventory=inventory;this.clock=clock;this.closed=false;this.pending=new Set();this.lifetime=new AbortController();this.executionEnabled=false;
  }
  setExecutionMode(enabled){this.executionEnabled=enabled===true;}
  async close(){this.closed=true;this.lifetime.abort();await Promise.allSettled([...this.pending]);}
  tracked(work){
    const task=Promise.resolve().then(()=>{need(!this.closed,'CLOSED','自维护记录服务已关闭。');return work();});
    this.pending.add(task);task.finally(()=>this.pending.delete(task)).catch(()=>{});return task;
  }
  async snapshot(signal){
    const combined=signal?AbortSignal.any([signal,this.lifetime.signal]):this.lifetime.signal;
    combined.throwIfAborted();
    try{return inventoryOf(await this.inventory({signal:combined}));}
    catch(error){if(combined.aborted)throw combined.reason; if(error instanceof MaintenanceError)throw error;
      throw new MaintenanceError('INVENTORY_UNAVAILABLE','宿主维护文件基线暂不可核对。');}
  }
  async transaction(work,signal){
    need(!this.closed,'CLOSED','自维护记录服务已关闭。');signal?.throwIfAborted();
    await mkdir(dirname(this.file),{recursive:true});
    let db,acquired=false;
    try{
      db=new DatabaseSync(this.file);db.exec('PRAGMA busy_timeout=0');
      for(let attempt=0;attempt<80;attempt++){
        signal?.throwIfAborted();need(!this.closed,'CLOSED','自维护记录服务已关闭。');
        try{db.exec('BEGIN IMMEDIATE');acquired=true;break;}
        catch(error){if(!sqliteBusy(error))throw error;await new Promise(resolve=>setTimeout(resolve,15));}
      }
      need(acquired,'STORE_BUSY','自维护记录正忙，请稍后重试。');
      db.exec('CREATE TABLE IF NOT EXISTS maintenance_state (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL)');
      const row=db.prepare('SELECT body FROM maintenance_state WHERE id=1').get();
      need(!row||Buffer.byteLength(row.body)<=2*1024*1024,'CORRUPT_STORE','自维护记录过大，已停止写入。');
      const state=validateState(row?JSON.parse(row.body):empty());
      const {changed=false,value}=await work(state);
      signal?.throwIfAborted();need(!this.closed,'CLOSED','自维护记录服务已关闭。');
      if(changed){state.revision++;validateState(state);const body=JSON.stringify(state);
        need(Buffer.byteLength(body)<=2*1024*1024,'STORE_FULL','自维护记录已满，请整理历史记录。');
        db.prepare('INSERT INTO maintenance_state(id,body) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(body);}
      // Opening another process can briefly retain a read lock even after our
      // BEGIN IMMEDIATE succeeded. COMMIT may be retried in the same transaction.
      let committed=false;
      for(let attempt=0;attempt<80;attempt++){
        signal?.throwIfAborted();need(!this.closed,'CLOSED','自维护记录服务已关闭。');
        try{db.exec('COMMIT');committed=true;acquired=false;break;}
        catch(error){if(!sqliteBusy(error))throw error;await new Promise(resolve=>setTimeout(resolve,15));}
      }
      need(committed,'STORE_BUSY','自维护记录提交正忙，请稍后重试。');return envelope(state,value,{executionEnabled:this.executionEnabled});
    }catch(error){
      if(signal?.aborted)throw signal.reason;
      if(error instanceof MaintenanceError)throw error;
      throw new MaintenanceError('STORE_FAILED','自维护记录未完成，原有记录保留。');
    }finally{if(acquired)try{db.exec('ROLLBACK');}catch{}db?.close();}
  }
  observeDiagnostic(input,options){return this.tracked(()=>this.observe(input,options));}
  async observe(input,{signal}={}){
    shape(input,['component','phase','code','runId','nativeSessionId','reason'],['component','phase','code']);
    need(components.has(input.component)&&phases.has(input.phase),'INVALID_INPUT','诊断来源或阶段无效。');
    need(input.reason===undefined||typeof input.reason==='string'&&input.reason.length<=2000,'INVALID_INPUT','诊断原始原因过长。');
    const native=typeof input.code==='string'?input.code.toUpperCase():'';
    const runId=input.runId??null,nativeSessionId=input.nativeSessionId??null;
    need(runId===null||typeof runId==='string'&&/^r-[a-zA-Z0-9-]{1,120}$/u.test(runId),'INVALID_INPUT','诊断工单编号无效。');
    need(nativeSessionId===null||typeof nativeSessionId==='string'&&/^[a-f0-9-]{16,80}$/iu.test(nativeSessionId),'INVALID_INPUT','原生会话编号无效。');
    let baseHashes;
    try{baseHashes=await this.snapshot(signal);}catch(error){if(signal?.aborted)throw signal.reason;baseHashes=[];}
    // Keep the safe native error even when the host cannot hash its allowlist.
    // An empty baseline cannot produce or approve a repair proposal.
    const body={component:input.component,phase:input.phase,code:codes.has(native)?native:'OTHER_ERROR',runId,nativeSessionId,
      ...(input.reason!==undefined?{reason:input.reason}:{}),baseHashes},diagnosisId='diagnosis-'+hash(body);
    return this.transaction(state=>{
      const at=this.clock();need(integer(at),'INVALID_CLOCK','诊断时间无效。');
      let d=state.diagnoses.find(row=>row.id===diagnosisId);
      if(d){d.count++;d.lastSeenAt=at;}else{
        need(state.diagnoses.length<200,'STORE_FULL','诊断记录已满。');
        d={id:diagnosisId,revision:1,...body,firstSeenAt:at,lastSeenAt:at,count:1};state.diagnoses.push(d);
      }
      return {changed:true,value:{diagnosis:copy(d),duplicate:d.count>1}};
    },signal);
  }
  manage(args,options){return this.tracked(()=>this.request(args,options));}
  async request(args,{userRef,signal}={}){
    const fields={list:['limit'],inspect:['proposalId','diagnosisId'],check:['proposalId'],
      propose:['diagnosisId','expectedRevision','scopePaths','changeSummary','validation','rollback','deployIncluded'],
      approve:['proposalId','expectedRevision','proposalDigest'],reject:['proposalId','expectedRevision','proposalDigest'],
      revoke:['proposalId','expectedRevision','proposalDigest']};
    need(plain(args)&&Object.hasOwn(fields,args.action),'INVALID_INPUT','未知自维护操作。');
    const action=args.action;shape(args,['action',...fields[action]],['action']);
    if(action==='list'){
      const limit=args.limit??20;need(integer(limit)&&limit>=1&&limit<=100,'INVALID_INPUT','列表数量必须在 1 到 100 之间。');
      return this.transaction(state=>({value:{diagnoses:copy(state.diagnoses.slice(-limit).reverse()),
        proposals:state.proposals.slice(-limit).reverse().map(viewProposal)}}),signal);
    }
    if(action==='inspect'){
      need(id(args.proposalId,'proposal')!==id(args.diagnosisId,'diagnosis'),'INVALID_INPUT','每次只查询一个诊断或提案。');
      return this.transaction(state=>{
        if(args.proposalId){const p=state.proposals.find(row=>row.id===args.proposalId);need(p,'NOT_FOUND','未找到这份提案。');return {value:{proposal:viewProposal(p)}};}
        const d=state.diagnoses.find(row=>row.id===args.diagnosisId);need(d,'NOT_FOUND','未找到这份诊断。');return {value:{diagnosis:copy(d)}};
      },signal);
    }
    if(action==='check'){
      need(id(args.proposalId,'proposal'),'INVALID_INPUT','请指定准确提案。');
      return this.transaction(async state=>{
        const p=state.proposals.find(row=>row.id===args.proposalId);need(p,'NOT_FOUND','未找到这份提案。');
        const current=await this.snapshot(signal),matches=p.baseHashes.every(base=>current.some(row=>row.path===base.path&&row.sha256===base.sha256));
        return {value:{proposal:viewProposal(p),approvalValid:p.status==='approved'&&matches,baseMatches:matches,
          reason:p.status!=='approved'?'NOT_APPROVED':matches?'APPROVAL_CURRENT':'BASE_CHANGED'}};
      },signal);
    }
    const reference=userReference(userRef);
    if(reference.kind==='owner-panel')need(reference.operation===action&&reference.proposalId===args.proposalId&&
      reference.proposalDigest===args.proposalDigest&&reference.expectedRevision===args.expectedRevision&&
      Math.abs(this.clock()-reference.confirmedAt)<=5*60*1000,
      'USER_REQUIRED','桌面确认与本次维护操作不一致或已过期，请重新查看提案。');
    need(integer(args.expectedRevision)&&args.expectedRevision>=1,'INVALID_INPUT','请先查询当前资源 revision。');
    if(action==='propose'){
      need(id(args.diagnosisId,'diagnosis')&&Array.isArray(args.scopePaths)&&args.scopePaths.length>0&&args.scopePaths.length<=128&&
        args.scopePaths.every(scopePath)&&new Set(args.scopePaths).size===args.scopePaths.length&&typeof args.deployIncluded==='boolean',
        'INVALID_INPUT','提案范围或部署说明无效。');
      const changeSummary=safeText(args.changeSummary,1200),validation=notes(args.validation),rollback=notes(args.rollback),scopePaths=[...args.scopePaths].sort((a,b)=>a.localeCompare(b));
      return this.transaction(state=>{
        const d=state.diagnoses.find(row=>row.id===args.diagnosisId);need(d,'NOT_FOUND','未找到这份诊断。');
        need(d.revision===args.expectedRevision,'REVISION_CONFLICT','诊断 revision 已变更，请重新查看。');
        const baseHashes=scopePaths.map(path=>{const base=d.baseHashes.find(row=>row.path===path);need(base,'SCOPE_DENIED','提案只能选择宿主诊断清单内的文件。');return copy(base);});
        const body={diagnosisId:d.id,baseHashes,scopePaths,changeSummary,validation,rollback,deployIncluded:args.deployIncluded},proposalDigest=hash(body),proposalId='proposal-'+proposalDigest;
        let p=state.proposals.find(row=>row.id===proposalId);
        if(p)return {value:{proposal:viewProposal(p),unchanged:true}};
        need(state.proposals.length<200,'STORE_FULL','提案记录已满。');
        p={id:proposalId,...body,proposalDigest,revision:1,status:'proposed',createdAt:this.clock(),history:[]};state.proposals.push(p);
        return {changed:true,value:{proposal:viewProposal(p),unchanged:false}};
      },signal);
    }
    need(id(args.proposalId,'proposal')&&hex(args.proposalDigest),'INVALID_INPUT','审批需要准确提案与摘要。');
    return this.transaction(async state=>{
      const p=state.proposals.find(row=>row.id===args.proposalId);need(p,'NOT_FOUND','未找到这份提案。');
      need(p.proposalDigest===args.proposalDigest,'DIGEST_CONFLICT','提案内容已变更，请重新查看。');
      if(reference.kind==='owner-panel')need(reference.presentationDigest===hash(viewProposal(p).presentation),
        'DIGEST_CONFLICT','桌面展示的提案内容已变化，请重新查看。');
      const last=p.history.at(-1),duplicate=last?.action===action&&last.expectedRevision===args.expectedRevision&&
        canonical(last.userRef)===canonical(reference);
      need(duplicate||p.revision===args.expectedRevision,'REVISION_CONFLICT','提案 revision 已变更，请重新查看。');
      if(action==='approve'){
        const current=await this.snapshot(signal);
        need(p.baseHashes.every(base=>current.some(row=>row.path===base.path&&row.sha256===base.sha256)),
          'BASE_CHANGED','维护文件基线已变化，请重新诊断并展示新提案。');
      }
      if(duplicate)return {value:{proposal:viewProposal(p),unchanged:true}};
      need(p.history.length<100,'STORE_FULL','此提案的审批历史已满。');
      const entry={action,expectedRevision:args.expectedRevision,proposalDigest:p.proposalDigest,userRef:reference,
        at:this.clock(),previousDigest:last?.digest??null};
      p.history.push({...entry,digest:hash(entry)});p.revision++;p.status={approve:'approved',reject:'rejected',revoke:'revoked'}[action];
      return {changed:true,value:{proposal:viewProposal(p),unchanged:false}};
    },signal);
  }
}
