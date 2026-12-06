import {receipt} from './channel-artifact-receipt.mjs';
import {isAbsolute} from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { enabled, preferences, labels, onChange } from './policy.mjs';
import { requireWorkspaceWrite } from '../workspace-permission.mjs';

const idPattern=/^[a-z][a-z0-9._-]{1,80}$/;
const toolPattern=/^yunshu_ext_[a-z][a-z0-9_]{1,45}$/;
const external=id=>id==='bridge.qq.send'||id==='bridge.wechat.send';
const outboxRequired=()=>{throw Object.assign(Error('外部渠道必须先经过原单发件箱。'),{code:'OUTBOX_REQUIRED'});};
const liveClaim=live=>{if(typeof live!=='function'||live()!==true)throw Object.assign(Error('外发授权已失效。'),{code:'OUTBOX_LIVE_BINDING_REQUIRED'});};
const output={schema:{type:'json'},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}],
  presentationMeta:(_args,value)=>({yunshuExtension:{capability:value.capability,artifacts:value.artifacts}})};
export class ExtensionRegistry {
  entries=new Map();
  #claimedRunners=new Map();
  constructor(observe=(_id,fn)=>fn(),permits=()=>true) {this.observe=observe;this.permits=permits;this.listeners=new Set();this.runners=new Map();}
  refresh(){for(const notify of this.listeners)notify();}
  list(){return [...this.entries.values()].map(x=>({...x,active:this.active(x)}));}
  active(x){return enabled(x.group) && preferences()['ext.'+x.id]!==false && this.permits(x);}
  async run(id,args,exec={}) {
    if(external(id))outboxRequired();
    const runner=this.runners.get(id);
    if(typeof runner!=='function')throw Error('扩展未提供可调用的宿主适配器。');
    return runner(args,exec);
  }
  async runClaimedExternal(id,args,exec={},live) {
    if(!external(id))throw Object.assign(Error('不是具名外部渠道桥。'),{code:'EXTERNAL_ROUTE_INVALID'});
    liveClaim(live);
    const runner=this.#claimedRunners.get(id);
    if(typeof runner!=='function')throw Error('扩展未提供可调用的宿主适配器。');
    const result=await runner(args,exec,live);
    return result;
  }
  register(owner,spec) {
    if (!owner?.tools?.register||!owner?.effect||!idPattern.test(spec?.id)||!toolPattern.test(spec.tool)||
        !Object.hasOwn(labels,spec.group)||spec.group==='master'||typeof spec.label!=='string'||!spec.label.trim()||
        spec.label.length>48||typeof spec.description!=='string'||!spec.description.trim()||spec.description.length>400||
        !spec.parameters||typeof spec.run!=='function')throw Error('扩展注册信息不完整。');
    if(this.entries.has(spec.id)||this.list().some(x=>x.tool===spec.tool))throw Error('扩展或工具名已经注册。');
    const entry={id:spec.id,label:spec.label,group:spec.group,description:spec.description,tool:spec.tool,tools:[spec.tool],
      moduleId:idPattern.test(spec.moduleId??'')?spec.moduleId:null};
    const calls=new Set();
    const canRun=()=>this.entries.get(entry.id)===entry && this.active(entry);
    const invoke=async(args,exec,live)=>{
      if(!canRun())throw Error('扩展已关闭或已卸载。');
      const session=exec.agent?.session;
      if(!session?.id || !isAbsolute(session.header?.cwd||''))throw Error('扩展需要已选定的会话工作区。');
      if(spec.requiresWorkspaceWrite===true) requireWorkspaceWrite(owner,exec);
      const abort=new AbortController(),signal=AbortSignal.any([abort.signal,exec.signal]);calls.add(abort);
      try {
        signal.throwIfAborted();
        // Recheck inside observe(), immediately before the actual bridge call.
        if(external(entry.id))liveClaim(live);
        const value=await spec.run(args,{sessionId:session.id,cwd:session.header.cwd,signal});
        signal.throwIfAborted();if(!canRun())throw Error('扩展已关闭。');
        return {capability:entry.id,...await receipt(value,session.header.cwd,signal)};
      } finally {calls.delete(abort);}
    };
    const observed=(args,exec,live)=>this.observe(entry.id,()=>invoke(args,exec,live));
    const direct=external(entry.id)?outboxRequired:observed;
    const definition=defineTool({name:entry.tool,description:entry.description,parameters:spec.parameters,output,execute:direct});
    const unregister=owner.tools.register(definition,{when:canRun});
    this.entries.set(entry.id,entry);
    this.runners.set(entry.id,direct);
    if(external(entry.id))this.#claimedRunners.set(entry.id,observed);
    const stop=()=>{for(const c of calls)c.abort();};
    const check=()=>{if(!canRun())stop();};
    this.listeners.add(check);
    const off=onChange(owner,check);
    const dispose=()=>{if(this.entries.get(entry.id)===entry){this.entries.delete(entry.id);this.runners.delete(entry.id);this.#claimedRunners.delete(entry.id);this.listeners.delete(check);stop();off();unregister();}};
    owner.effect(()=>dispose);return dispose;
  }
}
