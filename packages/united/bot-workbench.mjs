import {need, panelAuthority} from './bot-authority.mjs';

const method = (service,key) => typeof service?.[key] === 'function' ? service[key].bind(service) : null;
function petStatus(control) {
  try { return control.petLink?.status()?.attached ? '已连接' : '未连接'; }
  catch { return '状态未知'; } // A failed optional pet must not discard the reminder receipt.
}

// Composition root: bind host services here. Each handler receives only its own ports.
// A detail request never enumerates its siblings or loads their implementations.
const features = new Map(Object.entries({
  goals: {
    name:'目标推进', hint:'创建、暂停或继续', load:()=>import('./bot-goals.mjs'),
    connect:host=>{
      const boardAction=method(host.goals,'boardAction'), statusForPanel=method(host.goals,'statusForPanel');
      return boardAction && statusForPanel && {boardAction,statusForPanel};
    },
  },
  notices: {
    name:'提醒与桌宠', hint:'提醒、免打扰与已读确认', flags:['pet'], load:()=>import('./bot-notices.mjs'),
    connect:(_,c)=>method(c?.notices,'manage') && {service:c.notices,petStatus:()=>petStatus(c)},
  },
  health: {
    name:'网络连接自检', hint:'检查代理与连接，不验证模型调用', load:()=>import('./bot-health.mjs'),
    connect:(_,c,op)=>method(c?.channelSelfHeal,'runOnce') && (op==='check'||method(c.channelSelfHeal,'status')) && c.channelSelfHeal,
  },
  maintenance: {
    name:'系统维护', hint:'查看故障、核对提案与处理修复', load:()=>import('./bot-maintenance.mjs'),
    connect:(_,c)=>method(c?.maintenance,'manage') && c.maintenance,
  },
  skills: {
    name:'工作区技能', hint:'查看技能详情与来源', load:()=>import('./bot-skills.mjs'),
    connect:host=>{
      const catalog=host.ctx.get('skills');
      return method(catalog,'list') && method(catalog,'get') && catalog;
    },
  },
  plugins: {
    name:'已装插件', hint:'查看详情与启停', load:()=>import('./bot-plugins.mjs'),
    connect:(host,c,op)=>{
      const manager=host.ctx.get('pluginManager');
      return method(manager,'listPlugins') && (!['set_bundle','inspect_bundle'].includes(op)||method(manager,'listBundles'))
        && {manager,setPlugin:method(c,'managePluginFromPanel')};
    },
  },
}));

export function botCatalog(host) {
  const control=host.ctx.get('yunshuControl'), entries=[];
  for (const [id,feature] of features) {
    // An optional provider can fail during activation. Other entries still work.
    try {
      if (feature.connect(host,control)) entries.push({id,name:feature.name,hint:feature.hint});
    } catch { /* Requesting this feature directly retains the original service error. */ }
  }
  return entries;
}

export async function botDetail(host,agent,p,signal) {
  need(host.ctx.invocation?.peer?.principal?.kind==='owner','仅桌面所有者可操作。');
  signal?.throwIfAborted();
  need(p && [Object.prototype,null].includes(Object.getPrototypeOf(p)) && Object.hasOwn(p,'id') && features.has(p.id),'未知 Bot 功能。');
  const feature=features.get(p.id), control=host.ctx.get('yunshuControl');
  for (const flag of ['master','tasks',...(feature.flags??[])])
    need(control?.enabled?.(flag)!==false,'这项功能已关闭，请先在功能开关中启用。');
  const {operations,handle}=await feature.load();
  const hasOp=Object.hasOwn(p,'operation');
  need(!hasOp || (typeof p.operation==='string' && Object.hasOwn(operations,p.operation)),'此入口不支持该操作。');
  const allowed=hasOp ? operations[p.operation] : [];
  need(Object.keys(p).every(k=>['id','operation',...allowed].includes(k)),'此操作包含未允许的参数。');
  const ports=feature.connect(host,control,p.operation);
  need(ports,'此功能尚未接入。');
  signal?.throwIfAborted();
  const authority=panelAuthority(host,agent,p.id,()=>host.ctx.get('agents'));
  const data=await handle(ports,{agent,p,signal,authority});
  // Keep the existing desktop wire contract; handlers own only their part of it.
  return {toggle:null,policy:null,goals:[],proposals:[],items:[],detail:null,actions:[],feedback:'',result:null,
    ...data,lines:(data.lines??[]).filter(Boolean).slice(0,150)};
}
