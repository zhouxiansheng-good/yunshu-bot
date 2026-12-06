import { setTimeout as delay } from 'node:timers/promises';
import { beforeRepairRoute, effectiveChannelProxy } from './channel-api-fetch.mjs';
import { readFileSync } from 'node:fs';
import { PROXY_KEYS, atomicWrite, commit, hash, plain, snapshot, undo } from './proxy-config-store.mjs';
import { createProxyCandidateProvider } from './proxy-candidates.mjs';
import { probeProxyRoute, probeDirectRoute } from './proxy-route-probe.mjs';

export {PROXY_KEYS};
const local=/^(?:127\.0\.0\.1|localhost|\[::1\])$/i;
const protocols=new Set(['http:','https:','socks5:','socks5h:']);
const ports={'http:':80,'https:':443,'socks5:':1080,'socks5h:':1080};
const bounded=(v,min,max,fallback)=>Number.isFinite(v)?Math.max(min,Math.min(max,Math.trunc(v))):fallback;
const safeCode=(c,fallback)=>typeof c==='string'&&/^[A-Z0-9_]{1,64}$/.test(c)?c:fallback;
const signalCodes=new Set(['CONNECTION','TIMEOUT','UPSTREAM_5XX','PROXY']);
const fresh=()=>({schema:2,lastRun:null,lastFailure:null,history:[],repairs:{}});
const checked=(ok,code)=>({ok,code});
const network=/代理|端口|\bproxy\b|\bport\b|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|fetch failed|network|DNS|\b50[234]\b|service\.unavailable/iu;
export const failureLooksNetwork=v=>network.test(String(v?.message??v?.code??v??''));

