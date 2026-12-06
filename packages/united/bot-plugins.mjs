import {action, need, sha} from './bot-authority.mjs';

function pluginSnapshot(row,kind){
  return kind==='plugin'?{entryId:row.entryId,moduleName:row.moduleName??row.entryId,enabled:row.enabled===true,readOnlyReason:row.readOnlyReason??null}:
    {package:row.name,version:row.version??null,enabled:row.enabled===true,installed:row.installed===true,availability:row.availability??null,readOnlyReason:row.readOnlyReason??null};
}
async function pluginDetail(authority,manager,p,canSet){
  const bundle=p.operation==='inspect_bundle',kind=bundle?'bundle':'plugin';
  const rows=await (bundle?manager.listBundles():manager.listPlugins()),row=rows.find(v=>bundle?v.name===p.package:v.entryId===p.entryId);need(row,'未找到此插件，请刷新列表。');
  const snapshot=pluginSnapshot(row,kind),payload=bundle?{package:row.name,enabled:!row.enabled}:{entryId:row.entryId,enabled:!row.enabled};
  return {id:bundle?row.name:row.entryId,kind,title:bundle?row.name:(row.moduleName??row.entryId),status:row.enabled?'已启用':'已停用',...snapshot,
    note:row.readOnlyReason??(canSet?'修改可能需要宿主审批或重启；以宿主管理回执为准。':'宿主未接入插件启停；当前只能查看。'),actions:row.readOnlyReason||!canSet?[]:[authority.confirm(bundle?'set_bundle':'set_plugin',row.enabled?'停用此插件':'启用此插件',payload,sha(snapshot))]};
}

export const operations = {inspect_plugin:['entryId'],inspect_bundle:['package'],set_plugin:['entryId','enabled','confirmation'],set_bundle:['package','enabled','confirmation']};

export async function handle({manager,setPlugin},{agent,p,signal,authority}) {
  const lines=[],items=[]; let detail=null,feedback="",result=null;
  
  if(p.operation?.startsWith('inspect_'))detail=await pluginDetail(authority,manager,p,!!setPlugin);
  else if(p.operation){
    authority.requireMain();const bundle=p.operation==='set_bundle',rows=await (bundle?manager.listBundles():manager.listPlugins()),row=rows.find(v=>bundle?v.name===p.package:v.entryId===p.entryId);need(row&&!row.readOnlyReason,'此插件不存在或当前不可修改。');
    need(typeof p.enabled==='boolean'&&p.enabled!==row.enabled,'插件状态已变化，请重新查看详情。');authority.consume(p,sha(pluginSnapshot(row,bundle?'bundle':'plugin')));
    need(typeof setPlugin==='function','宿主插件面板管理接口尚未加载。');
    result=await setPlugin(bundle?{action:'set_bundle',package:p.package,enabled:p.enabled}:{action:'set_plugin',entryId:p.entryId,enabled:p.enabled},{agent,signal:signal??new AbortController().signal,callId:'ys-bot-'+p.confirmation});
    feedback=result.status??'已收到宿主回执。';detail=await pluginDetail(authority,manager,{operation:bundle?'inspect_bundle':'inspect_plugin',entryId:p.entryId,package:p.package},!!setPlugin);
  }
  const rows=await manager.listPlugins();lines.push(rows.length+' 个已登记插件');for(const row of rows)items.push({id:row.entryId,kind:'plugin',title:row.moduleName??row.entryId,status:row.enabled?'已启用':'已停用',actions:[action('inspect_plugin','查看插件详情',{entryId:row.entryId})]});
  return {lines,items,detail,feedback,result};
}
