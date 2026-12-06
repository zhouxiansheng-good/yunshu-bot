import { randomUUID } from 'node:crypto';
import { readFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { WindowsKeyProtection } from '../windows-key-protection.mjs';

/**
 * Provider metadata is deliberately separate from role assignment. A member
 * answers "who/how"; a role answers "when/for what". This keeps adding a new
 * compatible channel from silently changing an existing route.
 */
export const PROVIDER_REGISTRY = Object.freeze({
  claude: {label:'Claude Code', description:'本机或 Messages 接口', adapter:'claude', modes:['local','api']},
  codex: {label:'GPT · Codex', description:'本机或 Responses 接口', adapter:'codex', modes:['local','api']},
  gpt: {label:'GPT', description:'Responses 接口', adapter:'codex', modes:['api']},
  deepseek: {label:'DeepSeek', description:'DeepSeek 兼容渠道', adapter:'claude', modes:['api']},
  kimi: {label:'Kimi', description:'Kimi 兼容渠道', adapter:'claude', modes:['api']},
  custom: {label:'自定义兼容渠道', description:'Messages 兼容接口', adapter:'claude', modes:['api']},
});

export const ROLE_DEFINITIONS = Object.freeze({
  plan: {label:'规划', purpose:'拆解目标、列出文件范围和验收步骤'},
  review: {label:'独立审核', purpose:'核对规划、交付文件和验收结果'},
  execute: {label:'执行', purpose:'按规划修改文件并交回交付回执'},
});

// Kept as a compatibility export for older callers. It is not used as the
// role configuration source anymore.
export const workerRoles = Object.fromEntries(Object.entries(PROVIDER_REGISTRY).map(([id, meta]) =>
  [id, [meta.label, meta.description]]));

const check=(ok,msg)=>{if(!ok)throw Error(msg);};
const providerMeta=provider=>PROVIDER_REGISTRY[provider]??PROVIDER_REGISTRY.custom;
export const workerAdapter=row=>providerMeta(row.provider).adapter;


export const CAPABILITY_LABELS = Object.freeze({
  plan:'规划',review:'独立审核',listenNarration:'独立听取旁白波形',unknownReviewCapability:'未接入的专用审核',executeText:'文字交付',executeFiles:'文件读写',
  executeCommands:'命令执行与退出码回执',executeRemovals:'精确删除',executeDirectories:'目录级操作',
});
const FULL_EXECUTION_REQUIREMENTS=['executeText','executeFiles','executeCommands','executeRemovals','executeDirectories'];

/** Adapter capability, not model advertising. Messages transports currently do
 * not expose command tools or a verifiable command event journal. */
export function workerCapabilities(row){
  const nativeCommands=workerAdapter(row)==='codex';
  // All existing role-runner transports carry text, not audio review observations.
  // This is an adapter property: a profile label or claimed capability cannot enable it.
  const values={plan:true,review:true,listenNarration:false,executeText:true,executeFiles:true,
    executeCommands:nativeCommands,executeRemovals:nativeCommands,executeDirectories:nativeCommands};
  return {...values,label:nativeCommands?'完整执行':'文字与文件执行',
    summary:nativeCommands?'支持规划、审核、文字、文件、命令回执、精确删除和目录操作。':
      '支持规划、审核、文字和文件读写；尚未接入命令退出码回执、精确删除和目录级操作。'};
}
export function executionRequirements(plan={}){
  const required=['executeText'];
  if(plan.files?.length)required.push('executeFiles');
  if(plan.requiresCommands||plan.checks?.length)required.push('executeCommands');
  if(plan.removeFiles?.length||plan.removeEmptyDirs?.length)required.push('executeRemovals');
  if(plan.directoryRenames?.length||plan.directoryCreates?.length)required.push('executeDirectories');
  return required;
}
export function reviewRequirements(contract){
  if(contract===undefined || contract===null)return ['review'];
  return ['review',contract==='independent_audio_review' || contract==='independent-narration-listening/v1'?
    'listenNarration':'unknownReviewCapability'];
}
export function workerEligibility(row,role,plan={},reviewContract=plan.reviewCapability){
  const capabilities=workerCapabilities(row);
  const required=role==='execute'?executionRequirements(plan):role==='review'?reviewRequirements(reviewContract):Object.hasOwn(ROLE_DEFINITIONS,role)?[role]:[];
  const missing=required.filter(key=>!capabilities[key]);
  const allowed=required.length>0 && row.enabled!==false && missing.length===0;
  return {allowed,required,missing,reason:row.enabled===false?'成员已关闭。':missing.length?
    '缺少'+missing.map(key=>CAPABILITY_LABELS[key]).join('、')+'能力。':required.length?'':'未知协作角色。'};
}

/** A role is assignable when its basic work has an enabled member. Command
 * capability belongs to the task contract, not a blanket Codex requirement:
 * text-only DeepSeek/Kimi routes remain valid and advertise their limitations. */
export function roleAssignmentStatus(c,role,workerIds=roleWorkerIds(c,role)){
  const byId=new Map(profiles(c).map(row=>[row.id,row]));
  const rows=workerIds.map(id=>byId.get(id)).filter(Boolean).filter(row=>row.enabled!==false);
  const required=role==='execute'?['executeText']:[role];
  const eligible=rows.filter(row=>required.every(key=>workerCapabilities(row)[key]));
  const full=rows.filter(row=>FULL_EXECUTION_REQUIREMENTS.every(key=>workerCapabilities(row)[key]));
  const assignable=Object.hasOwn(ROLE_DEFINITIONS,role) && eligible.length>0;
  const limitations=role==='execute'?FULL_EXECUTION_REQUIREMENTS.filter(key=>!rows.some(row=>workerCapabilities(row)[key])).map(key=>CAPABILITY_LABELS[key]):[];
  return {assignable,requiredCapabilities:[...required],eligibleWorkerIds:eligible.map(row=>row.id),
    ...(role==='execute'?{fullExecution:full.length>0,fullExecutionWorkerIds:full.map(row=>row.id),limitations,
      summary:full.length?'此执行链包含完整执行成员，按每张工单的能力需求选择。':
        '此执行链支持文字和文件交付；命令回执、精确删除或目录操作任务需添加相应能力的备用成员。'}:{}),
    reason:assignable?'':(ROLE_DEFINITIONS[role]?.label??'角色')+'至少需要一个具备该角色能力的已启用成员。'};
}
function requireRoleAssignment(c,role,ids){
  const status=roleAssignmentStatus(c,role,ids);check(status.assignable,status.reason);
}

function defaultWorkers(){
  return [
    {id:'claude',provider:'claude',name:'Claude Code',mode:'local',enabled:true,model:'',executable:'',home:'',endpoint:'',stamp:'claude'},
    {id:'codex',provider:'codex',name:'GPT · Codex',mode:'local',enabled:true,model:'',executable:'',home:'',endpoint:'',stamp:'codex'},
  ];
}
function providerFirst(c,provider){
  const rows=profiles(c);
  const selectedId=c.selected?.[provider];
  return rows.find(row=>row.id===selectedId&&row.provider===provider) ??
    rows.find(row=>row.provider===provider&&row.enabled!==false) ?? rows.find(row=>row.provider===provider) ?? null;
}
function legacyRoleIds(c,role){
  const order=Array.isArray(c.roleProviderOrder?.[role])?c.roleProviderOrder[role]:
    role==='execute'?['codex']:['claude','codex'];
  return order.flatMap(provider=>{
    const rows=profiles(c).filter(r=>r.provider===provider),first=selected(c,provider);
    return first?[first.id,...rows.filter(r=>r.id!==first.id).map(r=>r.id)]:[];
  });
}
function rawRoleIds(c,role){
  const direct=c.roles?.[role]?.workers;
  if(Array.isArray(direct))return direct;
  const legacy=c.roleWorkers?.[role];
  if(Array.isArray(legacy))return legacy;
  return legacyRoleIds(c,role);
}

export function profiles(c={}){
  const rows=Array.isArray(c.workers)?c.workers:defaultWorkers();
  return rows.map(row=>({
    ...row,
    provider:typeof row.provider==='string'&&PROVIDER_REGISTRY[row.provider]?row.provider:'custom',
    mode:row.mode==='api'?'api':'local',
    enabled:row.enabled!==false,
    name:row.name||providerMeta(row.provider).label,
    model:row.model??'', executable:row.executable??'', home:row.home??'', endpoint:row.endpoint??'',
  }));
}

// One directory read for all stages. Do not filter missing/disabled primaries into a backup.
export function goalPrimaryRoutes(c){
  const rows=c?profiles(c):[];
  return Object.fromEntries(['plan','execute','review'].map(stage=>{
    const id=c?rawRoleIds(c,stage)[0]:null,matches=rows.filter(r=>r.id===id);
    const row=matches.length===1&&matches[0].enabled?matches[0]:null;
    return [stage,row?.stamp?{memberId:row.id,connectionStamp:row.stamp,provider:row.provider,adapter:workerAdapter(row)}:null];
  }));
}

// Freeze the full ordered role chain for goal admission. The first enabled
// member remains the primary; later entries are named backups only.
export function goalRouteCandidates(c){
  const rows=c?profiles(c):[];
  return Object.fromEntries(['plan','execute','review'].map(stage=>{
    const ids=rawRoleIds(c,stage),primary=rows.find(row=>row.id===ids[0]);
    // A missing or disabled pinned primary is a reauthorization hold; never
    // promote the next enabled row into the primary slot.
    if(!primary||!primary.enabled)return [stage,[]];
    return [stage,roleCandidates(c,stage).filter(row=>row.enabled).map(row=>({
      memberId:row.id,connectionStamp:row.stamp,provider:row.provider,adapter:workerAdapter(row)
    }))];
  }));
}
export function roleWorkerIds(c,role){
  const rows=profiles(c),known=new Set(rows.map(row=>row.id));
  return [...new Set(rawRoleIds(c,role).filter(id=>known.has(id)))];
}

export function roleCandidates(c,role,{enabledOnly=false}={}){
  const rows=profiles(c),byId=new Map(rows.map(row=>[row.id,row]));
  return roleWorkerIds(c,role).map(id=>byId.get(id)).filter(Boolean).filter(row=>!enabledOnly||row.enabled);
}

export function selectedForRole(c,role){
  return roleCandidates(c,role).find(row=>row.enabled) ?? roleCandidates(c,role)[0] ?? null;
}

export function roleRouting(c={}){
  return Object.fromEntries(Object.entries(ROLE_DEFINITIONS).map(([id,meta])=>[id,{
    ...meta,workers:roleWorkerIds(c,id),candidates:roleCandidates(c,id).map(row=>({...row,capabilities:workerCapabilities(row)})),assignment:roleAssignmentStatus(c,id),
  }]));
}

export function ensureRouting(c){
  c.roles??={};
  for(const role of Object.keys(ROLE_DEFINITIONS)){
    const workers=roleWorkerIds(c,role);
    c.roles[role]={label:ROLE_DEFINITIONS[role].label,purpose:ROLE_DEFINITIONS[role].purpose,workers};
  }
  return c.roles;
}

export function selected(c,provider){
  return Object.hasOwn(c.selected??{},provider)?profiles(c).find(x=>x.id===c.selected[provider]&&x.provider===provider)??null:providerFirst(c,provider);
}
export function settings(row){
  const {secret,stamp,...fields}=row;
  return {...fields,capabilities:workerCapabilities(row),hasKey:Boolean(secret),providerLabel:providerMeta(row.provider).label,providerDescription:providerMeta(row.provider).description};
}
function address(raw){
  let u;
  try{u=new URL(raw);}catch{throw Error('请填写完整的接口地址。');}
  check((u.protocol==='https:' || u.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(u.hostname)) &&
    !u.username&&!u.password&&!u.search&&!u.hash,'请使用 HTTPS 或本机 HTTP 地址，密钥单独填写。');
  return u.href.replace(/\/$/u,'');
}
export async function prepareWorker(p,signal){
  if(p.action!=='worker')return p;
  check(['local','api'].includes(p.mode)&&Object.hasOwn(PROVIDER_REGISTRY,p.provider),'请选择已注册的成员提供方。');
  check(providerMeta(p.provider).modes.includes(p.mode),'这个提供方不支持所选连接方式。');
  const endpoint=p.mode==='api'?address(p.endpoint):'';
  const key=p.apiKey??'';
  check(typeof key==='string' && key.length<=2048 && !/[^\x21-\x7e]/u.test(key),'密钥含有无效字符。');
  const sealed=key&&p.mode==='api'?await new WindowsKeyProtection().protect(JSON.stringify([p.provider,endpoint,key]),signal):null;
  return {...p,endpoint,apiKey:undefined,sealed};
}
function applyWorkerEdit(c,p){
  const rows=c.workers??=profiles(c),old=rows.find(x=>x.id===p.id);
  c.selected??={};
  ensureRouting(c);
  if(p.action==='role'){
    ensureRouting(c);
    check(Object.hasOwn(ROLE_DEFINITIONS,p.role) && Array.isArray(p.workerIds),'角色配置无效。');
    const known=new Set(rows.map(row=>row.id));
    const workerIds=[...new Set(p.workerIds.filter(id=>typeof id==='string'&&known.has(id)))];
    check(workerIds.length===p.workerIds.length && workerIds.length>0,'每个角色至少需要一个成员。');
    check(workerIds.every(id=>rows.find(row=>row.id===id)?.enabled!==false),'角色不能选用已关闭的成员。');
    requireRoleAssignment(c,p.role,workerIds);
    c.roles[p.role].workers=workerIds;
    return;
  }
  if(p.action==='worker'){
    check(!p.id || old?.provider===p.provider,'原成员提供方已变化，请刷新。');
    check(Object.hasOwn(PROVIDER_REGISTRY,p.provider),'请选择已注册的成员提供方。');
    check(providerMeta(p.provider).modes.includes(p.mode),'这个提供方不支持所选连接方式。');
    const name=p.name?.trim(),model=(p.model??'').trim(),executable=(p.executable??'').trim(),home=p.mode==='local'?(p.home??'').trim():'';
    check(name && name.length<=48 && !rows.some(x=>x.id!==p.id&&x.provider===p.provider&&x.name===name),'请填写唯一的成员名称。');
    check(model.length<=160 && !/[\r\n\0]/u.test(model),'请填写有效的模型名称。');
    for(const path of [home,executable])check(!path || isAbsolute(path)&&!/[\r\n\0]/u.test(path),'客户端和配置目录需填写绝对路径。');
    if(executable)check(existsSync(executable)&&statSync(executable).isFile()&&(process.platform!=='win32'||/\.exe$/iu.test(executable)),'请选择已安装的客户端可执行文件。');
    if(home)check(existsSync(home)&&statSync(home).isDirectory(),'找不到客户端配置目录。');
    const auth=workerAdapter(p)==='claude' && (p.auth==='bearer'||p.provider!=='claude')?'bearer':'key';
    const secret=p.mode==='api'?(p.sealed || (old?.endpoint===p.endpoint && old?.secret)):null;
    check(p.mode==='local'||secret,'新接口或更换地址后需要填写该地址的密钥。');
    const connection={model,executable,home,mode:p.mode,endpoint:p.endpoint,auth};
    const same=old && !p.sealed && Object.entries(connection).every(([k,v])=>old[k]===v);
    const row={id:p.id||'worker-'+randomUUID(),provider:p.provider,name,model,executable,home,mode:p.mode,endpoint:p.endpoint,auth,enabled:old?.enabled??true,secret:secret||null,stamp:same?old.stamp:randomUUID()};
    if(old)Object.assign(old,row);else rows.push(row);
    // New members are intentionally not inserted into any role. This prevents
    // a harmless directory edit from changing the next task's executor.
    ensureRouting(c);
    return;
  }
  check(old,'成员已移除，请刷新。');
  if(p.action==='use-worker'){
    check(old.enabled,'请先启用这个成员。');
    check(Object.hasOwn(ROLE_DEFINITIONS,p.role),'请在角色分工中明确选择规划、执行或独立审核；全局选用不会改变角色。');
    const ids=[old.id,...roleWorkerIds(c,p.role).filter(id=>id!==old.id)];
    requireRoleAssignment(c,p.role,ids);
    c.roles[p.role].workers=ids;
  }
  else if(p.action==='switch-worker'){
    check(typeof p.value==='boolean','开关值无效。');
    old.enabled=p.value;
    if(!p.value)for(const role of Object.keys(ROLE_DEFINITIONS)){
      if(roleWorkerIds(c,role).includes(old.id))requireRoleAssignment(c,role,roleWorkerIds(c,role));
    }
  } else if(p.action==='remove-worker'){
    for(const role of Object.keys(ROLE_DEFINITIONS)){
      const ids=roleWorkerIds(c,role).filter(id=>id!==old.id);
      check(ids.length>0,'不能移除 '+ROLE_DEFINITIONS[role].label+' 的唯一成员。');
      if(roleWorkerIds(c,role).includes(old.id))requireRoleAssignment(c,role,ids);
      if(c.roles?.[role])c.roles[role].workers=ids;
    }
    if(selected(c,old.provider)?.id===old.id)c.selected[old.provider]=null;
    c.workers=rows.filter(x=>x!==old);
  }else throw Error('未知成员操作。');
}


/** Validate on a detached config: failed role edits must not leave half-applied
 * arrays for callers that keep the in-memory directory snapshot. O(n) members. */
export function editWorkers(c,p){
  const next=structuredClone(c);
  applyWorkerEdit(next,p);
  for(const key of Object.keys(c))delete c[key];
  Object.assign(c,next);
}

export function bindings(directory,peer,claude,worker){
  const c=directory.config(),routes={codex:selected(c,'codex'),claude:selected(c,'claude')};
  if(worker)routes[workerAdapter(worker)]=worker;
  function config(provider,base){
    const r=routes[provider];
    if(!r?.enabled)return base;
    const value={...base};
    if(r.model)value.model=r.model;
    if(r.executable)value[provider==='codex'?'codexPath':'claudePath']=r.executable;
    const home=r.mode==='api'?join(directory.root,'clients',r.id):r.home;
    if(home)value[provider==='codex'?'codexHome':'home']=home;
    if(r.mode==='api'){
      value.channelRef={file:directory.file,id:r.id,stamp:r.stamp,provider:r.provider,adapter:provider,byId:Boolean(worker),endpoint:r.endpoint};
      if(provider==='codex')value.sandboxSourceHome=base.codexHome;
      if(provider==='codex')value.extraArgs=['-c','model_provider="yunshu_channel"','-c','model_providers.yunshu_channel.name="Yunshu"','-c','model_providers.yunshu_channel.wire_api="responses"','-c','model_providers.yunshu_channel.env_key="YUNSHU_CHANNEL_KEY"','-c','model_providers.yunshu_channel.base_url='+JSON.stringify(r.endpoint)];
    }
    return value;
  }
  return {routes,peer:{...peer,config:config('codex',peer.config)},claude:config('claude',claude)};
}
export async function connectionEnv(config,signal){
  const ref=config.channelRef;
  if(!ref)return {};
  const current=JSON.parse(readFileSync(ref.file,'utf8'));
  const row=ref.byId?profiles(current).find(r=>r.id===ref.id&&r.provider===ref.provider):selected(current,ref.provider);
  check(row?.enabled && row.id===ref.id && row.stamp===ref.stamp && row.endpoint===ref.endpoint,'渠道配置已更改，请核对后接续。');
  const key=await workerApiKey(row,signal);
  const {provider,endpoint}=row;
  mkdirSync((ref.adapter??provider)==='codex'?config.codexHome:config.home,{recursive:true});
  return (ref.adapter??provider)==='codex'?{YUNSHU_CHANNEL_KEY:key}:{ANTHROPIC_BASE_URL:endpoint,ANTHROPIC_AUTH_TOKEN:row.auth==='bearer'?key:'',ANTHROPIC_API_KEY:row.auth==='bearer'?'':key,CLAUDE_CODE_OAUTH_TOKEN:'',CLAUDE_CODE_USE_BEDROCK:'0',CLAUDE_CODE_USE_VERTEX:'0',CLAUDE_CODE_USE_FOUNDRY:'0'};
}

export async function workerApiKey(row,signal){
  const [provider,endpoint,key]=JSON.parse(await new WindowsKeyProtection().unprotect(row.secret,signal));
  check(provider===row.provider && endpoint===row.endpoint && typeof key==='string' && /^[\x21-\x7e]{1,2048}$/u.test(key),
    '密钥与当前接口不匹配。');
  return key;
}
