import { contentHash } from './shared/context-contract.mjs';

export const AFFECT_VERSION = 2;
export const AFFECT_LABELS = Object.freeze({ unknown: '未判断', calm: '平静', happy: '开心', sad: '难过', worried: '担心', frustrated: '烦躁', tired: '疲惫', curious: '好奇' });
export const TONE_LABELS = Object.freeze({ natural: '自然', warm: '轻快', gentle: '温和陪伴', steady: '耐心梳理', concise: '简短体贴', repair: '专注修正' });
export const HORMONE_LABELS = Object.freeze({ dopamine: '奖励/新鲜感', cortisol: '压力/修复', oxytocin: '联结/信任', melatonin: '疲劳/休息' });
const TONES = { unknown: 'natural', calm: 'natural', happy: 'warm', sad: 'gentle', worried: 'steady', frustrated: 'repair', tired: 'concise', curious: 'natural' };
const GUIDANCE = { natural: '自然直接地回应。', warm: '可以分享喜悦，保持轻快，不夸大结果。', gentle: '先简短回应感受，再询问或处理实际需要；不强行劝乐观。', steady: '语气平稳，优先梳理当前问题，不反复追问已知信息。', concise: '减少重复和长篇说明，优先最小下一步。', repair: '先落实最新更正，给出具体修复与验证，不用情绪话术替代行动。' };
const EMOTION_HALF_LIFE = 45 * 60 * 1000;
const DIMENSION_HALF_LIFE = 2 * 60 * 60 * 1000;
const HORMONE_HALF_LIFE = 3 * 60 * 60 * 1000;
const EXPIRY = 12 * 60 * 60 * 1000;
const HORMONE_KEYS = Object.keys(HORMONE_LABELS);
const DIMENSION_KEYS = ['valence', 'energy', 'curiosity', 'sociality'];
const BASELINE = Object.freeze({ valence: 0, energy: 56, curiosity: 45, sociality: 45, hormones: { dopamine: 35, cortisol: 25, oxytocin: 35, melatonin: 25 } });
const TARGETS = Object.freeze({
  unknown: { valence: 0, energy: 56, curiosity: 45, sociality: 45, hormones: BASELINE.hormones },
  happy: { valence: 72, energy: 76, curiosity: 61, sociality: 72, hormones: { dopamine: 78, cortisol: 15, oxytocin: 68, melatonin: 18 } },
  sad: { valence: -62, energy: 31, curiosity: 31, sociality: 27, hormones: { dopamine: 18, cortisol: 56, oxytocin: 29, melatonin: 43 } },
  worried: { valence: -28, energy: 50, curiosity: 48, sociality: 35, hormones: { dopamine: 24, cortisol: 78, oxytocin: 36, melatonin: 28 } },
  frustrated: { valence: -52, energy: 62, curiosity: 36, sociality: 20, hormones: { dopamine: 20, cortisol: 86, oxytocin: 18, melatonin: 19 } },
  tired: { valence: -18, energy: 24, curiosity: 25, sociality: 30, hormones: { dopamine: 19, cortisol: 33, oxytocin: 28, melatonin: 82 } },
  calm: { valence: 16, energy: 54, curiosity: 42, sociality: 50, hormones: { dopamine: 40, cortisol: 20, oxytocin: 44, melatonin: 31 } },
  curious: { valence: 30, energy: 67, curiosity: 86, sociality: 55, hormones: { dopamine: 73, cortisol: 24, oxytocin: 39, melatonin: 17 } },
});
const groups = [
  ['happy', '开心|高兴|愉快|兴奋|满意|轻松|happy|excited|glad'],
  ['sad', '难过|伤心|低落|失望|委屈|sad|upset|disappointed'],
  ['worried', '担心|紧张|焦虑|害怕|不安|没把握|worried|anxious|nervous|concerned'],
  ['frustrated', '烦躁|生气|郁闷|frustrated|angry|烦(?=$|了|得|啊|呀|呢)'],
  ['tired', '疲惫|疲倦|累|困|tired|exhausted'],
  ['calm', '平静|放松|calm|relaxed'],
  ['curious', '好奇|感兴趣|想研究|curious'],
];
const prefix = "(?:我(?:(?:现在|今天|最近|此刻|真的|感觉|觉得|感到|有点|很|非常|特别|好|挺|太|确实|有些|有点儿|心里)\\s*){0,6}|I(?: am|’m|'m| feel)(?: really| very| a bit| so)?)\\s*";
const feedbackRules = [
  { emotion: 'frustrated', tone: 'repair', origin: 'interaction-feedback', signal: 'repair-needed', pattern: /还是不对|找错了|没法(?:做|用|完成)?|无法(?:完成|使用)?|不行了?|失败了?|卡住了?|做错了?|没做好|根本没做|一直(?:是同一个|不变|没变)|不符合|不一致|又错了?|还没修好|still\s+(?:wrong|broken|doesn.t work)/iu },
  { emotion: 'worried', tone: 'steady', origin: 'interaction-feedback', signal: 'uncertainty', pattern: /任务还差多少|还差多少|有没有确实|没证明|不确定|是不是根本|看起来还不行|好像.*(?:不行|没法|失败)|担心|怕这|worried|uncertain/iu },
  { emotion: 'happy', tone: 'warm', origin: 'interaction-feedback', signal: 'success-feedback', pattern: /修好了|这次对了|已经好了|完成了?|通过了?|可以了?|谢谢你|感谢|太棒了|great|fixed|works now/iu },
];
const clamp = (value, min, max, fallback = min) => Number.isFinite(Number(value)) ? Math.max(min, Math.min(max, Number(value))) : fallback;
const round = value => Math.round(Number(value));
const targetFor = emotion => TARGETS[emotion] ?? TARGETS.unknown;
const approach = (current, target, weight) => Number(current) + (Number(target) - Number(current)) * weight;
const copyBaseline = () => ({ ...BASELINE, hormones: { ...BASELINE.hormones } });
const empty = () => ({ emotion: 'unknown', tone: 'natural', strength: 0, origin: 'none', quote: '', messageId: null, updatedAt: null, neutralTurns: 0, eventCount: 0, lastSignal: null, ...copyBaseline() });