export function parseProxy(raw){
  if(typeof raw!=='string'||!raw.trim())return {configured:false};
  const value=raw.trim();
  // Reject noncanonical hosts, auth and suffixes even when WHATWG normalizes them.
  const bare=/^(https?|socks5h?):\/\/(127\.0\.0\.1|localhost|\[::1\])(?::([^/@?#\s]*))?\/?$/i.exec(value);
  const invalid={configured:true,valid:false,code:'PROXY_URL_INVALID',loopback:Boolean(bare),
    manageable:Boolean(bare),protocol:bare?bare[1].toLowerCase()+':':null,redacted:'<invalid-proxy>'};
  try {
    const u=new URL(value), port=Number(u.port||ports[u.protocol]);
    if(!protocols.has(u.protocol)||port<1||port>65535||!Number.isInteger(port)||u.search||u.hash||!['','/'].includes(u.pathname))return invalid;
    const loopback=local.test(u.hostname), manageable=Boolean(bare)&&loopback&&!u.username&&!u.password;
    return {configured:true,valid:true,protocol:u.protocol,hostname:u.hostname,port,loopback,manageable,
      redacted:manageable?u.protocol+'//'+u.hostname+':'+port:loopback?'<unmanaged-local-proxy>':'<remote-proxy>'};
  } catch {return invalid;}
}

function origin(raw) {
  try {
    const u=new URL(raw);
    return u.protocol==='https:'&&!u.username&&!u.password&&!u.search&&!u.hash?u.origin:null;
  } catch {return null;}
}

// A bypassed destination is not evidence for replacing the proxy. Account for
// common NO_PROXY domain / suffix / port patterns. Unknown patterns fail closed.
function bypassed(target,noProxy){
  const u=new URL(target),host=u.hostname.toLowerCase(),port=u.port||'443';
  for(const item of String(noProxy??'').toLowerCase().split(/[,\s]+/).filter(Boolean)){
    if(item==='*')return true;
    const m=/^(\[[\da-f:]+\]|\*?\.?[\w.-]+)(?::(\d+))?$/i.exec(item);
    if(!m)return true;
    if(m[2]&&m[2]!==port)continue;
    const suffix=m[1].replace(/^\*?\./,'');
    if(host===suffix||host.endsWith('.'+suffix))return true;
  }
  return false;
}

function routeTargets(source,container){
  const list=typeof source.targets==='function'?source.targets(container):source.targets;
  if(!Array.isArray(list)||list.length>32||list.some(x=>!origin(x)))return [];
  const np=container.no_proxy??container.NO_PROXY??source.inheritedEnv?.no_proxy??source.inheritedEnv?.NO_PROXY;
  return [...new Set(list.map(origin))].filter(t=>!bypassed(t,np)).sort();
}

function groupsOf(proxies){
  const groups=new Map();
  for(const [key,value] of Object.entries(proxies)) {
    if(!groups.has(value))groups.set(value,[]);
    groups.get(value).push(key);
  }
  return groups;
}
const emptySource=s=>({id:s.id,kind:s.file?'file':'environment',file:s.file??null,section:s.section??null,proxies:[]});
function summarize(rows,noTargets=false){
  if(noTargets)return 'idle';
  if(!rows.length)return 'direct';
  if(rows.some(r=>r.state==='unreachable'))return 'unreachable';
  if(rows.some(r=>r.state==='unverified'))return 'unverified';
  return rows.some(r=>r.state==='idle')?'idle':'reachable';
}

export class ChannelSelfHealer {
  constructor({stateFile,sources=[],enabled=()=>true,intervalMs=15000,probeTimeoutMs=3500,repairCooldownMs=120000,confirmationDelayMs=1000,
    allowDirect=false,getCandidates=createProxyCandidateProvider(),probe=probeProxyRoute,directProbe=probeDirectRoute,clock=Date.now,idleIntervalMs}={}){
    if(!stateFile)throw Error('渠道自愈缺少状态文件。');
    const baseInterval=bounded(intervalMs,1000,3600000,15000);
    Object.assign(this,{stateFile,sources,enabledCheck:enabled,clock,probe,directProbe,getCandidates,
      confirmMs:bounded(confirmationDelayMs,100,5000,1000),allowDirect:allowDirect===true,intervalMs:baseInterval,
      // A monitor without a target cannot produce new evidence. Keep the timer
      // alive for later configuration changes, but only inspect at minute scale.
      idleIntervalMs:bounded(idleIntervalMs,60000,3600000,Math.max(60000,Math.min(3600000,baseInterval*4))),
      timeoutMs:bounded(probeTimeoutMs,100,15000,3500),cooldownMs:bounded(repairCooldownMs,1000,3600000,120000)});
    this.timer=null;this.inFlight=null;this.controller=null;this.streak=new Map();this.stopped=false;this.nextRunAt=0;
    this.eventWork=null;this.eventController=null;this.latestEnvRepair=null;this.lastEventCheck=-Infinity;this.state=fresh();
    try {
      const prev=JSON.parse(readFileSync(stateFile,'utf8'));
      // v1 stored unsanitized error messages; never re-export them to tools.
      if(prev.schema===2&&Array.isArray(prev.history)&&plain(prev.repairs))this.state=prev;
    }catch{/* missing or damaged diagnostics are recoverable */}
  }

  persist(){
    try{atomicWrite(this.stateFile,JSON.stringify(this.state)+'\n');this.storageError=null;}
    catch{this.storageError='STATE_WRITE_FAILED';}
  }

  async sample(raw,targets,signal){
    if(signal.aborted)return checked(null,'PROBE_CANCELLED');
    if(raw!==null){
      const proxy=parseProxy(raw);
      if(!proxy.manageable)return checked(null,proxy.loopback?'LOCAL_PROXY_UNMANAGED':'REMOTE_OR_UNKNOWN_PROXY');
      if(!proxy.valid)return checked(false,'PROXY_URL_INVALID');
    }
    if(!targets.length)return checked(null,'NO_VERIFIABLE_TARGET');
    const results=await Promise.all(targets.map(async target=>{
      try{
        const opt={timeoutMs:this.timeoutMs,signal};
        const r=raw===null?await this.directProbe(target,opt):await this.probe(raw,target,opt);
        return checked(r.ok===true?true:r.ok===false?false:null,safeCode(r.code,'ROUTE_UNVERIFIED'));
      }catch{return checked(null,'PROBE_ERROR');}
    }));
    return results.find(r=>r.ok===false)??results.find(r=>r.ok!==true)??checked(true,'ROUTE_VERIFIED');
  }

  active(signal){return !signal.aborted&&!this.stopped&&this.enabledCheck();}
  async inspect(source,signal,memo,seen,repairs){
    const report=emptySource(source);
    let before,targets;
    try{before=snapshot(source);targets=Object.keys(before.proxies).length?routeTargets(source,before.container):[];}
    catch(e){return {...report,state:e.code==='ENOENT'?'missing':'error',code:e.code==='ENOENT'?'CONFIG_MISSING':'CONFIG_READ_FAILED'};}
    // Memoize identical tests only within this sample. Post-switch tests are fresh.
    const test=(raw)=>{
      const key=JSON.stringify([raw,targets]);
      if(!memo.has(key))memo.set(key,this.sample(raw,targets,signal));
      return memo.get(key);
    };
    report.targetCount=targets.length;
    if(!targets.length)report.reason='没有可验证目标（NO_VERIFIABLE_TARGET），检查已退避。';
    let changed=false;
    for(const [raw,keys] of groupsOf(before.proxies)){
      let r=await test(raw), proxy=parseProxy(raw);
      const id=hash(JSON.stringify([source.id,source.file,keys,raw,targets]));
      seen.add(id);
      const mark=this.streak.get(id)??{n:0,retry:0,tries:0};
      const note=(status,extra={})=>repairs.push({sourceId:source.id,status,keys,...extra});
      if(!targets.length) {
        this.streak.delete(id);
        note('idle',{code:'NO_VERIFIABLE_TARGET',reason:'没有可验证目标，检查已退避。'});
      } else if(r.ok!==false)this.streak.delete(id);
      else {
        mark.n++;this.streak.set(id,mark);
        const prior=this.state.repairs[source.id];
        if(!proxy.manageable)note('unverified');
        else if(mark.n<2)note('confirming');
        else if(this.clock()<mark.retry||prior&&this.clock()-prior.at<this.cooldownMs)note('cooldown');
        else if(!changed&&this.active(signal)){
          // Never carry old credentials to a new port. Never infer a proxy from
          // an arbitrary listening socket. An alternate must pass every target.
          let replacement, discoveryFailed=false;
          try{
            const values=await this.getCandidates();
            for(const v of (Array.isArray(values)?values:[]).slice(0,8)){
              if(!this.active(signal))break;
              const p=parseProxy(v);
              if(!p.valid||!p.manageable||p.protocol!==proxy.protocol||p.redacted===proxy.redacted)continue;
              if((await test(v)).ok===true){replacement=v;break;}
            }
          }catch{discoveryFailed=true;}
          const inherited=()=>source.file&&PROXY_KEYS.some(k=>source.inheritedEnv?.[k]?.trim?.());
          const canDirect=()=>this.allowDirect&&!inherited()&&keys.length===Object.keys(before.proxies).length;
          if(replacement===undefined&&this.active(signal)&&canDirect()&&(await test(null)).ok===true)replacement=null;
          mark.retry=this.clock()+Math.min(this.cooldownMs,this.intervalMs*2**Math.min(mark.tries++,5));
          if(replacement===undefined)note('waiting',{code:discoveryFailed?'CANDIDATE_SOURCE_FAILED':'NO_VERIFIED_ROUTE'});
          else if(this.active(signal)){
            let applied;
            try{
              const stillSelected=current=>{
                const fresh=this.currentSources().find(s=>s.id===source.id&&s.file===source.file&&s.env===source.env);
                return Boolean(fresh)&&this.active(signal)&&
                  JSON.stringify(routeTargets(fresh,current.container))===JSON.stringify(targets)&&
                  (replacement!==null||canDirect());
              };
              applied=commit(source,before,keys,replacement,stillSelected);
              if(!applied)note('config-changed');
              else {
                changed=true;
                const readback=snapshot(source);
                const check=readback.stamp===applied.afterStamp?await this.sample(replacement,targets,signal):checked(null,'CONFIG_CHANGED');
                const final=snapshot(source);
                if(check.ok===true&&final.stamp===applied.afterStamp&&stillSelected(final)){
                  const repair={sourceId:source.id,status:'repaired',action:replacement===null?'verified-direct':'switch-proxy',
                    keys,at:this.clock(),backupPath:applied.backupPath,beforeHash:applied.beforeHash,
                    from:proxy.redacted,to:replacement===null?'direct':parseProxy(replacement).redacted};
                  repairs.push(repair);this.state.repairs[source.id]=repair;this.streak.delete(id);
                  // A read retry requires new, in-memory proof for this exact environment and target.
                  // Never use a previous process's repair log to authorize a provider request.
                  if(source.id==='host-environment'&&!source.file)
                    this.latestEnvRepair={env:source.env,before:before.stamp,after:applied.afterStamp,
                      from:repair.from,to:repair.to,targets};

                  if(replacement===null)continue;
                  r=check;proxy=parseProxy(replacement);
                }else {
                  const rolled=undo(source,before,applied);
                  note(rolled?'rolled-back':'config-changed',{code:check.code,backupPath:applied.backupPath});
                }
              }
            }catch(e){
              let rolled=false;if(applied){try{rolled=undo(source,before,applied);}catch{/* report failure */}}
              note(rolled?'rolled-back':'failed',{code:safeCode(e.code,'CONFIG_REPAIR_FAILED'),backupPath:applied?.backupPath??null});
            }
          }
        }
      }
      for(const key of keys)report.proxies.push({key,state:r.code==='NO_VERIFIABLE_TARGET'?'idle':r.ok===true?'reachable':r.ok===false?'unreachable':'unverified',
        proxy:proxy.redacted,code:r.code});
    }
    report.state=summarize(report.proxies,targets.length===0);
    return report;
  }

  currentSources(){return typeof this.sources==='function'?this.sources():this.sources;}
  runOnce({trigger='manual'}={}){
    if(this.inFlight)return this.inFlight;
    if(trigger==='timer'&&this.nextRunAt>this.clock())return this.state.lastRun??this.status();
    try{if(this.stopped||!this.enabledCheck()){this.streak.clear();return Promise.resolve({status:'disabled',sources:[],repairs:[]});}}
    catch{this.runtimeError='PREFERENCE_READ_FAILED';return Promise.resolve({status:'error',code:this.runtimeError,sources:[],repairs:[]});}
    this.controller=new AbortController();const signal=this.controller.signal;
    const work=async()=>{
      const at=new Date(this.clock()).toISOString(), repairs=[],sources=[],seen=new Set(),memo=new Map();
      for(const source of this.currentSources()){
        if(!this.active(signal))break;
        sources.push(await this.inspect(source,signal,memo,seen,repairs));
      }
      if(!this.active(signal))return {at,trigger,status:'disabled',sources:[],repairs:[]};
      for(const key of this.streak.keys())if(!seen.has(key))this.streak.delete(key);
      const status=sources.some(s=>['unreachable','error'].includes(s.state))?'degraded':
        sources.some(s=>s.state==='unverified')?'unverified':repairs.some(r=>r.status==='repaired')?'repaired':
        sources.some(s=>s.state==='reachable')?'healthy':'idle';
      const nextInterval=status==='idle'?this.idleIntervalMs:this.intervalMs;
      this.nextRunAt=this.clock()+nextInterval;
      const result={at,trigger,status,sources,repairs,nextCheckAt:new Date(this.nextRunAt).toISOString()};
      this.state.lastRun=result;this.state.history=[...this.state.history,result].slice(-32);
      this.runtimeError=null;this.persist();return result;
    };
    this.inFlight=Promise.resolve().then(work).catch(()=>{this.runtimeError='SUPERVISOR_CHECK_FAILED';
      return {status:'error',code:this.runtimeError,sources:[],repairs:[]};}).finally(()=>{this.inFlight=null;this.controller=null;});
    return this.inFlight;
  }

  start(){
    if(!this.timer){
      this.stopped=false;
      const schedule=()=>{
        if(this.stopped)return;
        const wait=Math.max(1,(this.nextRunAt>this.clock()?this.nextRunAt-this.clock():this.intervalMs));
        this.timer=setTimeout(async()=>{
          this.timer=null;
          await this.runOnce({trigger:'timer'});
          schedule();
        },wait);
        this.timer.unref?.();
      };
      void this.runOnce({trigger:'start'}).finally(schedule);
    }
    return ()=>this.stop();
  }
  stop(){
    this.stopped=true;this.streak.clear();clearInterval(this.timer);this.timer=null;
    this.eventController?.abort();this.controller?.abort();
    return Promise.allSettled([this.inFlight,this.eventWork].filter(Boolean));
  }
  async observeFailure({provider,signalCode,message}={}){
    const code=signalCodes.has(signalCode)?signalCode:
      (signalCode===undefined&&failureLooksNetwork(message)?'NETWORK_SIGNAL':null);
    if(!code||this.stopped||!this.enabledCheck())return this.status();
    // A provider failure only wakes the monitor. Never send business content to the monitor.
    this.state.lastFailure={at:new Date(this.clock()).toISOString(),provider:['claude','codex','deepseek','image','main-chat'].includes(provider)?provider:'channel',code};
    if(this.eventWork)return this.eventWork;
    if(this.clock()-this.lastEventCheck<1000)return this.inFlight??this.state.lastRun??this.status();
    this.lastEventCheck=this.clock();
    const ctl=this.eventController=new AbortController();
    this.eventWork=(async()=>{
      const first=await this.runOnce({trigger:'failure'});
      if(!first.repairs?.some(x=>x.status==='confirming')||!this.active(ctl.signal))return first;
      // One incident starts at most one extra sample. A whole burst shares the same work.
      try{await delay(this.confirmMs,undefined,{signal:ctl.signal});}catch{return first;}
      return this.active(ctl.signal)?this.runOnce({trigger:'failure-confirmation'}):first;
    })().finally(()=>{this.eventController=null;this.eventWork=null;});
    return this.eventWork;
  }

  async recoverRead({provider,signalCode,target,signal}={}){
    // Only suitable for the caller's explicitly idempotent metadata read, never a POST.
    if(provider!=='image'||!signalCodes.has(signalCode)||signal?.aborted||this.stopped||!this.enabledCheck())return false;
    const expected=origin(target);if(!expected)return false;
    const previous=this.latestEnvRepair;
    let env,stamp,raw;
    try{
      const host=this.currentSources().find(s=>s.id==='host-environment'&&!s.file);
      if(!host)return false;
      env=host.env;stamp=snapshot(host).stamp;raw=beforeRepairRoute(target,env);
    }catch{/* Still wake the monitor to repair a malformed loopback URL, but do not retry blindly. */}
    const work=this.observeFailure({provider,signalCode});
    // A cancelled UI read must release its waiter, without cancelling repairs for other channels.
    let onAbort;
    try{
      await (signal?Promise.race([work,new Promise(resolve=>{
        onAbort=resolve;signal.addEventListener('abort',onAbort,{once:true});if(signal.aborted)resolve();
      })]):work);
      if(signal?.aborted||!env||!raw||this.stopped||!this.enabledCheck())return false;
      const v=this.latestEnvRepair,host=this.currentSources().find(s=>s.id==='host-environment'&&s.env===env);
      if(!v||v===previous||!host||v.env!==env||v.before!==stamp||v.from!==parseProxy(raw).redacted||
        !v.targets.includes(expected))return false;
      const current=snapshot(host),replacement=effectiveChannelProxy(target,env);
      return current.stamp===v.after&&routeTargets(host,current.container).includes(expected)&&
        v.to===(replacement===null?'direct':parseProxy(replacement).redacted);
    }catch{return false;}finally{if(onAbort)signal.removeEventListener('abort',onAbort);}
  }
  status(){return {enabled:Boolean(this.enabledCheck()),running:Boolean(this.timer),intervalMs:this.intervalMs,idleIntervalMs:this.idleIntervalMs,
    lastRun:this.state.lastRun,lastFailure:this.state.lastFailure,repairs:Object.values(this.state.repairs),error:this.runtimeError??this.storageError??null};}
}

export function defaultChannelSelfHealSources({claudeSettingsFile,env=process.env,hostTargets=e=>[e.DEEPSEEK_BASE_URL,e.OPENAI_BASE_URL,e.ANTHROPIC_BASE_URL].filter(Boolean)}={}){
  const sources=[{id:'host-environment',env,targets:hostTargets}];
  if(claudeSettingsFile)sources.push({id:'claude-settings',file:claudeSettingsFile,section:'env',inheritedEnv:env,
    targets:settings=>[settings.ANTHROPIC_BASE_URL??env.ANTHROPIC_BASE_URL].filter(Boolean)});
  return sources;
}
