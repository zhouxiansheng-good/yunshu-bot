import { randomUUID } from 'node:crypto';

const stages = {
  clarifying:'等你补充需求', ready:'等待派单', planning:'Claude 正在规划',
  executing:'Codex 正在执行', reviewing:'Claude 正在审核',
  changes_requested:'审核退回，待 DeepSeek 安排整改', approved:'审核通过，待 DeepSeek 汇报',
  reported:'DeepSeek 已汇报', paused:'已暂停', blocked:'工单受阻', interrupted:'执行已中断',
};
const rowKey = ({sessionId,ticketId}) => JSON.stringify([sessionId,ticketId]);
const singleLine = (value, max) => Array.from(String(value ?? '').replace(/\s+/gu,' ').trim()).slice(0,max).join('');

function taskItem(task) {
  if (!task.sessionId || !task.runId || !Object.hasOwn(stages,task.phase)) return null;
  const detail = singleLine(task.reason || task.detail,130);
  const tone = task.needsUser ? 'waiting' : task.phase==='reported' ? 'done'
    : ['planning','executing','reviewing'].includes(task.phase) ? 'working' : 'quiet';
  return {sessionId:task.sessionId,ticketId:task.runId,title:singleLine(task.title,58)||'云舒工单',
    stage:task.phase==='clarifying' && !task.needsUser?'正在澄清需求':stages[task.phase],detail,tone};
}

