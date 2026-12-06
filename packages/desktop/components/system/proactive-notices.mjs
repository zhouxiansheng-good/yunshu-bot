import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const liveInstances = new Set();
const statuses = new Set(['queued','deferred','in_flight','accepted','unknown','viewed','superseded']);
const own = (value,key) => Object.hasOwn(value,key);
const line = (value,max) => Array.from(typeof value==='string'?value.replace(/\s+/gu,' ').trim():'').slice(0,max).join('');
const keyOf = item => JSON.stringify([item.sessionId,item.ticketId]);
const signature = item => JSON.stringify([item.tone,item.stage,item.tone==='waiting'?item.detail:'']);
const digest = value => createHash('sha256').update(value).digest('hex').slice(0,32);
const alive = pid => {
  if (!Number.isInteger(pid) || pid<1) return false;
  try { process.kill(pid,0); return true; } catch(error) { return error.code!=='ESRCH'; }
};
const emptyState = () => ({version:1,revision:0,initialized:false,policy:{paused:false,dndUntil:0},observed:{},events:[],lastAttempt:0});

// Only the already privacy-filtered PetLink projection crosses this boundary.
// Arbitrary task fields, prompts, source objects and credentials are never copied.
function projection(input) {
  if (!input || typeof input!=='object' || Array.isArray(input)) throw Error('提醒条目格式无效。');
  const sessionId=line(input.sessionId,160), ticketId=line(input.ticketId,160);
  if (!sessionId || sessionId!==input.sessionId || !ticketId || ticketId!==input.ticketId ||
      !['quiet','working','waiting','done'].includes(input.tone)) throw Error('提醒条目标识无效。');
  return {sessionId,ticketId,title:line(input.title,58)||'云舒工单',stage:line(input.stage,100),
    detail:line(input.detail,130),tone:input.tone};
}

function plain(value,keys) {
  if (!value || typeof value!=='object' || Array.isArray(value) ||
      Object.keys(value).some(key=>!keys.includes(key))) throw Error('提醒操作参数无效。');
}

function compact(state) {
  // Keep every unresolved event. Only old terminal history can be discarded.
  const removable=state.events.filter(event=>event.status==='viewed'||event.status==='superseded');
  const remove=new Set(removable.slice(0,Math.max(0,state.events.length-500)).map(event=>event.id));
  state.events=state.events.filter(event=>!remove.has(event.id));
  if(state.events.length>2000) throw Error('提醒记录已满，请先查看并确认已有提醒。');
}

const nonnegative = value => typeof value==='number' && Number.isFinite(value) && value>=0;
const noticeId = value => typeof value==='string' && /^pn-[a-f0-9]{32}$/u.test(value);
function validItem(value) {
  try {
    const normalized=projection(value),keys=Object.keys(normalized);
    return Object.keys(value).length===keys.length && keys.every(key=>own(value,key)&&value[key]===normalized[key]);
  } catch { return false; }
}
function validObserved(key,value) {
  try {
    const ids=JSON.parse(key),sig=JSON.parse(value.signature);
    return Array.isArray(ids) && ids.length===2 && JSON.stringify(ids)===key &&
      ids.every(id=>typeof id==='string'&&id.length>0&&line(id,160)===id) &&
      Number.isSafeInteger(value.epoch) && value.epoch>0 && Array.isArray(sig) && sig.length===3 &&
      ['quiet','working','waiting','done'].includes(sig[0]) && line(sig[1],100)===sig[1] &&
      line(sig[2],130)===sig[2] && (sig[0]==='waiting'||sig[2]==='') &&
      (value.sourceAt===null||nonnegative(value.sourceAt)) && validItem(value.item) &&
      keyOf(value.item)===key && signature(value.item)===value.signature;
  } catch { return false; }
}
function validEvent(event) {
  if(!event || !noticeId(event.id) || !statuses.has(event.status) || !validItem(event.item) ||
      event.key!==keyOf(event.item) || !Number.isInteger(event.attempts) || event.attempts<0 || event.attempts>3 ||
      !(event.retryAt===null||nonnegative(event.retryAt)) || !nonnegative(event.createdAt) || !nonnegative(event.updatedAt) ||
      (own(event,'previousStatus')&&!statuses.has(event.previousStatus)) ||
      (own(event,'supersededBy')&&!noticeId(event.supersededBy))) return false;
  if(event.status==='in_flight') {
    if(!event.owner || !Number.isInteger(event.owner.pid) || event.owner.pid<1 ||
        typeof event.owner.instanceId!=='string' || !/^[a-f0-9-]{36}$/u.test(event.owner.instanceId) ||
        Object.keys(event.owner).some(key=>!['pid','instanceId'].includes(key))) return false;
  } else if(own(event,'owner')) return false;
  if(event.status==='queued') return event.attempts===0 && nonnegative(event.retryAt);
  if(event.status==='deferred') return event.attempts>=1 &&
    (event.attempts===3?event.retryAt===null:nonnegative(event.retryAt));
  if(event.status==='accepted') return event.attempts>=1 && event.retryAt===null;
  if(event.status==='in_flight'||event.status==='unknown') return event.attempts>=1;
  if(event.status==='viewed') return event.retryAt===null;
  return true;
}