function normalizeState(value) {
  const source = value && typeof value === 'object' ? value : {};
  const emotion = Object.hasOwn(TARGETS, source.emotion) ? source.emotion : 'unknown';
  const target = targetFor(emotion);
  const hormones = source.hormones && typeof source.hormones === 'object' ? source.hormones : {};
  return {
    ...empty(), ...source,
    emotion,
    tone: Object.hasOwn(TONE_LABELS, source.tone) ? source.tone : TONES[emotion],
    strength: clamp(source.strength, 0, 3, 0),
    quote: typeof source.quote === 'string' ? source.quote.slice(0, 160) : '',
    messageId: typeof source.messageId === 'string' ? source.messageId : null,
    updatedAt: Number.isFinite(Number(source.updatedAt)) ? Number(source.updatedAt) : null,
    neutralTurns: Math.max(0, Math.floor(clamp(source.neutralTurns, 0, 10000, 0))),
    eventCount: Math.max(0, Math.floor(clamp(source.eventCount, 0, Number.MAX_SAFE_INTEGER, 0))),
    lastSignal: typeof source.lastSignal === 'string' ? source.lastSignal.slice(0, 80) : null,
    valence: clamp(source.valence, -100, 100, emotion === 'unknown' ? BASELINE.valence : target.valence),
    energy: clamp(source.energy, 0, 100, emotion === 'unknown' ? BASELINE.energy : target.energy),
    curiosity: clamp(source.curiosity, 0, 100, emotion === 'unknown' ? BASELINE.curiosity : target.curiosity),
    sociality: clamp(source.sociality, 0, 100, emotion === 'unknown' ? BASELINE.sociality : target.sociality),
    hormones: Object.fromEntries(HORMONE_KEYS.map(key => [key, clamp(hormones[key], 0, 100, target.hormones[key])])),
  };
}

function strengthFor(text) {
  let value = 1;
  if (/(?:非常|特别|极其|根本|完全|一直|真的|太|又)/u.test(text)) value += 1;
  if (/[!！]{2,}|(?:气死|崩溃|彻底)/u.test(text)) value += 1;
  return Math.min(3, value);
}

