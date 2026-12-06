import {createHash, randomUUID} from 'node:crypto';

export const need = (ok,message) => { if (!ok) throw Error(message); };
export const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const action = (operation,label,payload={},extra={}) => ({operation,label,payload,...extra});

// Key by host and by live session object, not by a reusable session id.
const hosts = new WeakMap(), confirmations = new WeakMap();
export function panelAuthority(host, agent, domain, getAgents) {
  function requireMain() {
    need(host.ctx.invocation?.peer?.principal?.kind === 'owner', '仅桌面所有者可操作。');
    need(agent?.session?.id && !['subagent','background'].includes(agent.session.header?.origin) &&
      !(agent.session.header?.delegationDepth > 0), '请在原桌面主会话操作。');
    const agents = getAgents();
    need(!agents || agents.get?.(agent.id) === agent, '原桌面会话已变化，请重新打开面板。');
  }
  function sessionKey() {
    let sessions = hosts.get(host);
    if (!sessions) hosts.set(host, sessions = new WeakMap());
    let key = sessions.get(agent.session);
    if (!key) sessions.set(agent.session, key = {});
    return key;
  }
  function confirm(operation,label,payload,binding) {
    requireMain();
    const key = sessionKey(), now = Date.now();
    let tickets = confirmations.get(key);
    if (!tickets) confirmations.set(key, tickets = new Map());
    for (const [id,ticket] of tickets) if (ticket.expiresAt < now) tickets.delete(id);
    while (tickets.size >= 128) tickets.delete(tickets.keys().next().value);
    const confirmation = randomUUID();
    tickets.set(confirmation,{domain,operation,payload:structuredClone(payload),binding,expiresAt:now+300000});
    return action(operation,label,payload,{confirmation,requiresConfirmation:true});
  }
  function consume(p,binding) {
    requireMain();
    const tickets = confirmations.get(sessionKey()), ticket = tickets?.get(p.confirmation);
    need(ticket && ticket.expiresAt >= Date.now(), '此确认已使用或过期，请重新打开详情。');
    need(ticket.domain === domain && ticket.operation === p.operation && ticket.binding === binding &&
      Object.entries(ticket.payload).every(([k,v])=>JSON.stringify(p[k]) === JSON.stringify(v)),
      '确认与当前事项不一致，请重新打开详情。');
    tickets.delete(p.confirmation); // Consume before effects; do not replay a lost receipt.
  }
  return {requireMain,sessionKey,confirm,consume};
}
