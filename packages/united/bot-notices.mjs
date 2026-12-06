import {action, need} from './bot-authority.mjs';

// Acknowledgements may only name rows displayed to this host/session.
const shownBySession = new WeakMap();
function shownNotices(authority) {
  const key=authority.sessionKey();
  let shown=shownBySession.get(key);
  if(!shown)shownBySession.set(key,shown=new Set());
  return shown;
}

export const operations = {set_paused:['revision','value'],set_dnd:['revision','minutes'],ack_notices:['revision','ids']};

export async function handle({service,petStatus},{agent,p,authority}) {
  const lines=[],items=[],actions=[]; let feedback="";
  if(p.operation){authority.requireMain();if(p.operation==='ack_notices')need(Array.isArray(p.ids)&&p.ids.length&&p.ids.every(id=>shownNotices(authority).has(id)),'只能确认本会话面板已展示的准确提醒，请重新读取。');}
  const request=p.operation==='set_paused'?{action:'set_paused',revision:p.revision,value:p.value}:p.operation==='set_dnd'?{action:'set_dnd',revision:p.revision,minutes:p.minutes}:p.operation==='ack_notices'?{action:'ack',revision:p.revision,ids:p.ids}:{action:'list',limit:12};
  const r=await service.manage(request);const policy={...r.policy,revision:r.revision};const toggle={revision:r.revision,paused:r.policy.paused};lines.push('提醒'+(toggle.paused?'已暂停':'已开启'),'桌宠'+petStatus());
  if(agent?.session){const shown=shownNotices(authority);shown.clear();for(const v of r.items)shown.add(v.id);}
  for(const v of r.items)items.push({id:v.id,kind:'notice',title:v.title,status:v.status,lines:[v.stage??''].filter(Boolean),actions:['viewed','superseded','in_flight'].includes(v.status)?[]:[action('ack_notices','确认已读',{revision:r.revision,ids:[v.id]})]});
  actions.push(action('set_dnd',r.policy.dndActive?'调整免打扰':'设置免打扰',{revision:r.revision},{fields:[{name:'minutes',label:'免打扰分钟数（0 解除）',type:'number',value:30,min:0,max:1440,required:true}]}));
  if(p.operation)feedback=p.operation==='ack_notices'?'已确认所选提醒。':p.operation==='set_dnd'?'免打扰设置已保存。':'提醒设置已保存。';
  return {lines,items,actions,feedback,policy,toggle};
}