function cleanInput(text) {
  const prepared = text.slice(0, 8000).split(/\n\s*\n/).filter(p => !/^(?:请)?(?:翻译|改写|润色|复述|朗读|分析以下|分析下面|例句|台词|角色对白)/u.test(p.trim())).join('\n');
  return prepared.replace(/\x60{3}[\s\S]*?\x60{3}|~~~[\s\S]*?~~~/g, ' ').replace(/^[ \t]*>.*$/gm, ' ').replace(/\x60[^\x60]*\x60|“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"/g, ' ');
}

// Local cues are deterministic. They describe interaction state, not medical emotion recognition.
export function detectAffect(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const clean = cleanInput(text);
  const present = clean.split(/(?<=[。！？!?])/u).filter(p => !/(?:这是|那是|那只是|那只是我|这是我)(?:昨天|以前|过去|当时|上次).*(?:感受|情绪|心情)/u.test(p)).join('');
  const clauses = present.match(/[^。！？!?；;.\n，,]+[。！？!?；;.\n，,]?/gu) ?? [];
  let found = null;
  for (const raw of clauses) {
    const value = raw.trim();
    if (!value || /^(?:如果|假如|假设|比如|例如|翻译|例句|请把|角色|台词|他说|她说)/u.test(value)) continue;
    const clause = value.replace(/[。！？!?；;.,，]$/u, '').trim();
    if (/(?:的时候|的话|时(?:会|就)|就会|开心果|难过关|才怪)/u.test(clause)) continue;
    if (/^(?:我)?(?:现在|已经|感觉)?(?:好多了|没事了|好些了|缓过来了)$/u.test(clause)) { found = { emotion: 'calm', tone: 'natural', origin: 'self-report', signal: 'self-report', quote: clause, intensity: strengthFor(clause) }; continue; }
    if (/^我(?:现在|今天|真的|感觉|觉得)?(?:很)?不(?:开心|高兴)/u.test(clause)) { found = { emotion: 'sad', tone: 'gentle', origin: 'self-report', signal: 'self-report', quote: clause.slice(0, 160), intensity: strengthFor(clause) }; continue; }
    if (/^我(?:现在|今天|真的|感觉|觉得|很)?(?:开心|高兴)(?:不起来|不了)/u.test(clause)) { found = { emotion: 'sad', tone: 'gentle', origin: 'self-report', signal: 'self-report', quote: clause.slice(0, 160), intensity: strengthFor(clause) }; continue; }
    let direct = false;
    for (const [emotion, words] of groups) {
      if (new RegExp('^' + prefix + '(?:并不|没有|不再|不是|不|not\\s+)(?:觉得|感到|那么|很)?(?:' + words + ')', 'iu').test(clause)) { found = { emotion: 'unknown', tone: 'natural', origin: 'self-correction', signal: 'self-correction', quote: clause.slice(0, 160), intensity: 1 }; direct = true; break; }
      if (new RegExp('^' + prefix + '(?:' + words + ')(?:$|[^a-z])', 'iu').test(clause)) { found = { emotion, tone: TONES[emotion], origin: 'self-report', signal: 'self-report', quote: clause.slice(0, 160), intensity: strengthFor(clause) }; direct = true; break; }
    }
    if (direct) continue;
    for (const rule of feedbackRules) {
      if (rule.pattern.test(clause)) { found = { emotion: rule.emotion, tone: rule.tone, origin: rule.origin, signal: rule.signal, quote: clause.slice(0, 160), intensity: strengthFor(clause) }; break; }
    }
  }
  if (found) return found;
  for (const rule of feedbackRules) {
    if (rule.pattern.test(clean)) return { emotion: rule.emotion, tone: rule.tone, origin: rule.origin, signal: rule.signal, quote: clean.trim().slice(0, 160), intensity: strengthFor(clean) };
  }
  if (/^(?:我)?(?:好奇|很想知道|想研究|想看看)/u.test(clean.trim())) return { emotion: 'curious', tone: 'natural', origin: 'self-report', signal: 'self-report', quote: clean.trim().slice(0, 160), intensity: strengthFor(clean) };
  return null;
}

function ageState(value, now) {
  const state = normalizeState(value);
  if (!state.updatedAt) return state;
  const elapsed = Math.max(0, Number(now) - state.updatedAt);
  const emotionFactor = Math.pow(0.5, elapsed / EMOTION_HALF_LIFE);
  const dimensionFactor = Math.pow(0.5, elapsed / DIMENSION_HALF_LIFE);
  const hormoneFactor = Math.pow(0.5, elapsed / HORMONE_HALF_LIFE);
  state.strength = Math.min(state.strength, round(state.strength * emotionFactor), Math.max(0, 3 - Math.floor(state.neutralTurns / 3)));
  state.valence = round(state.valence * dimensionFactor);
  state.energy = round(BASELINE.energy + (state.energy - BASELINE.energy) * dimensionFactor);
  state.curiosity = round(BASELINE.curiosity + (state.curiosity - BASELINE.curiosity) * dimensionFactor);
  state.sociality = round(BASELINE.sociality + (state.sociality - BASELINE.sociality) * dimensionFactor);
  for (const key of HORMONE_KEYS) state.hormones[key] = round(BASELINE.hormones[key] + (state.hormones[key] - BASELINE.hormones[key]) * hormoneFactor);
  if (elapsed >= EXPIRY || state.strength <= 0) { state.emotion = 'unknown'; state.tone = 'natural'; state.strength = 0; state.origin = 'none'; state.quote = ''; state.messageId = null; }
  return state;
}

function blendState(previous, cue, now) {
  const state = normalizeState(previous), target = targetFor(cue.emotion), intensity = clamp(cue.intensity, 1, 3, 1), weight = 0.20 + intensity * 0.10;
  for (const key of DIMENSION_KEYS) state[key] = round(approach(state[key], target[key], weight));
  for (const key of HORMONE_KEYS) state.hormones[key] = round(approach(state.hormones[key], target.hormones[key], weight));
  state.emotion = cue.emotion; state.tone = cue.tone ?? TONES[cue.emotion] ?? 'natural'; state.strength = Math.min(3, Math.max(intensity, Math.round(state.strength * 0.55)));
  state.origin = cue.origin ?? 'interaction'; state.lastSignal = cue.signal ?? cue.origin ?? 'interaction'; state.quote = cue.quote ?? ''; state.messageId = cue.messageId ?? state.messageId; state.updatedAt = now; state.neutralTurns = 0; state.eventCount += 1;
  return state;
}

function memoryWeightsForState(state) {
  const s = normalizeState(state), h = s.hormones;
  const fatiguePenalty = Math.round(Math.max(0, h.melatonin - 55) * 0.08);
  return {
    profile: Math.round((h.oxytocin - 35) * 0.18 + (h.cortisol - 25) * 0.04),
    core: Math.round((h.oxytocin - 35) * 0.10 + (h.cortisol - 25) * 0.05),
    episode: Math.round((h.cortisol - 25) * 0.16 + (h.dopamine - 35) * 0.06 - fatiguePenalty),
    experience: Math.round((h.dopamine - 35) * 0.14 + (h.cortisol - 25) * 0.08 - fatiguePenalty),
    note: Math.round((h.dopamine - 35) * 0.08 + (h.cortisol - 25) * 0.05 - fatiguePenalty),
    affect: 0,
  };
}

export function affectScope(agent) {
  const h = agent?.session?.header;
  if (!h?.id) throw new Error('请先选择会话');
  return contentHash([h.cwd ?? '', h.id]);
}

export class AffectStore {
  constructor(db, { now = Date.now } = {}) {
    this.db = db; this.now = now; this.generation = 0; this.scopeGenerations = new Map();
    db.exec('CREATE TABLE IF NOT EXISTS yunshu_affect_config(id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL); INSERT OR IGNORE INTO yunshu_affect_config VALUES(1,1); CREATE TABLE IF NOT EXISTS yunshu_affect_sessions(scope TEXT PRIMARY KEY,last_key TEXT NOT NULL,state TEXT NOT NULL,touched INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS yunshu_affect_seen(scope TEXT NOT NULL,message_key TEXT NOT NULL,PRIMARY KEY(scope,message_key)); CREATE TABLE IF NOT EXISTS yunshu_affect_events(scope TEXT NOT NULL,message_key TEXT NOT NULL,event TEXT NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(scope,message_key)); INSERT OR IGNORE INTO yunshu_affect_seen SELECT scope,message_key FROM yunshu_affect_events;');
  }
  generationFor(scope) { return this.generation + ':' + (this.scopeGenerations.get(scope) ?? 0); }
  enabled() { return this.db.prepare('SELECT enabled FROM yunshu_affect_config WHERE id=1').get().enabled === 1; }
  age(state) { return ageState(state, this.now()); }
  read(scope) {
    const row = this.db.prepare('SELECT state FROM yunshu_affect_sessions WHERE scope=?').get(scope);
    const state = row ? this.age(JSON.parse(row.state)) : empty();
    return { enabled: this.enabled(), ...state, label: AFFECT_LABELS[state.emotion], toneLabel: TONE_LABELS[state.tone], hormoneLabels: HORMONE_LABELS, memoryWeights: memoryWeightsForState(state), method: 'local-affect-hormone-v2', version: AFFECT_VERSION };
  }
  update(scope, message, expectedGeneration = this.generationFor(scope)) {
    if (message?.role !== 'user' || message.source?.kind !== 'user' || typeof message.id !== 'string' || !message.id) return this.read(scope);
    const text = (message.content ?? []).filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n');
    if (!text.trim()) return this.read(scope);
    const key = contentHash([message.id, text]), now = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT * FROM yunshu_affect_sessions WHERE scope=?').get(scope);
      const seen = row?.last_key === key || this.db.prepare('SELECT 1 FROM yunshu_affect_seen WHERE scope=? AND message_key=?').get(scope, key);
      if (!seen) {
        this.db.prepare('INSERT OR IGNORE INTO yunshu_affect_seen VALUES(?,?)').run(scope, key);
        if (expectedGeneration !== this.generationFor(scope)) { this.db.exec('COMMIT'); return this.read(scope); }
        const enabled = this.enabled(), cue = enabled ? detectAffect(text) : null;
        let state = enabled && row ? this.age(JSON.parse(row.state)) : empty();
        if (cue) state = blendState(state, { ...cue, messageId: message.id }, now);
        else { state.neutralTurns += 1; state.lastSignal = 'neutral'; state = this.age(state, now); }
        const event = { messageId: message.id, cue: cue ?? null, state: { emotion: state.emotion, strength: state.strength, hormones: state.hormones } };
        this.db.prepare('INSERT INTO yunshu_affect_sessions VALUES(?,?,?,?) ON CONFLICT(scope) DO UPDATE SET last_key=excluded.last_key,state=excluded.state,touched=excluded.touched').run(scope, key, JSON.stringify(state), now);
        this.db.prepare('INSERT INTO yunshu_affect_events VALUES(?,?,?,?)').run(scope, key, JSON.stringify(event), now);
        this.db.prepare('DELETE FROM yunshu_affect_events WHERE scope=? AND rowid NOT IN (SELECT rowid FROM yunshu_affect_events WHERE scope=? ORDER BY rowid DESC LIMIT 100)').run(scope, scope);
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    return this.read(scope);
  }
  memoryWeights(scope) { return memoryWeightsForState(this.read(scope)); }
  rankCandidates(scope, candidates) {
    const state = this.read(scope), weights = state.memoryWeights;
    return (Array.isArray(candidates) ? candidates : []).map(item => {
      const boost = Number.isFinite(weights[item.layer]) ? weights[item.layer] : 0;
      return { ...item, priority: Number(item.priority ?? 0) + boost, reason: boost ? item.reason + ':affect-' + (boost > 0 ? 'boost' : 'cooldown') : item.reason, scores: { ...(item.scores ?? {}), affectBoost: boost, hormoneState: state.hormones } };
    });
  }
  setEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('情感开关无效');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE yunshu_affect_config SET enabled=? WHERE id=1').run(Number(enabled));
      if (!enabled) {
        this.db.prepare('UPDATE yunshu_affect_sessions SET state=?').run(JSON.stringify(empty()));
        this.db.prepare('UPDATE yunshu_affect_events SET event=?').run(JSON.stringify({ cleared: true }));
      }
      this.db.exec('COMMIT'); this.generation++;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  reset(scope) {
    this.db.prepare('UPDATE yunshu_affect_sessions SET state=? WHERE scope=?').run(JSON.stringify(empty()), scope);
    this.db.prepare('UPDATE yunshu_affect_events SET event=? WHERE scope=?').run(JSON.stringify({ cleared: true }), scope);
    this.scopeGenerations.set(scope, (this.scopeGenerations.get(scope) ?? 0) + 1);
    return this.read(scope);
  }
  candidate(scope) {
    const s = this.read(scope);
    if (!s.enabled || !s.strength) return null;
    return { id: 'affect:current', layer: 'affect', priority: 85 + s.strength, reason: s.origin, scores: { strength: s.strength, valence: s.valence, hormones: s.hormones }, data: { emotion: s.emotion, responseTone: s.tone, intensity: s.strength, valence: s.valence, energy: s.energy, curiosity: s.curiosity, sociality: s.sociality, hormones: s.hormones, source: { kind: s.origin, signal: s.lastSignal, messageId: s.messageId, quote: s.quote }, temporary: true, guidance: GUIDANCE[s.tone] } };
  }
}

export const __test = { ageState, blendState, empty, normalizeState, memoryWeightsForState };
