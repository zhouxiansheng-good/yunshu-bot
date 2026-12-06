import { createHash,randomUUID } from 'node:crypto';
import { existsSync,mkdirSync,readFileSync,renameSync,unlinkSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dshHomePath } from '@deepseek-ai/dsh-home-paths';
import { enabled } from './policy.mjs';
import { channelIssue } from './channel-status.mjs';
import { confirmedNativeFault,isConfirmedNativeFault } from './channel-failure-signal.mjs';
import { bridgeOperation, bridgeHealth, bridgeFallback, statusMaxAge } from './bridge-health.mjs';
import { editImageProfile,imageSettings } from './image-channels.mjs';

import { PROVIDER_REGISTRY,ROLE_DEFINITIONS,profiles,selected as selectedWorker,roleCandidates,settings,editWorkers,workerCapabilities,roleAssignmentStatus } from './worker-profiles.mjs';
const defaults=[
  {id:'agents',name:'协作成员',purpose:'建单、规划、执行与审核'},
  {id:'image',name:'图像生成',purpose:'生成图像'},
  {id:'video',name:'视频制作',purpose:'合成画面和音轨，不默认具备动态镜头生成'}
];
const need=(ok,msg)=>{if(!ok)throw Error(msg);};
const now=()=>new Date().toISOString();
const text=(value,max)=>typeof value==='string' && value.trim() && value.trim().length<=max && !/[\u0000-\u001f]/u.test(value);
const key=/^[a-z][a-z0-9._-]{1,80}$/u;
const short=(state,label,reason,action='')=>({state,label,reason,action});
const configured=()=>short('unverified','待验证','已找到本机配置，尚无近期成功回执。');
const disconnected=()=>short('unavailable','未接入','没有可调用的适配器。','绑定已安装的扩展，或先安装相应插件。');
const off=()=>short('disabled','已关闭','渠道开关已关闭。');
const ROLE_LABELS=Object.fromEntries(Object.entries(ROLE_DEFINITIONS).map(([id,meta])=>[id,meta.label]));
const roleLabel=role=>ROLE_LABELS[role]??role;
const usableState=state=>state==='available'||state==='busy';
// Implicit local defaults do not have a version of their connection settings.
const versionedMember=row=>Boolean(row?.enabled && typeof row.id==='string' && key.test(row.id) &&
  typeof row.stamp==='string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(row.stamp));
const read=(p,initial)=>existsSync(p)?JSON.parse(readFileSync(p,'utf8')):initial;
function atom(path,value){
  const tmp=path+'.'+randomUUID()+'.tmp';
  writeFileSync(tmp,JSON.stringify(value),{flag:'wx'});renameSync(tmp,path);
}
export class ChannelDirectory {
  constructor(root=dshHomePath('plugins','yunshu','directory')) {
    this.root=root;this.file=join(root,'modules.json');this.busy=new Map();this.probe=null;this.hostFailures=new WeakMap();
  }
  config(){return read(this.file,{revision:0,modules:[],channels:[]});}
  /** Only an explicit role may change its route. Provider defaults are legacy
   * transport settings, not the source of planning/execution/review routing. */
  autoFailoverWorker(provider, failedId = null, role = null) {
    if(!Object.hasOwn(ROLE_DEFINITIONS,role))return {switched:false,provider,reason:'explicit-role-required'};
    const config=this.config(),rows=roleCandidates(config,role,{enabledOnly:true});
    const current=rows[0],failed=failedId??current?.id;
    const candidate=rows.find(row=>row.provider===provider && row.id!==failed && row.id!==current?.id);
    if(!candidate)return {switched:false,provider,role,reason:'no-enabled-role-backup'};
    const result=this.edit({action:'use-worker',role,id:candidate.id,revision:config.revision,
      requestId:'auto-failover-'+role+'-'+provider+'-'+Date.now()});
    return {switched:true,provider,role,workerId:candidate.id,revision:result.revision};
  }
  permits(ext){
    const c=this.config(),ch=c.channels.find(x=>x.binding===ext.id);
    const knownModule=defaults.some(m=>m.id===ext.moduleId) || c.modules.some(m=>m.id===ext.moduleId);
    const moduleId=ch?.moduleId??(knownModule?ext.moduleId:'extensions');
    return !(c.removedBindings??[]).includes(ext.id) && c.switches?.[ch?.id]!==false &&
      c.switches?.[moduleId]!==false && c.switches?.['ext.'+ext.id]!==false;
  }
  edit(p) {
    mkdirSync(this.root,{recursive:true});
    const lock=join(this.root,'edit.lock');
    try{writeFileSync(lock,String(process.pid),{flag:'wx'});}
    catch(e){
      if(e.code!=='EEXIST')throw e;
      const pid=Number(readFileSync(lock,'utf8'));
      try{process.kill(pid,0);}catch(check){if(check.code==='ESRCH'){unlinkSync(lock);return this.edit(p);}}
      throw Error('另一个窗口正在保存，请刷新后重试。');
    }
    try{
      const c=this.config();
      if(p.requestId && c.lastRequest===p.requestId)return {revision:c.revision,...(c.lastEditId?{id:c.lastEditId}:{})};
      need(p.revision===c.revision,'模块列表已更新，请刷新后重试。');
      let savedId;
      const modules=[...defaults,...c.modules,{id:'extensions',name:'其他扩展'}];
      if(['role','worker','use-worker','switch-worker','remove-worker'].includes(p.action)){editWorkers(c,p);this.probe=null;}
      else if(p.action==='image-api')savedId=editImageProfile(c,p);
      else if(p.action==='module'){
        need(text(p.name,40) && text(p.purpose,250),'请填写模块名称和用途。');
        const name=p.name.trim();
        need(!modules.some(m=>m.name===name && m.id!==p.id),'已有同名模块。');
        const value={id:p.id??'module-'+randomUUID(),name,purpose:p.purpose.trim()};
        savedId=value.id;
        if(p.id){const old=c.modules.find(m=>m.id===p.id);need(old,'请选择自定义模块。');Object.assign(old,value);}
        else c.modules.push(value);
      } else if(p.action==='channel'){
        need(modules.some(m=>m.id===p.moduleId) && text(p.name,48) && text(p.purpose,250),'请填写渠道名称、职责和所属模块。');
        need(!p.binding || key.test(p.binding),'扩展标识无效。');
        const value={id:p.id??'channel-'+randomUUID(),moduleId:p.moduleId,name:p.name.trim(),purpose:p.purpose.trim(),binding:p.binding||null};
        savedId=value.id;
        need(!c.channels.some(ch=>ch.id!==p.id && (ch.moduleId===p.moduleId && ch.name===value.name || value.binding && ch.binding===value.binding)),'该渠道名称或扩展已被使用。');
        const former=c.channels.find(x=>x.id===p.id)?.binding ??
          (!p.id && /^ext\.[a-z][a-z0-9._-]{1,80}$/u.test(p.originalId??'')?p.originalId.slice(4):null);
        if(former&&c.imageProfiles?.[former])need(value.binding===former&&value.moduleId==='image','请在生图渠道设置中更改此接口。');
        if(former && former!==value.binding)c.removedBindings=[...new Set([...(c.removedBindings??[]),former])];
        if(value.binding)c.removedBindings=(c.removedBindings??[]).filter(id=>id!==value.binding);
        if(p.id){const old=c.channels.find(x=>x.id===p.id);need(old,'渠道已经移除。');Object.assign(old,value);}
        else c.channels.push(value);
      } else if(p.action==='switch'){
        need(typeof p.value==='boolean' && (modules.some(m=>m.id===p.id && m.id!=='agents') ||
          c.channels.some(ch=>ch.id===p.id) || /^ext\.[a-z][a-z0-9._-]{1,80}$/u.test(p.id)),'请选择已登记的模块或扩展。');
        c.switches={...c.switches,[p.id]:p.value};
        const channel=c.channels.find(ch=>ch.id===p.id || ch.binding && 'ext.'+ch.binding===p.id);
        if(channel){
          c.switches[channel.id]=p.value;
          if(channel.binding)c.switches['ext.'+channel.binding]=p.value;
        }
      } else if(p.action==='remove-channel'){
        const former=c.channels.find(x=>x.id===p.id),binding=former?.binding??(p.id?.startsWith('ext.')?p.id.slice(4):null);
        need(former || binding&&key.test(binding),'渠道不存在。');
        if(binding)c.removedBindings=[...new Set([...(c.removedBindings??[]),binding])];
        if(former && binding && c.imageProfiles)delete c.imageProfiles[binding];
        if(former && c.switches)delete c.switches[former.id];
        c.channels=c.channels.filter(x=>x.id!==p.id);
      } else if(p.action==='remove-module'){
        need(c.modules.some(x=>x.id===p.id) && !c.channels.some(x=>x.moduleId===p.id),'请先移走模块中的渠道。');
        c.modules=c.modules.filter(x=>x.id!==p.id);
      } else throw Error('未知的模块操作。');
      c.revision++;c.lastRequest=p.requestId??null;c.lastEditId=savedId??null;atom(this.file,c);
      return {revision:c.revision,...(savedId?{id:savedId}:{})};
    } finally {unlinkSync(lock);}
  }
  hostEvent(session,event) {
    if(event.type==='assistant/message' && !event.data.interrupted)this.hostFailures.delete(session);
    if(event.type==='turn/end' && event.data.reason?.kind==='error'){
      const cause=event.data.reason.error??{},header=session.requestHeader?.()??{};
      this.hostFailures.set(session,{provider:header.provider,model:header.model,issue:channelIssue([cause.code,cause.message,cause.status].join(' '))});
    }
  }
  evidenceFile(id) {return join(this.root,'receipts',createHash('sha256').update(id).digest('hex')+'.json');}
  memberFault(member) {
    if(!versionedMember(member)||this.busy.has(member.stamp))return false;
    try {
      const fault=read(this.evidenceFile(member.stamp),null)?.nativeFault;
      const age=Date.now()-Date.parse(fault?.at);
      return age>=0&&age<statusMaxAge&&fault.memberId===member.id&&fault.connectionStamp===member.stamp&&
        isConfirmedNativeFault(fault.code);
    } catch { return false; } // An unreadable diagnostic cannot mark the member faulty.
  }
  observe(id,fn,member) {
    if(id.startsWith('ext.image-')){
      const stamp=this.config().imageProfiles?.[id.slice(4)]?.stamp;
      if(stamp)id+='.'+stamp;
    }
    this.busy.set(id,(this.busy.get(id)||0)+1);
    const bound=versionedMember(member)&&member.stamp===id;
    const file=this.evidenceFile(id);
    const save=value=>{mkdirSync(join(this.root,'receipts'),{recursive:true});atom(file,value);};
    // Write the native observation when it settles, not when review validation eventually finishes.
    // A later result on the same connection then wins even if wrapper completion order differs.
    const nativeOutcome=bound?(provider,outcome,signal)=>{
      if(signal?.aborted||!['completed','failed','timeout'].includes(outcome?.status)||
         outcome.outcomeKnown===false||outcome.fresh?.providerOutcomeKnown===false)return;
      try {
        const code=confirmedNativeFault(provider,outcome,signal);
        save({...read(file,{}),nativeFault:code?{at:now(),memberId:member.id,connectionStamp:id,code}:null});
      } catch { /* Diagnostics must not change the worker outcome. */ }
    }:undefined;
    const record=(issue,bridgeResult)=>{
      try {
        const nativeFault=bound?read(file,null)?.nativeFault:null;
        save({at:now(),issue,...(bridgeResult?{bridgeResult}:{}),...(nativeFault?{nativeFault}:{})});
      } catch { /* A missing diagnostic receipt never changes the worker's actual outcome. */ }
    };
    return Promise.resolve().then(()=>fn(nativeOutcome)).then(v=>{
      const result=bridgeHealth(id,v);
      // Older hosts read only "issue"; keep resolved business failures visible during a rolling restart.
      record(result && result.state!=='available'?result:null,result);
      return v;
    },e=>{record(channelIssue(e));throw e;})
      .finally(()=>{const n=this.busy.get(id)-1;if(n)this.busy.set(id,n);else this.busy.delete(id);});
  }
  health(id,base) {
    const receipt=read(this.evidenceFile(id),null),op=bridgeOperation(id);
    let info=base;
    if(base.state==='unverified' && this.busy.has(id))info=short('busy','工作中','正在处理已派发的工序。');
    else if(base.state==='unverified' && op) {
      const age=Date.now()-Date.parse(receipt?.at);
      const fresh=age>=0 && age<(op==='status'?statusMaxAge:24*60*60*1000);
      info=(fresh&&(receipt.issue??receipt.bridgeResult))||bridgeFallback(op,Boolean(receipt));
    } else if(base.state==='unverified' && receipt && Date.now()-Date.parse(receipt.at)<24*60*60*1000)
      info=receipt.issue??short('available','可用','最近一次调用成功。');
    return {...info,lastObservedAt:receipt?.at??null};
  }
  snapshot(agent,control,refresh=false,owner=false) {
    const config=this.config(), entries=control.catalog();
    const modules=[...defaults,...config.modules].map(x=>({...x,enabled:config.switches?.[x.id]!==false,custom:config.modules.some(m=>m.id===x.id),channels:[]}));
    if(config.channels.some(row=>row.moduleId==='extensions'))modules.push({id:'extensions',name:'其他扩展',custom:false,enabled:config.switches?.extensions!==false,channels:[]});
    const byId=new Map(modules.map(m=>[m.id,m]));
    const append=(moduleId,row)=>byId.get(moduleId).channels.push(row);
    const selection=agent?.model?.current?.(), selected=selection?.model;
    let host=selection?short('unverified','待验证','主聊天已选择模型，等待当前模型的回复。'):
      short('unavailable','未选择模型','主聊天尚未选择模型。','在输入框右下角选择模型。');
    const recent=agent?.session?.surface?.nodes??[];
    for(let i=recent.length-1;i>=0 && i>=recent.length-80 && selection;i--){
      const ev=agent.session.eventAt(recent[i]);
      if(ev.type!=='assistant/message' || ev.data.interrupted)continue;
      const msg=ev.data.message;
      if((msg.source?.model??msg.model)===selected && (msg.source?.provider??msg.provider)===selection.provider && msg.content?.some(b=>b.type==='text'||b.type==='tool-call')){
        host=short('available','可用','当前所选模型已有本会话的响应。');break;
      }
    }
    let failure=this.hostFailures.get(agent?.session);
    const log=agent?.session;
    if(!failure && selection && Number.isSafeInteger(log?.seq)){
      for(let i=log.seq-1;i>=Math.max(0,log.seq-96);i--){
        const event=log.eventAt(i);
        if(!event || !log.isOwnSeq(i))continue;
        if(event.type==='assistant/message')break;
        if(event.type==='turn/end'){
          const cause=event.data.reason;
          const header=log.requestHeader?.()??{};
          if(cause?.kind==='error' && header.model===selected && header.provider===selection.provider)
            failure={...selection,issue:channelIssue([cause.error?.code,cause.error?.message].join(' '))};
          break;
        }
      }
    }
    if(failure && failure.provider===selection?.provider && failure.model===selected)host=failure.issue;
    else if(host.state==='available' && agent?.status==='running')host=short('busy','工作中','正在处理当前会话。');
    append('agents',{id:'deepseek',name:'DeepSeek · 主聊天',purpose:'判断分流、直接读取或单步操作、澄清、建单、派单、接续、退回重建和最终汇报',...host});
    const coding=enabled('coding') && control.codingConfigured,transport=control.taskWorkers;
    if((refresh || this.probe?.revision!==config.revision || Date.now()-(this.probe?.at??0)>60000) && coding && transport){
      const transportStatus=transport.status();
      this.probe={at:Date.now(),revision:config.revision,workers:transportStatus.workers,providers:transportStatus.providers,resilience:transportStatus.resilience??null};
    }
    const workerRows=profiles(config);
    const roleCandidatesById=new Map(Object.keys(ROLE_LABELS).map(role=>[role,roleCandidates(config,role)]));
    const workerMeta=new Map(workerRows.map(row=>[row.id,{roles:[],priorities:{},fallbackTo:new Set()}]));
    for(const [role,rows] of roleCandidatesById){
      for(const [priority,row] of rows.entries()){
        const meta=workerMeta.get(row.id);if(!meta)continue;
        meta.roles.push(roleLabel(role));meta.priorities[role]=priority;
      }
      for(let i=0;i<rows.length-1;i++)workerMeta.get(rows[i].id)?.fallbackTo.add(rows[i+1].name);
    }
    const roleCandidatesView=new Map([...roleCandidatesById].map(([role,rows])=>[role,rows.map((row,index)=>({
      id:row.id,provider:row.provider,name:row.name,active:row.enabled!==false && rows.find(candidate=>candidate.enabled!==false)?.id===row.id,priority:index,capabilities:workerCapabilities(row),
    }))]));
    const publicWorkers=[];
    for(const row of workerRows){
      const roles=Object.keys(ROLE_LABELS).filter(role=>roleCandidatesById.get(role)?.some(candidate=>candidate.id===row.id));
      const active=roles.some(role=>roleCandidatesById.get(role)?.find(candidate=>candidate.enabled!==false)?.id===row.id);
      const provider=this.probe?.workers?.[row.id]??this.probe?.providers?.[row.provider] ?? {ready:false,reason:'provider-not-probed'};
      const meta=workerMeta.get(row.id)??{roles:[],priorities:{},fallbackTo:new Set()};
      const base=!coding||!row.enabled?off():!transport?disconnected():provider?.ready
        ?configured()
        :active?channelIssue(provider?.reason):short('unverified','待验证','备用渠道尚无近期成功回执。');
      const health=this.health(row.stamp,base);
      const providerInfo=PROVIDER_REGISTRY[row.provider]??PROVIDER_REGISTRY.custom;
      publicWorkers.push({id:row.id,provider:row.provider,providerLabel:providerInfo.label,name:row.name,purpose:providerInfo.description,active,enabled:row.enabled,
        roleNames:[...new Set(meta.roles)],rolePriorities:meta.priorities,priority:Object.values(meta.priorities).length?Math.min(...Object.values(meta.priorities)):null,
        capabilities:workerCapabilities(row),roleLabel:!row.enabled?'已关闭':active?'主用':roles.length?'备用':'未分配',fallbackTo:[...meta.fallbackTo],autoFailover:Boolean(meta.roles.length&&row.enabled),...(owner?{settings:settings(row)}:{}),...health});
    }
    const workerById=new Map(publicWorkers.map(row=>[row.id,row]));
    for(const [role,candidates] of roleCandidatesView){
      for(let i=0;i<candidates.length;i++){
        const worker=workerById.get(candidates[i].id);
        if(worker)candidates[i]={...candidates[i],state:worker.state,label:worker.label,enabled:worker.enabled};
        if(i<candidates.length-1)candidates[i].fallbackTo=candidates[i+1].name;
      }
    }
    const resilience=this.probe?.resilience??null;
    const roleViews=Object.entries(ROLE_LABELS).map(([id,label])=>({id,label,purpose:ROLE_DEFINITIONS[id].purpose,assignment:roleAssignmentStatus(config,id),candidates:roleCandidatesView.get(id)??[]}));
    const callable=x=>x.enabled!==false&&(usableState(x.state)||x.state==='unverified'&&(this.probe?.workers?.[x.id]??this.probe?.providers?.[x.provider])?.ready);
    const unavailableRoles=roleViews.filter(role=>!role.candidates.some(callable)).map(role=>role.id);
    const backupChains=roleViews.filter(role=>role.candidates.length>1&&role.candidates.slice(1).some(callable)).length;
    let failoverState='ready';
    if(!coding||!transport)failoverState='disabled';
    else if(resilience?.running)failoverState='repairing';
    else if(resilience?.lastRun?.trigger==='failure'&&resilience.lastRun.repaired>0)failoverState='switching';
    else if(unavailableRoles.length===roleViews.length)failoverState='blocked';
    else if(unavailableRoles.length)failoverState='degraded';
    const failoverLabels={disabled:'自动切换未接入',ready:'自动切换已开启',repairing:'自动修复中',switching:'正在切换备用渠道',degraded:'部分渠道异常',blocked:'暂无可用备用渠道'};
    const lastRun=resilience?.lastRun??null;
    const lastEvent=lastRun?{type:lastRun.trigger,at:lastRun.at,label:lastRun.repaired>0?'自动修复完成':lastRun.trigger==='failure'?'检测到渠道故障':'启动自检完成'}:null;
    const failover={enabled:failoverState!=='disabled',state:failoverState,label:failoverLabels[failoverState],summary:failoverState==='blocked'?'已保留当前任务现场，等待处理':backupChains+' 条备用链可用',roles:roleViews,lastEvent,
      escalation:resilience?.escalation?{at:resilience.escalation.at,reason:resilience.escalation.reason,roles:resilience.escalation.roles??[]}:null};
    for(const row of publicWorkers)append('agents',row);
    const installed=new Map(entries.map(x=>[x.id,x]));
    const placed=new Set();
    const place=(moduleId,ch,ext,manual)=>{
      if(ext)placed.add(ext.id);
      const binding=ch.binding??ext?.id??null,profile=binding&&config.imageProfiles?.[binding];
      const on=config.switches?.[ch.id]!==false && (!binding||config.switches?.['ext.'+binding]!==false);
      let base;
      if(!on || config.switches?.[moduleId]===false || (profile && !enabled('media')))base=off();
      else if(profile && !profile.secret)base=short('unavailable','待填密钥','请在桌面「配置生图接口」中填写密钥。');
      else if(profile && !profile.model)base=short('unavailable','待选模型','密钥已保存，请在桌面设置中选择模型。');
      else base=!ext?disconnected():ext.active?configured():off();
      const evidenceId=ext?'ext.'+ext.id+(profile?'.'+profile.stamp:''):null;
      append(moduleId,{...ch,manual,binding,tool:ext?.tool??null,enabled:on,
         ...(ext?.moduleId==='video-motion'?{generatesMotion:true}:{}),...(profile?{imageSettings:imageSettings(profile)}:{}),
        ...(evidenceId?this.health(evidenceId,base):base)});
    };
    for(const ch of config.channels)if(byId.has(ch.moduleId))place(ch.moduleId,ch,installed.get(ch.binding),true);
    for(const ext of entries)if(!placed.has(ext.id) && !(config.removedBindings??[]).includes(ext.id)){
      const group=byId.has(ext.moduleId)?ext.moduleId:'extensions';
      if(!byId.has(group)){
        const other={id:group,name:'其他扩展',purpose:'已注册的其他能力',channels:[],custom:false,enabled:config.switches?.[group]!==false};
        byId.set(group,other);modules.push(other);
      }
      place(group,{id:'ext.'+ext.id,name:ext.label,purpose:ext.description},ext,false);
    }
    for(const m of modules){
      m.counts={total:m.channels.length,available:0,busy:0,unverified:0,unavailable:0,disabled:0};
      for(const channel of m.channels)m.counts[channel.state]++;
    }
    return {editable:owner,revision:config.revision,checkedAt:now(),modules,bindings:entries.map(e=>({id:e.id,name:e.label,tool:e.tool})),providers:Object.entries(PROVIDER_REGISTRY).map(([id,meta])=>({id,label:meta.label,description:meta.description,modes:meta.modes})),failover};
  }
}
