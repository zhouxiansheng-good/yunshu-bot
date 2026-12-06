import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { roleVersion, roleView } from './role-flow.mjs';
import { hasRoleLeaseMarker } from './role-lease.mjs';
import { readPanelLedger } from './task-engine/bin/panel-control.mjs';
import { unitedCommandHeld } from './task-engine/bin/ledger-v2.mjs';

const idPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;
const phases = new Set(['ready','planning','executing','reviewing','blocked','interrupted','changes_requested','approved','reported','paused','awaiting_final_owner','final_owner_rejected']);
const running = new Set(['planning','executing','reviewing']);
const privateText = /[a-z]:[\\/]|\\\\|(?:^|[\s"'（(])(?:[~/][^\s]*\/)|https?:\/\/|bearer\s|sk-[\w-]{8}|(?:密钥|密码|令牌|验证码|secret|token|api[_ -]?key|password)|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b1[3-9]\d{9}\b/iu;

function titleOf(goal) {
  const first = String(goal ?? '').trim().split(/[\r\n。！？]/u)[0]
    .replace(/^(?:任务目标|目标)[：:]\s*/u, '').trim();
  // A status badge can appear on a shared screen. Keep paths, credentials and URLs in the board.
  if (!first || privateText.test(first)) return '云舒任务';
  const chars = Array.from(first);
  return chars.length > 32 ? chars.slice(0,31).join('')+'…' : first;
}

function holdReason(phase,reason) {
  if (phase === 'awaiting_final_owner') return '待在原主聊天验收成品。';
  if (phase === 'final_owner_rejected') return '成品已退回，尚未交付。';
  if (phase === 'interrupted') return '上次运行已中断，请查看回执。';
  if (phase !== 'blocked') return '';
  // Native errors may quote commands, paths and provider output. Only send the category.
  if (/只读|不可写|工作区权限/u.test(reason)) return '工作区不能写入，请查看任务台。';
  if (/权限/u.test(reason)) return '这一步缺少所需权限，请查看任务台。';
  if (/未登录|授权失效|认证失败/u.test(reason)) return '渠道需要重新登录或验证。';
  if (/余额不足|额度不足/u.test(reason)) return '渠道可用额度不足。';
  if (/超时|时限|等待时间|长时间没有/u.test(reason)) return '等待执行结果超时，请查看已保存的进度。';
  if (/网络|连接失败|未连通/u.test(reason)) return '渠道连接未成功。';
  if (/回执|未完成|没有可核实|交付/u.test(reason)) return '工单缺少可核实的结果，请查看回执。';
  return '工单已停住，请到任务台查看原因。';
}

function stamp(path) {
  const s = statSync(path,{throwIfNoEntry:false,bigint:true});
  return s ? s.mtimeNs+':'+s.size : '';
}

function entries(path) {
  try { return readdirSync(path,{withFileTypes:true}); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

// This read model is consumed locally by an optional desktop companion. Store only compact
// projections between reads. The authoritative board, ownership checks and runner stay in United.
export function petTaskReader({enabled,engineFor,listSessions,sessionRoot,readTicket}) {
  let sessionHeaders = [], refreshAt = 0, cache = new Map();
  return async function snapshot(signal,readGoals) {
    signal?.throwIfAborted();
    if (!enabled()) { cache.clear(); return {enabled:false,tasks:[]}; }
    const engine = engineFor({readOnly:true});
    if (!engine) return {enabled:true,tasks:[]};
    if (Date.now() >= refreshAt) {
      const records = await listSessions(signal);
      sessionHeaders = records.map(({header})=>header).filter(h=>h?.origin!=='subagent' && typeof h?.id==='string' && typeof h.cwd==='string' && isAbsolute(h.cwd));
      refreshAt = Date.now()+10000;
    }
    signal?.throwIfAborted();
    if (!enabled()) { cache.clear(); return {enabled:false,tasks:[]}; }
    const nextCache = new Map(), tasks = [];
    for (const header of sessionHeaders) {
      const root = sessionRoot(engine,{id:header.id,header});
      // Resolve only the calculated directory for an enrolled native session.
      try{if(!lstatSync(root,{throwIfNoEntry:false})?.isDirectory()||realpathSync.native(root)!==root)continue;}
      catch{continue;} // The enrolled session might have gone offline during this read.
      const dir = join(root,'runs'), ledgerStamp = stamp(join(root,'ledger-v2.ndjson'));
      const commandHeld = unitedCommandHeld(root);
      let ledger;
      const rows = new Map();
      for (const entry of entries(dir)) {
        const id=entry.name;
        if (!entry.isDirectory() || !id.startsWith('r-ui-') || !idPattern.test(id.slice(5))) continue;
        const path = join(dir,id);
        const key = stamp(join(path,'role-flow.json'))+'|'+stamp(join(path,'paused-by-owner.json'));
        // A command can arrive with no ledger or role-file change, even after
        // a cached ready result. Its marker is scoped to this original session.
        const leaseMayChange = commandHeld || hasRoleLeaseMarker({dir:path});
        let saved = leaseMayChange ? null : cache.get(path);
        // Cache only the compact presentation. Re-read the verified ticket when a
        // ledger/role update can change the owner's decision; never cache the transcript or receipts.
        if (saved?.ledgerStamp!==ledgerStamp || saved?.key!==key || running.has(saved.row?.phase) || saved.row?.phase==='interrupted') {
          try {
            if(ledger===undefined)ledger=readPanelLedger(root);
            const t=readTicket(root,id,ledger,{showCommitHold:true});
            let row=null,childId=null,leaseHold=false;
            if(t.goal.panel?.workflow===roleVersion){
              const v=roleView(t);
              childId = v.childId;
              leaseHold = Boolean(v.leaseHold);
              const passed=!v.commandHeld&&v.evidence?.checks?.filter(c=>c.status==='passed').length;
              if (phases.has(v.phase)) row = {sessionId:header.id,runId:id,title:titleOf(t.title),phase:v.phase,stage:v.stage,
                reason:v.commandHeld&&v.phase!=='paused'?'原工单写权待核对，暂不接续。':
                  v.closeoutPending===true?'本人已认可，结案待核对。':holdReason(v.phase,v.reason),
                needsUser:!v.commandHeld&&v.closeoutPending!==true&&['blocked','interrupted','awaiting_final_owner'].includes(v.phase),
                ...(passed?{detail:passed+' 项检查已通过'}:{}),updatedAt:v.updatedAt,parentId:v.parentId};
            }
            saved = {ledgerStamp,key,row,childId,leaseHold,scheduled:Boolean(t.goal.panel?.scheduleDraft||t.goal.panel?.recurrenceDraft)};
          } catch { continue; } // Concurrent commits and incomplete imported tickets are retried next time.
        }
        // The owner's lease is live state, never a cached report.
        if(!leaseMayChange&&!saved.leaseHold)nextCache.set(path,saved);
        if (saved.row) rows.set(id,saved);
      }
      // A summary is not authority to surface a ticket that could not be verified
      // while its original journal is locked (or to hide the hold on a verified row).
      const goals=new Map((commandHeld?[]:(readGoals?.(root,header)??[])).map(g=>[g.runId,{...g,title:titleOf(g.title)}]));
      for (const {row,childId,leaseHold,scheduled} of rows.values()) {
        const goal=goals.get(row.runId);goals.delete(row.runId);
        if (rows.get(childId)?.row.parentId===row.runId) continue;
        // A schedule's underlying role ticket stays ready even if it was never claimed or already expired.
        if (scheduled&&row.phase==='ready'&&!goal) continue;
        // Goal progress can enrich a waiting/ready card, but cannot hide a live
        // lease, an actual running stage, or a pending owner acceptance.
        tasks.push(goal&&!leaseHold&&['ready','blocked'].includes(row.phase)?{...row,...goal}:row);
      }
      tasks.push(...goals.values());
      const draftPath = join(root,'chat-plan.json');
      if (stamp(draftPath)) {
        try {
          const d = JSON.parse(readFileSync(draftPath,'utf8'));
          if (d.state==='clarifying' && idPattern.test(d.id)) {
            const question=typeof d.questions?.[0]==='string'?d.questions[0].trim():'';
            const visible=question && question.length<=56 && !/[\r\n]/u.test(question) && !privateText.test(question);
            tasks.push({sessionId:header.id,runId:'draft-'+d.id,title:titleOf(d.goal),
              phase:'clarifying',stage:null,needsUser:Boolean(d.awaitingReplyTo || question),reason:visible?question:'到原会话继续澄清。',
              updatedAt:statSync(draftPath).mtime.toISOString(),parentId:null});
          }
        } catch { /* A replaced or incomplete draft can be read again on the next snapshot. */ }
      }
    }
    cache = nextCache;
    tasks.sort((a,b)=>String(b.updatedAt??'').localeCompare(String(a.updatedAt??'')) || a.runId.localeCompare(b.runId));
    // Keep every unresolved job. Bound only the quiet history rendered by the companion.
    let history = 0;
    return {enabled:true,tasks:tasks.filter(row=>!['reported','paused'].includes(row.phase) || ++history<=8)};
  };
}