function validateState(state) {
  if(!state || state.version!==1 || !Number.isSafeInteger(state.revision) || state.revision<0 ||
      typeof state.initialized!=='boolean' || !state.policy || typeof state.policy.paused!=='boolean' ||
      Object.keys(state.policy).some(key=>!['paused','dndUntil'].includes(key)) ||
      !nonnegative(state.policy.dndUntil) || !nonnegative(state.lastAttempt) ||
      !state.observed || typeof state.observed!=='object' || Array.isArray(state.observed) ||
      Object.keys(state.observed).length>1000 || Object.entries(state.observed).some(([key,value])=>!validObserved(key,value)) ||
      !Array.isArray(state.events) || state.events.length>2000 ||
      state.events.some(event=>!validEvent(event)) || new Set(state.events.map(event=>event.id)).size!==state.events.length ||
      (!state.initialized && (state.events.length||Object.keys(state.observed).length)))
    throw Error('提醒存储格式无效，已停止写入。');
  const active=new Set();
  for(const event of state.events) if(event.status!=='viewed'&&event.status!=='superseded') {
    if(active.has(event.key)||state.observed[event.key]?.signature!==signature(event.item))
      throw Error('提醒存储状态冲突，已停止写入。');
    active.add(event.key);
  }
  return state;
}

function freshness(options) {
  plain(options,['isCurrent']);
  if(options.isCurrent!==undefined && typeof options.isCurrent!=='function') throw Error('提醒观察守卫无效。');
  return ()=>options.isCurrent===undefined||options.isCurrent()===true;
}

/** A local notification ledger, never a task runner or a memory writer. */
export class ProactiveNotices {
  constructor({file,clock=Date.now}) {
    if(typeof file!=='string'||!path.isAbsolute(file)) throw Error('提醒存储必须使用固定绝对路径。');
    this.file=path.resolve(file); this.clock=clock; this.startedAt=clock();
    this.instanceId=randomUUID(); this.closed=false; this.seenKeys=new Set();
    liveInstances.add(this.instanceId);
  }

