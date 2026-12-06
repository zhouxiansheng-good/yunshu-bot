import { recallCues, cueScore, projectDecisionPredicate } from './recall-cues.mjs';
import { stableJson, contentHash, compareId } from './shared/context-contract.mjs';
function leaves(value, path = '', out = []) {
  if (out.length >= 200) return out;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of Object.keys(value).sort()) leaves(value[key], path ? path + '.' + key : key, out);
  } else if (value !== '' && value !== null && value !== undefined && stableJson(value) !== '[]') out.push({ key: path, value });
  return out;
}
export function memoryCandidates(store, scope, query, sessionId, semantic = {}) {
  const cue = recallCues(query);
  const rows = [];
  if (!cue.terms.length && !cue.personal && !cue.continuity) return rows;
  for (const leaf of leaves(store.master().content)) {
    const score = cueScore(stableJson(leaf), cue);
    if (score > 0 || cue.personal) rows.push({ id: 'master:' + leaf.key, layer: 'profile', priority: 60 + score, reason: cue.personal ? 'personal-query' : 'keyword-match', scores: { keyword: score }, data: { key: leaf.key, value: leaf.value, provenance: 'user-maintained-profile' } });
  }
  for (const core of store.core().content) {
    const score = cueScore(core.content, cue);
    if (score > 0 || cue.personal) rows.push({ id: 'core:' + core.id, layer: 'core', priority: 70 + score, reason: 'confirmed-core-match', scores: { keyword: score }, data: { id: core.id, content: core.content, updated_at: core.updated_at } });
  }
  if (!cue.terms.length && !cue.continuity) return rows;
  if (cue.continuity && sessionId && scope.startsWith('workspace:v2:')) {
    // Bare continuation has no topical terms to rank. Carry only a small set
    // of the latest explicit decisions from this project and another chat.
    const priorDecisions = store.db.prepare(`SELECT o.id,o.subject,o.predicate,o.value,o.source_id,o.quote,o.observed_at
      FROM yunshu_observations o JOIN yunshu_sources s ON s.scope=o.scope AND s.id=o.source_id
      WHERE o.scope=? AND o.predicate=? AND o.kind='fact' AND o.source_mode='user_report' AND o.state='confirmed'
        AND s.role='user' AND s.withdrawn=0 AND s.session_id<>?
      ORDER BY o.observed_at DESC,s.rowid DESC LIMIT 12`).all(scope, projectDecisionPredicate, sessionId);
    const seen = new Set();
    for (const row of priorDecisions) {
      const value = JSON.parse(row.value);
      const slot = row.subject === '本项目' ? value : row.subject;
      if (seen.has(slot) || !store.evidence.hasSource(scope, row.source_id)) continue;
      rows.push({ id: 'observation:' + row.id, layer: 'fact', priority: 90 - seen.size,
        reason: 'explicit-project-decision-continuity',
        data: { ...row, value, modality: 'text', source_mode: 'user_report' } });
      seen.add(slot);
      if (seen.size === 3) break;
    }
  }
  const archived = cue.continuity ? store.recentForRecall(scope, sessionId)
    : store.recall(scope, query, { ...semantic, excludeSession: sessionId, autoCue: cue });
  const seen = new Set();
  for (const row of archived) {
    if (seen.has(row.id)) continue; seen.add(row.id);
    const sourceId = Number.isSafeInteger(row.start_seq) ? contentHash([scope, row.session_id, row.start_seq]) : null;
    const source = sourceId && store.evidence.hasSource(scope, sourceId);
    rows.push({ id: 'archive:' + row.id, layer: 'episode', priority: 40 + (row.score ?? 0), reason: row.score ? 'archive-match' : 'explicit-continuity', scores: row.score ? { keyword: row.lexicalScore, semantic: row.semanticScore, combined: row.score } : { explicitContinuity: true }, data: { id: row.id, content: row.content, session_id: row.session_id, historical: true, ...(row.lineageRedacted ? { user_input_only: true } : {}), timestamp: row.timestamp, source_id: source ? sourceId : null, source_status: source ? 'available' : 'legacy-or-unavailable' } });
  }
  for (const row of store.search(scope, query, { ...semantic, autoCue: cue })) {
    const closeout=row.source?.type==='reviewed-task' && row.source.closeout===1;
    rows.push({id:'note:'+row.id,layer:'note',priority:(closeout?45:50)+row.score,
      reason:closeout?'verified-closeout-match':'note-match',scores:{keyword:row.match.lexical,semantic:row.match.semantic},
      data:{id:row.id,kind:row.kind,content:row.content,source:row.source,
        ...(closeout?{record_type:'closeout',historical:true}:{}),
        ...(row.source?.type==='quoted-proposal'?{source_id:row.source.sourceId}:{})}});
  }
  const alreadyRecalled = new Set(rows.map(row => row.id));
  for (const row of store.evidence.search(scope, query, { autoCue: cue })) {
    const id = 'observation:' + row.id;
    if (alreadyRecalled.has(id)) continue;
    rows.push({ id, layer: row.kind, priority: 80 + row.score, reason: 'current-confirmed-observation', scores: { keyword: row.score }, data: { id: row.id, subject: row.subject, predicate: row.predicate, value: row.value, modality: row.modality, source_mode: row.source_mode, source_id: row.source_id, quote: row.quote, observed_at: row.observed_at, supersedes: row.supersedes } });
  }
  return rows.sort((a, b) => b.priority - a.priority || compareId(a.id, b.id));
}

// Keep a relevant fact from the active project ahead of old-project facts when
// the user has not asked to inspect other projects. Core and master profile
// entries are global documents, so they retain their original priority.
export function includesOtherProjects(query) {
  if (/仅(?:限|查|看)?(?:本|当前)项目|只(?:查|看|搜)(?:本|当前)项目|(?:不要|别|不用|无需|禁止|不允许|不)(?:去|再)?(?:查找?|搜索?|检索|回忆|引用|参考|看|读取|在)?(?:任何)?(?:其他|别的|旧|历史|跨)项目/u.test(query)) return false;
  return /跨项目|所有项目|其他项目|别的项目|另一个项目|旧项目|上个项目|以前的?项目|过去的?项目|历史项目/u.test(query);
}
export function scopedMemoryCandidate(item, candidateScope, currentScope, query) {
  const asksAcrossProjects = includesOtherProjects(query);
  const projectSpecific = item.layer !== 'core' && item.layer !== 'profile';
  const blocked = candidateScope !== currentScope && projectSpecific && !asksAcrossProjects;
  return {
    ...item,
    priority: blocked ? item.priority - 100 : item.priority,
    reason: blocked ? item.reason + ':other-project' : item.reason,
    data: { ...item.data, scope: candidateScope },
    ...(blocked ? { _blocked: true } : {}),
  };
}

