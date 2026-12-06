// Unified outbound adapter over installed channel bridges.
// Protocol details stay in dsh-qq-bridge and dsh-wechat-bridge; Yunshu only
// chooses a registered capability and preserves its delivery receipt.
const text=(value,max)=>typeof value==='string'&&value.trim().length>0&&value.length<=max&&!/[\u0000-\u001f\u007f]/u.test(value);
const need=(ok,message)=>{if(!ok)throw Error(message);};
const routes={qq:{capability:'bridge.qq.send',tool:'yunshu_ext_qq_send_via_yunshu'},wechat:{capability:'bridge.wechat.send',tool:'yunshu_ext_wechat_send_via_yunshu'}};

export class ExternalDelivery {
  constructor(control){this.control=control;}
  available(){
    const entries=this.control?.catalog?.()??[];
    return Object.fromEntries(Object.entries(routes).map(([name,row])=>[name,Boolean(entries.find(entry=>entry.id===row.capability&&entry.active))]));
  }
  async send(){
    throw Object.assign(Error('外发必须先创建原单发件箱意图。'),{code:'OUTBOX_REQUIRED'});
  }
  async sendClaimed({channel,target,text:body,kind,agent,signal},live){
    if(typeof live!=='function'||live()!==true)throw Object.assign(Error('外发授权已失效。'),{code:'OUTBOX_LIVE_BINDING_REQUIRED'});
    need(Object.hasOwn(routes,channel),'外部渠道必须是 qq 或 wechat。');
    need(text(target,240)&&text(body,12000),'外部消息目标和正文不能为空。');
    const route=routes[channel];
    need(this.available()[channel]===true,'对应外部渠道桥未连接或已关闭。');
    need(this.control?.extensions?.runClaimedExternal,'宿主扩展外发运行器未加载。');
    const args=channel==='qq'?{target:target.trim(),kind:kind==='group'?'group':'private',text:body}:{target:target.trim(),text:body};
    const result=await this.control.extensions.runClaimedExternal(route.capability,args,{agent,signal},live);
    need(result&&typeof result.summary==='string'&&Array.isArray(result.artifacts),'外部渠道没有返回标准回执。');
    return {channel,target:target.trim(),capability:route.capability,summary:result.summary,artifacts:result.artifacts};
  }
}