  async locked(operation) {
    if(this.closed) throw Error('提醒服务已关闭。');
    await fs.mkdir(path.dirname(this.file),{recursive:true});
    // SQLite owns the cross-process lock. The OS releases it after a crash;
    // deleting a supposedly stale lock file cannot safely provide that guarantee.
    const mutex=new DatabaseSync(this.file+'.mutex.sqlite');
    let acquired=false;
    try {
      mutex.exec('PRAGMA busy_timeout=0');
      for(let attempt=0;attempt<80;attempt++) {
        try {mutex.exec('BEGIN IMMEDIATE');acquired=true;break;}
        catch(error) {
          if(error.errcode!==5)throw error;
          // Yield so the transaction holder can finish its asynchronous file I/O.
          await new Promise(resolve=>setTimeout(resolve,15));
        }
      }
      if(!acquired)throw Error('提醒存储正忙，请稍后重试。');
      if(this.closed) throw Error('提醒服务已关闭。');
      let state;
      try {
        const bytes=await fs.readFile(this.file);
        if(bytes.length>4*1024*1024) throw Error('提醒存储过大，已停止写入。');
        state=validateState(JSON.parse(bytes.toString('utf8')));
      } catch(error) { if(error.code==='ENOENT') state=emptyState(); else throw error; }
      let recovered=false;
      for(const event of state.events) {
        if(event.status!=='in_flight') continue;
        const owner=event.owner;
        if(!owner || !alive(owner.pid) || (owner.pid===process.pid && !liveInstances.has(owner.instanceId))) {
          event.status='unknown'; event.updatedAt=this.clock(); delete event.owner; recovered=true;
        }
      }
      const result=await operation(state);
      if(result.changed||recovered) {
        compact(state); state.revision++;
        const temporary=this.file+'.'+randomUUID()+'.tmp';
        let output;
        try {
          output=await fs.open(temporary,'wx',0o600);
          await output.writeFile(JSON.stringify(state)+'\n'); await output.sync();
          await output.close(); output=null;
          await fs.rename(temporary,this.file);
        } finally { await output?.close(); await fs.unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;}); }
      }
      mutex.exec('COMMIT');acquired=false;
      return typeof result.value==='function'?result.value(state):result.value;
    } finally {
      try {if(acquired)mutex.exec('ROLLBACK');} finally {mutex.close();}
    }
  }

  async observe(inputs,options={}) {
    if(!Array.isArray(inputs)||inputs.length>1000) throw Error('提醒投影必须为最多 1000 条的数组。');
    const items=inputs.map(projection), keys=new Set(items.map(keyOf));
    if(keys.size!==items.length) throw Error('提醒投影存在重复工单。');
    const isCurrent=freshness(options);
    return this.locked(state=>{
      if(!isCurrent()) return {changed:false,value:null};
      const now=this.clock(), next={};
      let changed=false;
      const supersede=(key,id=null)=>{
        for(const event of state.events) if(event.key===key && event.status!=='viewed' && event.status!=='superseded') {
          event.previousStatus=event.status; event.status='superseded'; event.updatedAt=now;
          if(id) event.supersededBy=id;
          delete event.owner;
          changed=true;
        }
      };
      for(let i=0;i<items.length;i++) {
        const item=items[i],key=keyOf(item),previous=state.observed[key],sig=signature(item);
        const parsedAt=typeof inputs[i].updatedAt==='string'?Date.parse(inputs[i].updatedAt):NaN;
        const sourceAt=nonnegative(parsedAt)?parsedAt:null;
        // A slow provider may finish after a newer projection. Its older timestamp
        // must neither rewind the board nor invent a second transition epoch.
        if(sourceAt!==null && previous?.sourceAt!==null && previous?.sourceAt!==undefined && sourceAt<previous.sourceAt) {
          next[key]=previous;items[i]={...previous.item};this.seenKeys.add(key);continue;
        }
        const epoch=(previous?.epoch??0)+(previous?.signature===sig?0:1);
        next[key]={signature:sig,epoch,sourceAt:sourceAt??previous?.sourceAt??null,item};
        if(!previous || previous.signature!==sig || previous.sourceAt!==next[key].sourceAt ||
            JSON.stringify(previous.item)!==JSON.stringify(item)) changed=true;
        const noteworthy=item.tone==='waiting'||item.tone==='done';
        const fresh=sourceAt!==null?sourceAt>=this.startedAt:Boolean(previous)&&this.seenKeys.has(key);
        this.seenKeys.add(key);
        if(!noteworthy) { supersede(key); continue; }
        if(state.initialized && fresh && previous?.signature!==sig) {
          const source=sourceAt!==null?['source',sourceAt]:['epoch',epoch];
          const id='pn-'+digest(JSON.stringify([key,source,sig]));
          supersede(key,id);
          if(!state.events.some(event=>event.id===id)) state.events.push({id,key,item,status:'queued',
            attempts:0,retryAt:now,createdAt:now,updatedAt:now});
          changed=true;
        } else if(previous?.signature!==sig) supersede(key);
      }
      for(const key of Object.keys(state.observed)) if(!keys.has(key)) {supersede(key);changed=true;}
      if(!state.initialized) {state.initialized=true;changed=true;}
      state.observed=next;
      return {changed,value:items};
    });
  }

  async claim(options={}) {
    const isCurrent=freshness(options);
    return this.locked(state=>{
      if(!isCurrent()) return {changed:false,value:null};
      const now=this.clock();
      if(state.policy.paused || state.policy.dndUntil>now || (state.lastAttempt && now-state.lastAttempt<14000))
        return {changed:false,value:null};
      const eligible=state.events.filter(event=>(event.status==='queued'||event.status==='deferred') &&
        event.attempts<3 && Number.isFinite(event.retryAt) && event.retryAt<=now);
      const event=eligible.find(event=>event.item.tone==='waiting')??eligible[0];
      if(!event) return {changed:false,value:null};
      event.status='in_flight'; event.attempts++; event.updatedAt=now;
      event.owner={pid:process.pid,instanceId:this.instanceId}; state.lastAttempt=now;
      return {changed:true,value:{id:event.id,notice:{sessionId:event.item.sessionId,ticketId:event.item.ticketId,
        title:event.item.title,body:[event.item.stage,event.item.detail].filter(Boolean).join(' · ')}}};
    });
  }

  async settle(id,result) {
    if(![true,false,'unknown'].includes(result)) throw Error('提醒投递结果无效。');
    return this.locked(state=>{
      const event=state.events.find(event=>event.id===id);
      if(!event || event.status!=='in_flight' || event.owner?.instanceId!==this.instanceId)
        return {changed:false,value:false};
      const now=this.clock();
      event.status=result===true?'accepted':result===false?'deferred':'unknown';
      event.updatedAt=now;
      event.retryAt=result===false && event.attempts<3?now+(event.attempts===1?30000:60000):null;
      delete event.owner;
      return {changed:true,value:true};
    });
  }

  async current(sessionId,ticketId) {
    const key=keyOf({sessionId,ticketId});
    return this.locked(state=>{
      const event=state.events.findLast(event=>event.key===key && event.status!=='superseded');
      return {changed:false,value:event?{id:event.id,status:event.status}:null};
    });
  }

  async acknowledge(id) {
    return this.locked(state=>{
      const event=state.events.find(event=>event.id===id);
      if(!event) return {changed:false,value:false};
      if(event.status==='viewed') return {changed:false,value:true};
      event.status='viewed';event.updatedAt=this.clock();event.retryAt=null;delete event.owner;
      return {changed:true,value:true};
    });
  }

  async manage(args) {
    const fields={list:['action','limit'],set_paused:['action','revision','value'],
      set_dnd:['action','revision','minutes'],ack:['action','revision','ids']};
    if(!args || !own(fields,args.action)) throw Error('未知提醒管理操作。');
    plain(args,fields[args.action]);
    if(args.action==='list' && args.limit!==undefined && (!Number.isInteger(args.limit)||args.limit<1||args.limit>100))
      throw Error('提醒列表 limit 必须为 1 到 100。');
    if(args.action!=='list' && (!Number.isSafeInteger(args.revision)||args.revision<0)) throw Error('提醒写入必须提供 revision。');
    if(args.action==='set_paused' && typeof args.value!=='boolean') throw Error('暂停提醒的 value 必须是布尔值。');
    if(args.action==='set_dnd' && (!Number.isInteger(args.minutes)||args.minutes<0||args.minutes>1440))
      throw Error('免打扰 minutes 必须为 0 到 1440。');
    if(args.action==='ack' && (!Array.isArray(args.ids)||!args.ids.length||args.ids.length>20||
        new Set(args.ids).size!==args.ids.length||args.ids.some(id=>typeof id!=='string'||!/^pn-[a-f0-9]{32}$/u.test(id))))
      throw Error('确认提醒必须提供 1 到 20 个不同的有效 ids。');
    return this.locked(state=>{
      if(args.action!=='list' && state.revision!==args.revision) throw Error('提醒 revision 已变化，请重新 list 后操作。');
      let changed=false;
      if(args.action==='set_paused' && state.policy.paused!==args.value) {state.policy.paused=args.value;changed=true;}
      if(args.action==='set_dnd') {
        const until=args.minutes?this.clock()+args.minutes*60000:0;
        if(state.policy.dndUntil!==until) {state.policy.dndUntil=until;changed=true;}
      }
      if(args.action==='ack') {
        const events=args.ids.map(id=>state.events.find(event=>event.id===id));
        if(events.some(event=>!event)) throw Error('提醒 id 不存在，未确认任何条目。');
        for(const event of events) if(event.status!=='viewed') {
          event.status='viewed';event.updatedAt=this.clock();event.retryAt=null;delete event.owner;changed=true;
        }
      }
      return {changed,value:current=>this.snapshot(current,args.limit??20)};
    });
  }

  snapshot(state,limit) {
    const counts=Object.fromEntries([...statuses].map(status=>[status,0]));
    for(const event of state.events) counts[event.status]++;
    const active=state.events.filter(event=>event.status!=='viewed'&&event.status!=='superseded').reverse();
    const terminal=state.events.filter(event=>event.status==='viewed'||event.status==='superseded').reverse();
    return {revision:state.revision,policy:{...state.policy,dndActive:state.policy.dndUntil>this.clock()},counts,
      items:[...active,...terminal].slice(0,limit).map(event=>({id:event.id,...event.item,status:event.status,
        attempts:event.attempts,retryAt:event.retryAt,createdAt:event.createdAt,updatedAt:event.updatedAt,
        ...(event.supersededBy?{supersededBy:event.supersededBy}:{})}))};
  }

  async close() {
    if(this.closed) return;
    try {
      await this.locked(state=>{
        let changed=false;
        for(const event of state.events) if(event.status==='in_flight'&&event.owner?.instanceId===this.instanceId) {
          event.status='unknown';event.updatedAt=this.clock();delete event.owner;changed=true;
        }
        return {changed,value:undefined};
      });
    } finally {this.closed=true;liveInstances.delete(this.instanceId);}
  }
}
