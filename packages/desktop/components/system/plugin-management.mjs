import { createHash, randomUUID } from 'node:crypto';
import { open, lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { approveEscalation } from '@deepseek-ai/dsh-sandbox';

const actions = {
  list_plugins: [], list_bundles: [],
  inspect: ['source','package','version','path'],
  install: ['source','package','version','path','enabled','requestId','approvedBuilds'],
  update: ['package','version','requestId'], remove: ['package'],
  set_plugin: ['entryId','enabled'], set_bundle: ['package','enabled'],
  cancel_install: ['requestId']
};
export const pluginManagementParameters = {
  action: {type:'string',enum:Object.keys(actions),required:true},
  source: {type:'string',enum:['local','official','registry'],description:'For inspect/install. local uses a workspace package directory or .tgz; registry inspect can resolve a package version, while install requires the exact resolved version; official uses the Host catalog.'},
  package: {type:'string',description:'Exact npm package name, including @scope/name when scoped. No URLs, aliases or command arguments.'},
  version: {type:'string',description:'Exact semantic version; ranges, tags and Git specs are not accepted. Required for registry install, update and local .tgz identity. Omit for registry inspect to discover the current exact version.'},
  path: {type:'string',description:'For local: directory or .tgz within the active workspace, relative or absolute. The installer never extracts or executes it itself.'},
  entryId: {type:'string',description:'Exact Host entry ID from list_plugins.'},
  enabled: {type:'boolean',description:'Required for set_plugin/set_bundle; installation defaults to enabled.'},
  requestId: {type:'string',description:'Installation/update request ID. Reuse it only to read the same operation or cancel it. Returned IDs belong to this conversation.'},
  approvedBuilds: {type:'array',items:{type:'string'},description:'Install only: exact package names from the last pendingBuilds, and only after the user explicitly approves running those installation scripts. General installation permission does not approve scripts. Existing approvals need no repeat confirmation.'}
};
export const parameters = pluginManagementParameters;

const need = (ok, message) => { if (!ok) throw Error(message); };
const packageName = value => typeof value === 'string' && value.length <= 214 &&
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(value);
const exactVersion = value => typeof value === 'string' && value.length <= 160 &&
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/u.test(value);
const requestId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/u.test(value);
const digest = value => createHash('sha256').update(value).digest('hex');
const publicCode = value => typeof value === 'string' && /^[a-z0-9_-]{1,80}$/u.test(value) ? value : 'operation-error';
const managers = new WeakMap();
async function hostCall(manager, method, ...args) {
  try { return await manager[method](...args); }
  catch { throw Error('宿主插件管理服务未能完成此操作，请核对本机插件管理记录。'); }
}
function records(manager, session) {
  let sessions = managers.get(manager);
  if (!sessions) managers.set(manager, sessions = new WeakMap());
  let record = sessions.get(session);
  if (!record) sessions.set(session, record = {requests:new Map(),pendingBuilds:[]});
  return record;
}
function validate(args) {
  need(args && Object.hasOwn(actions,args.action), '未知插件管理操作。');
  need(Object.keys(args).every(key => key === 'action' || actions[args.action].includes(key)), '该操作包含不支持的字段。插件安装不接受命令、URL 或任意安装参数。');
  if (args.package !== undefined) need(packageName(args.package), '请填写准确的 npm 包名。');
  if (args.version !== undefined) need(exactVersion(args.version), '请填写精确版本号，不能使用版本范围或标签。');
  if (args.enabled !== undefined) need(typeof args.enabled === 'boolean', '启停值必须为布尔值。');
  if (args.requestId !== undefined) need(requestId(args.requestId), '安装请求编号无效。');
  if (args.action === 'inspect' || args.action === 'install') {
    need(['local','official','registry'].includes(args.source), '请选择 local、official 或 registry 安装来源。');
    need(args.source === 'local' ? typeof args.path === 'string' && args.path.length <= 2000 &&
      args.path.trim() && !/[\r\n\0]/u.test(args.path) : args.package && args.path === undefined, '安装来源与包名或路径不匹配。');
    if (args.source === 'registry' && args.action === 'install') need(args.version, '注册表安装必须指定精确版本。');
  }
  if (['update','remove','set_bundle'].includes(args.action)) need(args.package, '请填写已安装的准确包名。');
  if (args.action === 'update') need(args.version, '更新必须指定精确版本。');
  if (['set_plugin','set_bundle'].includes(args.action)) need(typeof args.enabled === 'boolean', '请填写要保存的启停值。');
  if (args.action === 'set_plugin') need(typeof args.entryId === 'string' && args.entryId.length <= 256 &&
    /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/u.test(args.entryId), '请使用列表中准确的插件条目编号。');
  if (args.action === 'cancel_install') need(args.requestId, '请提供本会话返回的安装请求编号。');
  if (args.approvedBuilds !== undefined) need(Array.isArray(args.approvedBuilds) && args.approvedBuilds.length <= 32 &&
    args.approvedBuilds.every(packageName) && new Set(args.approvedBuilds).size === args.approvedBuilds.length,
  '构建授权只接受 pendingBuilds 中明确获准的包名。');
}

async function authorization(ctx, args, exec) {
  const policy = ctx.get('sandboxPolicy')?.resolve({session:exec.agent.session});
  need(policy && ['read-only','workspace-write','danger-full-access'].includes(policy.mode), '无法读取宿主安装权限。');
  // Same permission seam as the official plugin_manager tool. No service call
  // receives the authority merely because it runs inside this Host process.
  await approveEscalation({requestedMode:'danger-full-access',effectiveMode:policy.mode,
    subject:'plugin management operation',
    justification:'云舒插件管理 '+JSON.stringify(args)+'。修改影响当前 profile 的全部会话，安装的宿主插件在工作区沙箱之外运行。'}, {
    approver:ctx.get('approval'),agent:exec.agent,callId:exec.callId,
    toolName:'yunshu_plugin_manage',signal:exec.signal
  });
  exec.signal.throwIfAborted();
}
function safeBundle(row) {
  return {package:row.name,version:exactVersion(row.version)?row.version:null,
    official:row.official === true,installed:row.installed === true,enabled:row.enabled === true,
    availability:row.availability,removable:row.removable === true,update:row.update ?? null,
    readOnlyReason:row.readOnlyReason ?? null,error:row.error ? {code:publicCode(row.error.code)} : null,
    source:row.availability === 'installation'?'installation':typeof row.source === 'string' && /^(?:file:|link:|[A-Z]:[\\/]|\/)/u.test(row.source)?'local':row.update === 'registry'?'registry':'other',
    installTarget:row.official && row.installTarget ? {source:'official',package:row.name,version:row.installTarget.version} : null};
}
function safeChange(value) {
  const application = ['applied','restart-required','overridden','failed','cancelled'].includes(value?.application) ? value.application : 'failed';
  return {changed:value?.changed === true,application,
    status:({'applied':'已应用','restart-required':'需重启','overridden':'被更高层配置覆盖','failed':'失败','cancelled':'已取消'})[application],
    stage:['install','enable','remove'].includes(value?.stage)?value.stage:null,
    restartReason:value?.restartReason ? publicCode(value.restartReason) : null,
    package:packageName(value?.bundle)?value.bundle:null,version:exactVersion(value?.version)?value.version:null,
    error:value?.error?{code:publicCode(value.error.code)}:null,
    packageResult:value?.packageResult ? {exitCode:Number.isInteger(value.packageResult.exitCode)?value.packageResult.exitCode:null,
      timedOut:value.packageResult.timedOut === true,kind:value.packageResult.kind?publicCode(value.packageResult.kind):null} : null,
    pendingBuilds:(value?.pendingBuilds ?? []).filter(packageName),
    otherPendingBuildCount:(value?.pendingBuilds ?? []).filter(name => !packageName(name)).length,
    nextAction:application === 'restart-required'?'restart_host':application === 'applied'?'verify_loaded':
      application === 'overridden'?'inspect_overrides':application === 'cancelled'?'status_only':'inspect_failure'};
}
async function fileIdentity(file, limit, signal) {
  const handle = await open(file,'r');
  try {
    const before = await handle.stat();
    need(before.isFile() && before.size <= limit, '安装源不是普通文件或超过读取上限。');
    const hash = createHash('sha256'), parts = [], buffer = Buffer.alloc(65536);
    let size = 0;
    for (;;) {
      signal.throwIfAborted();
      const {bytesRead} = await handle.read(buffer,0,buffer.length,size);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0,bytesRead));
      if (limit <= 1024*1024) parts.push(Buffer.from(buffer.subarray(0,bytesRead)));
      size += bytesRead;
    }
    const after = await handle.stat();
    need(size === before.size && before.size === after.size && before.mtimeMs === after.mtimeMs, '安装源在读取时发生了变化。');
    return {sha256:hash.digest('hex'),bytes:size,...parts.length?{text:Buffer.concat(parts).toString('utf8')}: {}};
  } finally { await handle.close(); }
}
async function localSource(args,exec) {
  const cwd = exec.agent.session.header.cwd;
  need(isAbsolute(cwd ?? ''), '请先选择本地工作区。');
  const root = await realpath(cwd), target = resolve(root,args.path), rel = relative(root,target);
  need(!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..'+sep), '本地安装源必须位于当前工作区内。');
  let node = root;
  for (const part of rel.split(sep).filter(Boolean)) {
    node = join(node,part);
    need(!(await lstat(node)).isSymbolicLink(), '安装源路径不能包含链接。');
  }
  const stat = await lstat(target);
  if (stat.isDirectory()) {
    const manifest = join(target,'package.json');
    need(!(await lstat(manifest)).isSymbolicLink(), '安装包清单不能是链接。');
    const identity = await fileIdentity(manifest,1024*1024,exec.signal);
    let json;
    try { json = JSON.parse(identity.text); } catch { throw Error('本地 package.json 无法解析。'); }
    need(packageName(json.name) && exactVersion(json.version), '本地包缺少准确的名称或版本。');
    need(!args.package || args.package === json.name, '本地包名与指定名称不匹配。');
    need(!args.version || args.version === json.version, '本地包版本与指定版本不匹配。');
    return {spec:'file:'+target,pin:{source:'local',package:json.name,version:json.version,path:target,
      manifestSha256:identity.sha256,binding:'manifest-only'}};
  }
  need(stat.isFile() && /\.tgz$/iu.test(target), '本地安装源只支持插件目录或 .tgz 包。');
  need(args.package && args.version, '.tgz 安装需同时指定包名和精确版本。');
  const identity = await fileIdentity(target,Number.MAX_SAFE_INTEGER,exec.signal);
  return {spec:'file:'+target,pin:{source:'local',package:args.package,version:args.version,path:target,
    sha256:identity.sha256,bytes:identity.bytes,binding:'archive'}};
}
async function installSource(manager,args,exec) {
  if (args.source === 'local') return localSource(args,exec);
  if (args.source === 'registry') return {spec:args.version?args.package+'@'+args.version:args.package,
    pin:{source:'registry',package:args.package,version:args.version ?? null}};
  const item = (await hostCall(manager,'listBundles')).find(row => row.name === args.package && row.official === true);
  need(item?.installTarget && exactVersion(item.installTarget.version), '宿主目录没有提供此官方插件的安装目标。');
  need(!args.version || args.version === item.installTarget.version, '官方插件必须使用宿主目录提供的版本。');
  const spec = item.installTarget.spec;
  need(spec === args.package+'@'+item.installTarget.version || typeof spec === 'string' && spec.startsWith('link:') &&
    isAbsolute(spec.slice(5)) && !/[\r\n\0]/u.test(spec), '官方插件安装目标无效。');
  return {spec,pin:{source:'official',package:args.package,version:item.installTarget.version}};
}

async function executePlugin(ctx,args,exec) {
  validate(args);
  need(exec?.agent?.session && exec.signal && typeof exec.signal.throwIfAborted === 'function', '插件管理需要当前主聊天与执行上下文。');
  exec.signal.throwIfAborted();
  const manager = ctx.get('pluginManager');
  need(manager, '宿主插件管理服务尚未连接。');
  const record = records(manager,exec.agent.session);
  const {requestId:key,...contract} = args, fingerprint = digest(JSON.stringify(contract));
  const prior = key && record.requests.get(key);
  if (args.action !== 'cancel_install' && prior) {
    need(prior.fingerprint === fingerprint, '同一安装请求编号不能用于不同操作。');
    return prior.result ?? {requestId:key,application:'running',status:'运行中',nextAction:'status_only'};
  }
  if (args.approvedBuilds?.length) need(args.approvedBuilds.every(name => record.pendingBuilds.includes(name)),
    '构建授权必须来自本会话上次返回的 pendingBuilds。请先读取本次安装的阻塞结果。');
  await authorization(ctx,args,exec);
  if (args.action === 'list_plugins') return {entries:(await hostCall(manager,'listPlugins')).map(row => ({
    entryId:row.entryId,moduleName:row.moduleName,enabled:row.enabled,readOnlyReason:row.readOnlyReason ?? null}))};
  if (args.action === 'list_bundles') return {entries:(await hostCall(manager,'listBundles')).map(safeBundle)};
  if (args.action === 'cancel_install') {
    if (!prior || prior.result) return {requestId:key,status:'not-running'};
    const result = await hostCall(manager,'cancelInstall',prior.nativeId);
    // The official service waits for process exit/restoration on cancellation.
    // Also wait for our own receipt settlement before reporting that completion.
    if (result?.status === 'cancelled' || result?.status === 'too-late') await prior.finished;
    return {requestId:key,status:['cancelled','too-late','not-running'].includes(result?.status)?result.status:'unknown'};
  }
  const source = ['install','inspect'].includes(args.action) ? await installSource(manager,args,exec) : null;
  if (args.action === 'inspect') {
    const value = await hostCall(manager,'inspect',source.spec,undefined,exec.signal);
    return {pin:{...source.pin,version:source.pin.version ?? (exactVersion(value.version)?value.version:null)},status:value.status,kind:value.kind ?? null,
      package:packageName(value.name)?value.name:source.pin.package,
      version:exactVersion(value.version)?value.version:source.pin.version,
      problem:value.problem?publicCode(value.problem):null};
  }
  exec.signal.throwIfAborted();
  const id = key ?? randomUUID(), operation = {fingerprint,nativeId:randomUUID(),result:null};
  operation.finished = new Promise(resolve => {operation.settle = resolve;});
  if (args.action === 'install' || args.action === 'update') {
    record.requests.set(id,operation);
    if (record.requests.size > 64) for (const [old,row] of record.requests) {
      if (old !== id && row.result) {record.requests.delete(old);break;}
    }
  }
  let cancellation;
  const onAbort = () => { cancellation ??= Promise.resolve(manager.cancelInstall(operation.nativeId)).catch(() => ({status:'unknown'})); };
  if (args.action === 'install' || args.action === 'update') exec.signal.addEventListener('abort',onAbort,{once:true});
  try {
    let raw;
    if (args.action === 'install') raw = await manager.installBundle(source.spec,{enabled:args.enabled ?? true,
      saveExact:true,requestId:operation.nativeId,expected:{name:source.pin.package,version:source.pin.version},
      ...args.approvedBuilds === undefined?{}:{approvedBuilds:args.approvedBuilds}});
    else if (args.action === 'update') raw = await manager.updateBundle(args.package,args.version,{requestId:operation.nativeId});
    else if (args.action === 'remove') raw = await manager.removeBundle(args.package);
    else if (args.action === 'set_plugin') raw = await manager.setPluginEnabled(args.entryId,args.enabled);
    else raw = await manager.setBundleEnabled(args.package,args.enabled);
    const value = args.action === 'update'?raw?.result:raw;
    record.pendingBuilds = (value?.pendingBuilds ?? []).filter(packageName);
    const result = {...safeChange(value),requestId:['install','update'].includes(args.action)?id:null,
      source:source?.pin.source ?? null,pin:source?.pin ?? (args.action === 'update'?{source:'registry',package:args.package,version:args.version}:null),
      ...args.action === 'update'?{from:exactVersion(raw?.from)?raw.from:null,to:args.version,
        step:raw?.step ?? null,restore:raw?.restore?safeChange(raw.restore):null}: {}};
    if (cancellation) result.cancellation = (await cancellation).status;
    operation.result = result;
    return result;
  } catch {
    const result = {requestId:['install','update'].includes(args.action)?id:null,application:'unknown',status:'结果待核对',
      source:source?.pin.source ?? null,pin:source?.pin ?? null,nextAction:'inspect_failure'};
    operation.result = result;
    return result;
  } finally {
    exec.signal.removeEventListener('abort',onAbort);
    if (cancellation) await cancellation;
    operation.settle();
  }
}

export async function managePlugin(ctx,args,exec) {
  // The official manager serializes profile writes. This additional per-session
  // admission queue makes concurrent retransmissions share one approval/result.
  // Cancellation must remain outside the queue so it can stop that installation.
  const manager = ctx.get('pluginManager'), session = exec?.agent?.session;
  if (!manager || !session || !['install','update'].includes(args?.action)) return executePlugin(ctx,args,exec);
  const record = records(manager,session), before = record.tail ?? Promise.resolve();
  const pending = before.catch(() => {}).then(() => executePlugin(ctx,args,exec));
  record.tail = pending;
  try { return await pending; }
  finally { if (record.tail === pending) delete record.tail; }
}
