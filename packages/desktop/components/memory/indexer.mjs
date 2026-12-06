// Durable work is derived from missing/stale database vectors, not an in-memory
// list. Restarting or changing the model therefore resumes without lost jobs.
export class EmbeddingIndexer {
  constructor(store, provider, { delayMs = 250, batchSize = 8, featureActive = true, onRecovery } = {}) {
    if (!provider?.local || typeof provider.embed !== 'function') throw new TypeError('自动索引需要本地模型');
    if (!Number.isInteger(delayMs) || delayMs < 0 || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) throw new TypeError('Invalid indexing schedule');
    this.store=store;this.provider=provider;this.delayMs=delayMs;this.batchSize=batchSize;
    this.onRecovery=onRecovery;
    this.featureActive=featureActive;this.abort=new AbortController();this.closed=false;this.paused=false;this.error=null;this.timer=null;this.running=null;
  }
  setFeatureActive(active) {
    if(this.closed||this.featureActive===active)return;
    this.featureActive=active;
    if(!active){clearTimeout(this.timer);this.timer=null;this.abort.abort();return;}
    if(this.abort.signal.aborted)this.abort=new AbortController();
    this.notify(); // Never resume an index paused separately by the owner.
  }
  notify() {
    if(!this.featureActive)return;
    if(this.running){this.dirty=true;return;}
    if(this.closed||this.paused||this.error||this.timer)return;
    this.timer=setTimeout(()=>{this.timer=null;void this.flush();},this.delayMs);this.timer.unref?.();
  }
  flush() {
    if(this.running)return this.running;
    if(this.closed||this.paused||!this.featureActive)return Promise.resolve();
    clearTimeout(this.timer);this.timer=null;this.error=null;this.dirty=false;
    const signal=this.abort.signal;
    this.running=(async()=>{
      // A local worker exit/timeout terminates the original attempt. Retry one
      // uncommitted vector in this flush; never clear already usable vectors.
      let retryAvailable=true;
      while(!this.closed&&!this.paused&&!signal.aborted){
        const rows=this.store.indexCandidates(this.provider.modelKey,this.batchSize);
        if(!rows.length)break;
        for(const row of rows){
          if(this.closed||this.paused||signal.aborted)return;
          let recoveryCode;
          try {
            let vector;
            try { vector=await this.provider.embed(row.content,signal,{priority:'background'}); }
            catch(error){
              if(signal.aborted||!retryAvailable||!['INDEX_WORKER_EXIT','INDEX_WORKER_TIMEOUT'].includes(error.code))throw error;
              retryAvailable=false;
              recoveryCode=error.code;
              vector=await this.provider.embed(row.content,signal,{priority:'background'});
            }
            if(this.closed||this.paused||signal.aborted)return;
            const saved=this.store.setArchiveVector(row.scope,row.id,this.provider.modelKey,vector,{expectedHash:row.content_hash});
            if(recoveryCode&&saved.indexed)this.onRecovery?.({recovered:true,code:recoveryCode});
          } catch(error){
            if(error.code==='NOT_FOUND')continue;
            if(recoveryCode&&!signal.aborted)this.onRecovery?.({recovered:false,code:recoveryCode});
            throw error;
          }
        }
        await new Promise(resolve=>setTimeout(resolve,0));
      }
    })().catch(error=>{if(!signal.aborted&&!this.closed){this.error='索引失败，请重试';this.failureCode=error.code??'INDEX_FAILED';}}).finally(()=>{this.running=null;if(this.dirty)this.notify();});
    return this.running;
  }
  status(scope) { return {enabled:true,local:true,model:this.provider.modelKey,state:this.closed?'closed':(this.paused||!this.featureActive)?'paused':this.error?'error':this.running?'indexing':'idle',error:this.error,...this.store.indexProgress(scope,this.provider.modelKey)}; }
  async pause(){this.paused=true;clearTimeout(this.timer);this.timer=null;this.abort.abort();await this.running;}
  resume(){if(this.closed)return;this.paused=false;this.error=null;if(this.abort.signal.aborted)this.abort=new AbortController();this.notify();}
  async rebuild(scope){await this.pause();this.store.clearRoundVectors(scope);this.resume();return this.status(scope);}
  async close(){if(this.closed)return;this.closed=true;await this.pause();await this.provider.close?.();}
}