/** Local companion projection. The board remains the only writer of task state. */
export class PetLink {
  constructor({read,allowed,clock=Date.now,log=()=>{},notices=null}) {
    this.read=read; this.allowed=allowed; this.clock=clock; this.log=log; this.notices=notices;
    this.generation=0; this.click=0; this.binding=null; this.target=null;
    this.lastRefreshAt=0; this.lastPresentation=null; this.lastAck=null; this.lastError=null;
    this.items=new Map(); this.alerts=new Map();
  }
  attach(pet) {
    this.detach();
    if (!this.allowed() || !pet || typeof pet.attachYunshu!=='function') return;
    const generation=this.generation;
    this.since=this.clock(); this.lastNotice=-Infinity; this.primed=false;
    this.binding=pet.attachYunshu({openTicket:target=>this.open(generation,target)});
    void this.refresh();
  }
  detach() {
    this.generation++; this.click++; this.busy=false; this.lastError=null;
    this.binding?.dispose(); this.binding=null; this.target=null;
    this.items.clear(); this.alerts.clear(); this.previousView=null;
    this.abort?.abort(); this.abort=null;
  }
  async refresh() {
    if (!this.binding || this.busy || !this.allowed()) return;
    const generation=this.generation, abort=new AbortController();
    this.busy=true; this.abort=abort;
    try {
      const snapshot=await this.read(abort.signal);
      this.lastRefreshAt=this.clock();
      if (generation!==this.generation || !this.allowed()) return;
      const next=new Map();
      for (const task of snapshot.enabled ? snapshot.tasks : []) {
        const item=taskItem(task);
        if (!item) continue;
        const key=rowKey(item), prior=this.items.get(key);
        next.set(key,this.notices?{...item,updatedAt:task.updatedAt}:item);
        if(this.notices)continue;
        if (item.tone!=='waiting' && item.tone!=='done') { this.alerts.delete(key); continue; }
        // A late-loaded historical session must not replay its old notices.
        const current=prior || Date.parse(task.updatedAt)>=this.since;
        if (this.primed && current && (prior?.tone!==item.tone || prior?.stage!==item.stage ||
            (item.tone==='waiting' && prior?.detail!==item.detail))) this.alerts.set(key,item);
      }
      for (const key of this.alerts.keys()) if (!next.has(key)) this.alerts.delete(key);
      this.items=next;
      const items=[...next.values()];
      if(this.notices){
        let claim=null,viewItems=items;
        try{
          if(snapshot.enabled){
            const isCurrent=()=>generation===this.generation && this.allowed();
            viewItems=await this.notices.observe(items,{isCurrent});
            if(viewItems===null)return;
            if(generation!==this.generation || !this.allowed())return;
            claim=await this.notices.claim({isCurrent});
          }
          this.noticeFailed=false;
        }catch(error){
          if(!this.noticeFailed)this.log(error);
          this.noticeFailed=true;
        }
        if(generation!==this.generation || !this.allowed()){
          if(claim)await this.notices.settle(claim.id,false);
          return;
        }
        const view=JSON.stringify(viewItems);
        if(this.previousView!==view || claim){
          let accepted;
          try{accepted=await this.binding.present(claim?{items:viewItems,notice:claim.notice}:{items:viewItems});}
          catch(error){
            if(claim)await this.notices.settle(claim.id,'unknown');
            throw error;
          }
          this.lastPresentation={at:this.clock(),items:viewItems.length,noticeId:claim?.id??null,accepted:claim?accepted:null};
          if(claim){
            try{await this.notices.settle(claim.id,accepted===true?true:accepted===false?false:'unknown');}
            catch(error){if(!this.noticeFailed)this.log(error);this.noticeFailed=true;}
          }
          if(generation!==this.generation)return;
          this.previousView=view;
        }
        this.primed=Boolean(snapshot.enabled);this.failed=false;
        return;
      }
      const candidates=[...this.alerts.values()];
      const candidate=this.clock()-this.lastNotice>=14000 ? candidates.find(item=>item.tone==='waiting')??candidates[0] : null;
      const view=JSON.stringify(items);
      if (this.previousView!==view || candidate) {
        const notice=candidate && {sessionId:candidate.sessionId,ticketId:candidate.ticketId,
          title:candidate.title,body:[candidate.stage,candidate.detail].filter(Boolean).join(' · ')};
        this.binding.present(notice?{items,notice}:{items});
        this.lastPresentation={at:this.clock(),items:items.length,noticeId:null,accepted:null};
        this.previousView=view;
        if (candidate) { this.alerts.delete(rowKey(candidate)); this.lastNotice=this.clock(); }
      }
      this.primed=Boolean(snapshot.enabled); this.failed=false;
    } catch (error) {
      if (generation!==this.generation) return;
      this.lastError=String(error?.message??error);
      if (!this.failed) this.log(error);
      this.failed=true; this.primed=false; this.since=this.clock();
      this.items.clear(); this.alerts.clear(); this.previousView=null;
      try { this.binding?.present({items:[]}); } catch { /* The optional view can disappear as its plugin unloads. */ }
    } finally { if (generation===this.generation) { this.busy=false; this.abort=null; } }
  }
  async open(generation,target) {
    if (!this.allowed() || !this.binding || generation!==this.generation || !target ||
        typeof target.sessionId!=='string' || typeof target.ticketId!=='string') return false;
    const {sessionId,ticketId}=target;
    if (!this.items.has(rowKey(target))) return false;
    const click=++this.click;
    try {
      const snapshot=await this.read(AbortSignal.timeout(5000));
      if (click!==this.click || generation!==this.generation || !this.allowed() || !snapshot.enabled ||
          !snapshot.tasks.some(row=>row.sessionId===sessionId && row.runId===ticketId)) return false;
      const notice=this.notices?await this.notices.current(sessionId,ticketId):null;
      if(click!==this.click || generation!==this.generation || !this.allowed())return false;
      this.target={sessionId,ticketId,nonce:randomUUID(),expires:this.clock()+30000,...(notice?{noticeId:notice.id}:{})}; return true;
    } catch { return false; }
  }
  status() {
    return {attached:Boolean(this.binding),generation:this.generation,busy:Boolean(this.busy),
      lastRefreshAt:this.lastRefreshAt,lastPresentation:this.lastPresentation,lastAck:this.lastAck,
      target:this.target?{sessionId:this.target.sessionId,ticketId:this.target.ticketId,expires:this.target.expires}:null,
      lastError:this.lastError};
  }
  navigation(sessionId) {
    if (!this.allowed() || !this.target || this.target.expires<=this.clock()) {this.target=null;return null;}
    if (sessionId!==this.target.sessionId) return null;
    const {ticketId,nonce}=this.target;
    return {sessionId,ticketId,nonce};
  }
  acknowledge(input) {
    const target=this.navigation(input?.sessionId);
    if (!target || target.nonce!==input.nonce || target.ticketId!==input.ticketId) return false;
    const finish=()=>{
      if(this.target?.nonce!==target.nonce)return false;
      this.lastAck={at:this.clock(),noticeId:this.target?.noticeId??null,ticketId:target.ticketId};
      this.target=null;return true;
    };
    if(this.target.noticeId && this.notices)
      return Promise.resolve(this.notices.acknowledge(this.target.noticeId)).then(
        result=>result===true?finish():false,error=>{this.log(error);return false;});
    return finish();
  }
}
