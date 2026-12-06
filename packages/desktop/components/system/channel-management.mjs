// Chat can edit directory metadata. Credentials and local executable settings have their own owner entry points.
const fields = {
  list: [],
  add_module: ['name', 'purpose'], edit_module: ['id', 'name', 'purpose'], remove_module: ['id'],
  add_channel: ['name', 'purpose', 'moduleId', 'binding'], edit_channel: ['id', 'name', 'purpose', 'moduleId'],
  remove_channel: ['id'], bind_channel: ['id', 'binding'], unbind_channel: ['id'],
  set_enabled: ['id', 'value'], select_worker: ['id', 'role'],
};

export const channelManagementParameters = {
  action: {type:'string', enum:Object.keys(fields), required:true, description:'Use list first. Edits affect the local directory. Binding requires an installed adapter.'},
  revision: {type:'integer', description:'Current revision from list or yunshu_task_channels. Required for every change.'},
  id: {type:'string', description:'Exact existing module or channel ID from the directory, required for edits, switches and removals.'},
  name: {type:'string', description:'Short display name without addresses or credentials.'},
  purpose: {type:'string', description:'What the module or channel is for. Do not include URLs, credentials or local paths.'},
  moduleId: {type:'string', description:'Existing destination module ID. Required when adding a channel.'},
  binding: {type:'string', description:'Installed extension ID from bindings. Omit for a directory entry awaiting an adapter.'},
  role: {type:'string',enum:['plan','execute','review'],description:'Required for select_worker. Promotes this member only within the named role; never changes other roles.'},
  value: {type:'boolean', description:'Desired on/off setting for set_enabled.'},
};

const privateText = /(?:[a-z][a-z0-9+.\-]*:\/\/|(?:^|\s)[a-z]:[\\/]|\\\\[^\s\\]+\\|(?:^|\s)(?:~\/|\/(?:Users|home|etc|opt|tmp)\/)|\bsk-[a-z\d_-]{8,}|\bBearer\s+\S+|\b(?:api[_ -]?key|secret|token|authorization|password|密码|密钥)\s*[:=：]\s*\S|-----BEGIN [^-]*PRIVATE KEY|\b[A-F\d]{40,}\b)/iu;
function check(condition, message) {
  if (!condition) throw Error(message);
}

function publicChannel(row) {
  const result = {};
  for (const key of ['id','name','purpose','manual','binding','tool','provider','active','enabled','state','label','reason','action','lastObservedAt','roleNames','roleLabel','capabilities']) {
    if (row[key] !== undefined) result[key] = row[key];
  }
  if (row.imageSettings) {
    result.imageSettings = {hasKey:row.imageSettings.hasKey === true, model:row.imageSettings.model ?? '',
      endpoint:row.imageSettings.endpoint ?? ''};
  }
  return result;
}

function snapshot(control, agent) {
  const {revision, modules, bindings,failover} = control.directory.snapshot(agent, control);
  return {revision, bindings,roles:failover?.roles??[], selfHealing:control.channelHealth?.()??null, modules:modules.map(module => {
    const {id, name, purpose, custom, channels, counts} = module;
    return {id, name, purpose:purpose ?? '', custom:custom === true, enabled:module.enabled !== false,
      counts, channels:channels.map(publicChannel)};
  })};
}

function findChannel(view, id) {
  for (const group of view.modules) {
    const channel = group.channels.find(row => row.id === id);
    if (channel) return {channel, group};
  }
  return {};
}

