const checks={disabled:'守护未开启，本次没有检测',error:'检查失败',degraded:'有连接异常',unverified:'仍有未验证连接',repaired:'已修复连接',healthy:'连接正常',idle:'没有可检测的网络连接',reachable:'可连接',unreachable:'连接失败',missing:'未配置',direct:'当前直连，未配置代理'};

export const operations = {check:[]};

export async function handle(service,{p,authority}) {
  const lines=[];
  if(p.operation)authority.requireMain();
  const r=p.operation?await service.runOnce({trigger:'manual'}):service.status().lastRun;
  if(r){lines.push((r.at?new Date(r.at).toLocaleString()+' · ':'')+(checks[r.status]??r.status));for(const src of r.sources??[])lines.push((src.id??'网络连接')+' · '+(checks[src.state]??src.state));for(const e of r.repairs??[])lines.push('修复 · '+e.status);}
  return {lines};
}
