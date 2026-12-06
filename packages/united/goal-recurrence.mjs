import {createHash} from 'node:crypto';
import {uuidFor} from './chat-plan.mjs';

const need=(v,m)=>{if(!v)throw Object.assign(Error(m),{code:'INVALID_RECURRENCE'});};
const integer=v=>Number.isSafeInteger(v)&&v>0;
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const stamp=v=>new Date(v).toISOString();
const sha=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const formatters=new Map();
function formatter(zone){
  if(!formatters.has(zone))formatters.set(zone,new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}));
  return formatters.get(zone);
}
function parts(at,zone){return Object.fromEntries(formatter(zone).formatToParts(at).filter(p=>p.type!=='literal').map(p=>[p.type,Number(p.value)]));}
function localDay(at,zone){const p=parts(at,zone);return Date.UTC(p.year,p.month-1,p.day);}
function atLocal(day,time,zone){
  const [hour,minute]=time.split(':').map(Number),wanted=day+hour*3600000+minute*60000,offsets=new Set();
  // A local time can repeat at DST fall-back. Select its earlier occurrence;
  // nonexistent spring-forward times have no occurrence on that date.
  for(let n=-36;n<=36;n+=6){const instant=wanted+n*3600000,p=parts(instant,zone);offsets.add(Date.UTC(p.year,p.month-1,p.day,p.hour,p.minute,p.second)-instant);}
  const matches=[...offsets].map(o=>wanted-o).filter(t=>{const p=parts(t,zone);return Date.UTC(p.year,p.month-1,p.day)===day&&p.hour===hour&&p.minute===minute;});
  return matches.length?Math.min(...matches):null;
}
export function validateRecurrenceRule(rule){
  const base=['kind','anchor','timezone','windowMs','missedPolicy','endAt'];
  need(['interval','daily','weekly'].includes(rule?.kind),'周期规则必须是 interval、daily 或 weekly。');
  need(exact(rule,[...base,...(rule.kind==='interval'?['intervalMs']:rule.kind==='daily'?['time']:['time','weekday'])]),'周期规则字段不完整或含未知字段。');
  need(integer(rule.anchor)&&rule.anchor<8640000000000000&&integer(rule.windowMs)&&rule.windowMs<=366*86400000,'周期起点或有效时长无效。');
  need(typeof rule.timezone==='string'&&rule.timezone.length<=100,'周期必须明确时区。');
  try{formatter(rule.timezone).format(rule.anchor);}catch{need(false,'周期时区无效。');}
  need(['merge','each'].includes(rule.missedPolicy),'错过期次策略必须是 merge 或 each。');
  need(rule.endAt===null||integer(rule.endAt)&&rule.endAt>rule.anchor&&rule.endAt<=8640000000000000,'周期结束时刻无效。');
  if(rule.kind==='interval')need(integer(rule.intervalMs)&&rule.intervalMs>=1000,'固定间隔至少为 1000 毫秒。');
  else{
    need(typeof rule.time==='string'&&/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(rule.time),'日／周规则需要 HH:mm 当地时间。');
    if(rule.kind==='weekly')need(Number.isInteger(rule.weekday)&&rule.weekday>=1&&rule.weekday<=7,'星期范围为 1（周一）至 7（周日）。');
  }
  return JSON.parse(JSON.stringify(rule));
}
export function recurrenceWindow(rule,after,{latest=false}={}){
  validateRecurrenceRule(rule);
  let start=null;
  if(rule.kind==='interval'){
    const n=latest?Math.floor((after-rule.anchor)/rule.intervalMs):Math.max(0,Math.ceil((after-rule.anchor)/rule.intervalMs));
    if(n>=0)start=rule.anchor+n*rule.intervalMs;
  }else{
    const direction=latest?-1:1;
    let day=localDay(Math.max(after,rule.anchor),rule.timezone);
    for(let n=0;n<370;n++,day+=direction*86400000){
      if(rule.kind==='weekly'&&((new Date(day).getUTCDay()+6)%7)+1!==rule.weekday)continue;
      const candidate=atLocal(day,rule.time,rule.timezone);
      if(candidate!==null&&candidate>=rule.anchor&&(latest?candidate<=after:candidate>=after)){start=candidate;break;}
      if(latest&&day<localDay(rule.anchor,rule.timezone))break;
    }
  }
  if(start===null||!Number.isSafeInteger(start)||rule.endAt!==null&&start>=rule.endAt)return null;
  return {periodKey:stamp(start),notBefore:start,expiresAt:Math.min(start+rule.windowMs,rule.endAt??8640000000000000)};
}
export function makeRecurringSchedule(rule){
  rule=validateRecurrenceRule(rule);const first=recurrenceWindow(rule,rule.anchor);
  need(first,'周期规则没有有效的首期。');
  return {kind:'recurring',rule,notBefore:first.notBefore,expiresAt:first.expiresAt};
}
export function periodSpec(contract,state){
  const current=state?.repeat?.current;
  if(!contract.recurrence||!current||state.scheduleOutcome!=='claimed')return null;
  const version=state.repeat.version;
  const requestId=uuidFor(JSON.stringify(['goal-period-v1',contract.objectiveId,contract.contractDigest,version,current.periodKey]));
  const window=stamp(current.notBefore)+' 至 '+stamp(current.expiresAt);
  const inputVersion=sha([contract.sourceDigest,version,current.periodKey]);
  return {requestId,runId:'r-ui-'+requestId,key:'period:'+version+':'+current.periodKey,
    periodKey:current.periodKey,inputVersion,
    goal:contract.source.goal+'\n本期窗口：'+window+'\n本期输入版本：'+inputVersion+'；读取本期适用的原始资料，不复用上期数据或签收。',
    acceptance:contract.source.acceptance+'\n仅验收本期 '+current.periodKey+' 的产物与回执。',target:contract.source.target??''};
}
export const repeatRule=(contract,state)=>state.repeat?.change?.rule??contract.recurrence;
export function repeatPlanView(contract,state){
  const rule=repeatRule(contract,state),current=state.repeat.current;
  const ended=['cancelled','succeeded','failed_terminal'].includes(state.status);
  return {kind:'recurring',rule,version:state.repeat.version,status:state.status,outcome:state.scheduleOutcome,
    ...(current??{}),currentPeriod:state.scheduleOutcome==='claimed'?current:null,latestPeriod:state.repeat.last,
    recentPeriods:state.repeat.recentPeriods??(state.repeat.last?[state.repeat.last]:[]),
    nextPeriod:ended?null:state.scheduleOutcome==='armed'?current:current?recurrenceWindow(rule,current.notBefore+1):null,
    ...(state.operation?{operationStatus:state.operation.status}:{}),
    deferred:state.scheduleOutcome==='claimed'&&state.status!=='active'};
}
export function matchesPeriod(contract,state,runId,panel,goal,acceptance){
  const s=periodSpec(contract,state);
  return !!s&&s.runId===runId&&panel?.requestId===s.requestId&&panel.followRoot===contract.source.rootRunId&&
    panel.target===s.target&&panel.workflow==='claude-codex-claude-v1'&&!panel.parentId&&!panel.reviewId&&!panel.modules?.length&&
    (panel.projectRoot??null)===(contract.source.projectRoot??null)&&s.goal===goal&&s.acceptance===acceptance;
}