function makeEdit(view, args) {
  const {action, id, binding, moduleId, name, purpose, value,role} = args;
  const module = view.modules.find(row => row.id === id);
  const {channel, group} = findChannel(view, id);
  if (fields[action].includes('id')) check(module || channel, '找不到此 ID，请重新查询渠道目录。');
  if (moduleId !== undefined) check(view.modules.some(row => row.id === moduleId), '所属模块不存在。');
  if (binding !== undefined) check(view.bindings.some(row => row.id === binding), '找不到已安装的适配器，请从 bindings 选择。');
  switch (action) {
    case 'add_module':
      return {action:'module', name, purpose};
    case 'edit_module':
    case 'remove_module':
      check(module?.custom, '只能修改或移除自建模块。');
      if (action === 'remove_module') return {action:'remove-module', id};
      check(name !== undefined || purpose !== undefined, '请指定要更新的名称或用途。');
      return {action:'module', id, name:name ?? module.name, purpose:purpose ?? module.purpose};
    case 'add_channel':
      check(moduleId, '请指定所属模块。');
      return {action:'channel', moduleId, name, purpose, binding};
    case 'remove_channel':
      check(channel && (channel.manual || channel.binding), '协作角色不支持从主聊天移除，可关闭该角色的渠道。');
      return {action:'remove-channel', id};
    case 'select_worker':
      check(channel?.provider, '只能选用已配置的协作成员。');
      check(['plan','execute','review'].includes(role),'请明确指定规划、执行或独立审核角色。');
      return {action:'use-worker', id,role};
    case 'set_enabled':
      check(typeof value === 'boolean', '请指定布尔开关值。');
      if (channel?.provider) return {action:'switch-worker', id, value};
      check((module && module.id !== 'agents') || channel?.manual || channel?.binding, '此目标无法切换，请选择具体的渠道。');
      return {action:'switch', id, value};
    default: {
      check(channel && (channel.manual || channel.binding), '只能编辑目录中的可配置渠道。');
      if (channel.imageSettings) {
        check(action === 'edit_channel' && (!moduleId || moduleId === group.id),
          '此生图连接由图像模块管理。用 configure_image 更新连接，可在此改名、启停或移除。');
      }
      if (action === 'bind_channel') check(binding, '请选择已安装的适配器。');
      if (action === 'edit_channel') check(name !== undefined || purpose !== undefined || moduleId !== undefined, '请指定要更新的名称、用途或所属模块。');
      const nextBinding = action === 'unbind_channel' ? null : binding ?? channel.binding;
      return {action:'channel', ...(channel.manual ? {id} : {originalId:id}), moduleId:moduleId ?? group.id,
        name:name ?? channel.name, purpose:purpose ?? channel.purpose, binding:nextBinding};
    }
  }
}

export function manageChannel(control, agent, args) {
  const action = args?.action;
  check(typeof action === 'string' && Object.hasOwn(fields,action), '未知渠道管理操作。');
  const allowed = new Set(['action', ...(action === 'list' ? [] : ['revision']), ...fields[action]]);
  check(Object.keys(args).every(k => allowed.has(k)), '该操作包含不支持的字段。凭证请使用本机密码框。');
  for (const key of ['name','purpose']) {
    if (Object.hasOwn(args,key)) check(typeof args[key] === 'string' && !privateText.test(args[key]),
      '名称和用途仅填写说明文字。接口地址请通过渠道配置填写，密钥请用本机密码框。');
  }
  const before = snapshot(control,agent);
  if (action === 'list') return before;
  check(Number.isSafeInteger(args.revision) && args.revision === before.revision, '请先查询最新目录，并使用返回的 revision 保存。');
  const edit = makeEdit(before,args);
  const saved = control.directory.edit({...edit, revision:args.revision});
  if (control.imageChannels) control.imageChannels.sync();
  else control.extensions.refresh();
  const after = snapshot(control,agent);
  const id = saved.id ?? edit.id;
  check(id, '设置已经保存，请查询最新目录核对 ID。');
  const module = after.modules.find(row => row.id === id);
  const {channel, group} = findChannel(after,id);
  return {action, id, savedRevision:saved.revision, revision:after.revision,
    moduleId:module?.id ?? group?.id ?? null,
    current:module ? {id:module.id, name:module.name, purpose:module.purpose, enabled:module.enabled, counts:module.counts} : channel ?? null};
}
