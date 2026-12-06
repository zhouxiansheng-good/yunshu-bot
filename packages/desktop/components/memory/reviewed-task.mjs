import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { enabled } from '../system/policy.mjs';
import { reviewNoteStamp, verifiedTaskExperience } from './reviewed-source.mjs';
export { verifiedTaskExperience } from './reviewed-source.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const digest = /^[a-f0-9]{64}$/u;
const ticket = /^r-ui-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const compact = (value, max) => typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim().slice(0, max) : '';
const secret = /(?:\bsk-[A-Za-z0-9_-]{12,}|\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{12,}|-----BEGIN [^\r\n]{0,30}PRIVATE KEY-----|(?:authorization|api[_ -]?key|access[_ -]?token|密码|密钥)\s*[:=：]\s*\S{5,}|\bBearer\s+[A-Za-z0-9_.+/=-]{8,})/iu;

function saveReviewed(store, scope, id, phase, report) {
  if (!ticket.test(id) || phase!=='reported') return;
  const {goal, acceptance, delivery, review, code} = report ?? {};
  if (!compact(goal, 1) || !compact(acceptance, 1) || !['claude','codex'].includes(delivery?.adapter??delivery?.provider) || !delivery.runId ||
    !['claude','codex'].includes(review?.adapter??review?.provider) || review.decision !== 'approved' || !review.runId || !review.sessionId || review.sessionId===delivery?.sessionId || !compact(review.summary,1) ||
    !Array.isArray(review.issues) || review.issues.length || !digest.test(delivery.digest) || delivery.digest !== review.binding ||
    code !== 'YS-' + id.slice(-8).toUpperCase() + '-' + delivery.digest.slice(0, 6).toUpperCase()) return;

  const contractDigest = hash([goal, acceptance]);
  const noteId = 'reviewed-' + hash([scope, id, delivery.digest, review.runId, contractDigest,'closeout-v1']);
  const prior = store.get(scope, noteId, true);
  if (prior && (prior.deleted || prior.version !== 1 || verifiedTaskExperience(store, scope, noteId))) return;
  const {digest: signature, ...receipt} = delivery;
  if (hash(receipt) !== signature || delivery.interrupted || delivery.missing?.length ||
    delivery.incomplete?.length || delivery.remaining?.length || !Array.isArray(delivery.files)) return;
  const source = {
    type:'reviewed-task', closeout:1, ticketId:id, contractDigest, deliveryDigest:signature, reportCode:code,
    reviewRunId:compact(review.runId, 140), reviewSessionId:compact(review.sessionId, 140),
    goal:compact(goal, 180), acceptance:compact(acceptance, 320),
    fileCount:delivery.files.length, checkCount:0, removedCount:(delivery.removed?.length ?? 0) + (delivery.removedDirs?.length ?? 0),
    deliverables:[], checks:[], removals:[],
  };
  const headroom = () => JSON.stringify(source).length < 3400;
  for (const file of delivery.files) {
    if (!digest.test(file?.sha256) || !compact(file.path, 1)) return;
    if (source.deliverables.length < 5 && file.path.length <= 180 && headroom()) source.deliverables.push({path:file.path, sha256:file.sha256});
  }
  for (const check of delivery.checks ?? []) {
    if (check.status !== 'passed' || !Number.isSafeInteger(check.exitCode)) return;
    source.checkCount++;
    if (source.checks.length < 8 && headroom()) source.checks.push({label:compact(check.label, 100), exitCode:check.exitCode});
  }
  for (const entry of [...(delivery.removed ?? []), ...(delivery.removedDirs ?? [])]) {
    if (!compact(entry?.path, 1)) return;
    if (source.removals.length < 5 && entry.path.length <= 180 && headroom()) {
      source.removals.push({path:entry.path, outcome:entry.beforeSha256 || entry.presentBefore ? 'removed' : 'already-absent'});
    }
  }
  const lines = [
    '工单结案：' + compact(goal, 600),
    '验收依据：' + compact(acceptance, 600),
    source.deliverables.length && '交付物：' + source.deliverables.map(f => f.path).join('、'),
    source.checks.length && '已通过的检查：' + source.checks.map(c => c.label + '（退出码 ' + c.exitCode + '）').join('、'),
    source.removedCount && '已验收的清理项目：' + source.removedCount + ' 项 ' + source.removals.map(e => e.path).join('、'),
    compact(review.summary, 1) && '独立审核：' + compact(review.summary, 400),
  ].filter(Boolean);
  const content = lines.join('\n');
  if (!(source.fileCount||source.checkCount||source.removedCount)) return;
  if (secret.test(content) || secret.test(JSON.stringify(source))) return;
  const valid = store.validate({kind:'long_term',content,source});
  store.transaction(() => {
    const current = store.get(scope, noteId, true);
    // A portable archive contains the note, but cannot attest its own authority.
    // Rebind only the exact, untouched record when the real board supplies fresh proof.
    if (current && (current.deleted || current.version !== 1 || current.kind !== valid.kind ||
      current.content !== content || hash(current.source) !== hash(source))) return;
    store.db.exec('CREATE TABLE IF NOT EXISTS yunshu_reviewed_experience (id TEXT PRIMARY KEY, scope TEXT NOT NULL, stamp TEXT NOT NULL)');
    const row = current ?? store._save(scope, {...valid, id:noteId}, 0);
    store.db.prepare('INSERT OR IGNORE INTO yunshu_reviewed_experience VALUES(?,?,?)').run(noteId, scope, reviewNoteStamp(row));
  });
}

// Accept only the local United closeout or a verified report readback, never a task-board row.
export function rememberReviewedTask(ctx, memory, session, result) {
  try {
    if(result?.phase!=='reported'||!result.report||!enabled('memory')||
      !isAbsolute(session?.header?.cwd??'')||memory.autoMemory?.enabled!==true)return;
    const scope=memory.scopeFor({session});
    if(result.projectRoot && (
      memory.scopeFor({session:{header:{...session.header,cwd:result.projectRoot}}})!==scope ||
      // A legacy normalized hash may refer to two physically different directories.
      realpathSync.native(result.projectRoot)!==realpathSync.native(session.header.cwd)))return;
    return saveReviewed(memory.store,scope,result.runId,result.phase,result.report);
  } catch {
    ctx.logger?.warn?.('已完成的工单仍在任务台，结案记录暂未写入；可在原单核对交付时补记。');
  }
}
