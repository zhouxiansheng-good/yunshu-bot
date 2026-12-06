import { enabled, requireFeature, featureTool, onChange } from '../system/policy.mjs';
import { registerCwdCompatibility } from './prompt-cwd.mjs';
import { dshHomePath } from '@deepseek-ai/dsh-home-paths';
import { z } from 'zod';
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm';
import { remoteSpec } from './shared/remote-spec.mjs';
import { requireOwner, registerRemote, dataError } from './shared/host.mjs';
import { IdentityStore, renderIdentity, PERSONAL_RULES_SECTION, legacyIdentityBudgetText, validateIdentityContent, IDENTITY_LIMITS } from './identity.mjs';
import { StandardsStore } from './standards.mjs';
import { composeContext } from './composer.mjs';
import { AffectStore, affectScope } from './affect.mjs';
import { estimateContextTokens, compareId } from './shared/context-contract.mjs';
import { createSharedRulesSnapshot, renderSharedRulesSection } from './shared/community-rules.mjs';
function memoryScope(memory, agent) {
  if (!memory?.scopeFor) return null;
  try { return memory.scopeFor(agent); }
  catch (error) { if (error?.code !== 'INVALID_SCOPE') throw error; return null; }
}

function withoutReferencePacket(text) {
  return text.split(/(\r?\n)/u).map(line => {
    if (!line.startsWith('{"capabilities":') || !line.endsWith('"type":"yunshu_reference_data"}')) return line;
    try {
      const value = JSON.parse(line);
      return Object.keys(value).length === 4 && value.type === 'yunshu_reference_data' && value.instructions === false &&
        Array.isArray(value.capabilities) && Array.isArray(value.records) ? '' : line;
    } catch (error) { if (!(error instanceof SyntaxError)) throw error; return line; }
  }).join('');
}

const ownSources = new Set(['yunshu-memory', 'yunshu-persona']);
const withoutPersonaSections = assembly => ({ ...assembly, sections: assembly.sections.filter(
  s => s.name !== PERSONAL_RULES_SECTION && s.name !== 'yunshu-reference') });
const missing = id => ({ id, state: 'not_installed', configured: false, evidence: 'service-absent', checkedAt: new Date().toISOString() });
const messageText = message => message?.role === 'user' && message.source?.kind === 'user'
  ? (message.content ?? []).filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n').slice(0, 4000) : '';
export const remoteInfo = remoteSpec('yunshuPersona', z, createTypertRemoteInfo);
export default class YunshuPersona extends TypertRemoteService {
  static inject = ['typert', 'tools', 'agents', 'systemPrompt'];
  get controlsContext() { return enabled('persona') && !this.closed && !!this.identitySection; }
  constructor(ctx, config = {}) {
    super(ctx, 'yunshuPersona');
    this.ownerContext = ctx;
    this.closed = false; this.last = new WeakMap(); this.latestMessage = new WeakMap(); this.rulesSnapshot = null;
    this.dynamicSection = config.dynamicSection !== false && typeof ctx.systemPrompt?.section === 'function';
    const maxTokens = config.maxContextTokens ?? 10000, maxChars = config.maxContextChars ?? 30000;
    this.budget = { maxTokens, maxChars, maxReferenceTokens: config.maxReferenceTokens ?? Math.min(2200, maxTokens), maxReferenceChars: config.maxReferenceChars ?? Math.min(6500, maxChars) };
    this.database = config.database;
    this.activationError = null;
    this.lifetime = new AbortController();
    ctx.effect(() => () => { this.closed = true; this.lifetime.abort(); this.releasePersona(); });
    // Keep RPC, media and health registered. Only the effective persona switch owns its DB and prompt sections.
    let active = enabled('persona');
    if (active) this.openPersona();
    onChange(ctx, () => {
      const next = enabled('persona');
      if (this.closed || next === active) return;
      active = next;
      if (!next) { this.releasePersona(); return; }
      // One failed optional component must not prevent other feature subscribers from seeing this toggle.
      try { this.openPersona(); } catch (error) { this.activationError = error; }
    });
    registerCwdCompatibility(ctx);
    registerRemote(ctx, remoteInfo);
    if (this.dynamicSection) {
      const contextScopes = new WeakMap();
      ctx.on('agent/request', async ({agent,turn,step,signal}, next) => {
        const config = await next();
        signal.throwIfAborted();
        const session = agent.session;
        const scope = this.controlsContext && enabled('memory') ? memoryScope(ctx.get('yunshuMemory'), agent) : null;
        if (contextScopes.get(session) === scope) return config;
        // The step is open. Retire only the old reference packet from model history;
        // leave the original event, owner rules and the rest of the prompt in place.
        for (const seq of [...session.surface.nodes]) {
          const event = session.eventAt(seq);
          const message = event?.type === 'system/message' ? event.data.message : null;
          const block = message?.content.length === 1 ? message.content[0] : null;
          if (message?.source?.kind !== 'system-prompt' || block?.type !== 'text') continue;
          const clean = withoutReferencePacket(block.text);
          if (clean === block.text) continue;
          session.append('system/message', {turn,step,message:createSystemMessage(clean)}, {
            surfaceOp:{op:'replace',startSeq:seq,endSeq:seq},sourceEventSeqs:[seq],
          });
        }
        contextScopes.set(session, scope);
        return config;
      }, {prepend:true});
      // The host assembles the system prompt before pre-step. Replace this
      // section at assembly time so old reference snapshots never accumulate.
      ctx.on('agent/inbox/claimed', ({ agent, message }) => {
        if (this.controlsContext && agent && message?.role === 'user' && message.source?.kind === 'user')
          this.latestMessage.set(agent, message);
      });
      ctx.on('system-prompt/assemble', async (_base, context, next) => {
        const generation = this.identity;
        const assembly = await next();
        if (!this.controlsContext || this.identity !== generation) return withoutPersonaSections(assembly);
        const agent = context.agent;
        if (!agent) return assembly;
        const latest = this.latestMessage.get(agent) ?? this.sessionMessage(agent);
        const text = await this.composeFor(agent, messageText(latest), context.signal, latest);
        context.signal?.throwIfAborted();
        if (!this.controlsContext || this.identity !== generation) return withoutPersonaSections(assembly);
        const entry = assembly.sections.find(item => item.name === 'yunshu-reference');
        if (entry) { entry.text = text; entry.interpolate = false; }
        return assembly;
      }, { prepend: true });
    }
    const output = { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] };
    featureTool(ctx,defineTool({
      name: 'yunshu_capabilities', description: 'Inspect registered host tools and Yunshu component health. Configured/registered does not prove end-to-end operation. Use an exact tool name to inspect its arguments. Read-only; no probes or network calls.',
      parameters: { query: { type: 'string', required: true } }, output,
      execute: async ({ query }, exec) => { exec.signal.throwIfAborted(); return this.capabilities(exec.agent, query); },
    }));
    featureTool(ctx,defineTool({
      name: 'yunshu_media_observe', description: 'Save a sourced model observation after the host actually interpreted an image or audio attachment in this conversation. Never infer taste, smell or other unseen properties. This is a model inference, not a user fact. An omitted source_id selects the latest user media in this session.',
      parameters: { description: { type: 'string', required: true }, source_id: { type: 'string' }, part_index: { type: 'number' } }, output,
      execute: async ({ description, source_id, part_index }, exec) => {
        exec.signal.throwIfAborted();
        if (typeof description !== 'string' || !description.trim() || description.length > 1200) throw new Error('附件内容描述无效');
        const memory = this.memory(), scope = memory.scopeFor(exec.agent), sessionId = exec.agent.session.header.id;
        const recent = memory.store.evidence.sources(scope, { sessionId, limit: 50 });
        const source = source_id ? memory.store.evidence.source(scope, source_id) : recent.map(row => memory.store.evidence.source(scope, row.id)).find(row => row?.role === 'user' && row.payload.parts.some(part => ['image', 'audio'].includes(part.type)));
        if (!source || source.role !== 'user' || source.session_id !== sessionId) throw new Error('当前会话没有对应的用户附件来源');
        const index = part_index ?? source.payload.parts.findIndex(part => ['image', 'audio'].includes(part.type));
        if (!Number.isSafeInteger(index) || index < 0 || index >= source.payload.parts.length) throw new Error('附件编号无效');
        const part = source.payload.parts[index];
        if (!['image', 'audio'].includes(part.type)) throw new Error('只接收实际处理过的图片或音频');
        const value = description.trim();
        const observation = memory.store.evidence.add(scope, { subject: (part.type === 'image' ? '图片' : '音频') + '附件 ' + (index + 1), predicate: '内容', value, modality: part.type, source_mode: 'model_inference', source_id: source.id, quote: value, kind: 'observation' }, { confirmed: true });
        return { id: observation.id, source_id: source.id, part_index: index, modality: part.type, source_mode: 'model_inference', state: observation.state };
      },
    }));
    featureTool(ctx,defineTool({
      name: 'yunshu_context_status', description: 'Read context composition budget, omissions and hashes for this agent. Estimated tokens are not billed tokens; cache usage is unknown unless actually observed.', parameters: {}, output,
      execute: async (_args, exec) => { exec.signal.throwIfAborted(); return this.last.get(exec.agent) ?? { status: 'not_composed' }; },
    }));
    ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
      const decision = await next();
      if (decision.kind === 'reject' || signal.aborted || this.closed) return decision;
      if (!this.controlsContext) {
        // Only retire our own fallback; a separately enabled memory component still owns its messages.
        return decision.messages.some(m => m.source?.kind === 'yunshu-persona')
          ? { ...decision, messages: decision.messages.filter(m => m.source?.kind !== 'yunshu-persona') } : decision;
      }
      if (this.dynamicSection) return decision;
      const generation = this.identity;
      const clean = decision.messages.filter(m => !ownSources.has(m.source?.kind));
      const latest = clean.findLast(m => m.role === 'user' && m.source?.kind === 'user');
      let text;
      try { text = await this.composeFor(agent, messageText(latest), signal, latest); }
      catch (error) { if (signal.aborted || this.closed) return { ...decision, messages: clean }; throw error; }
      if (signal.aborted || !this.controlsContext || this.identity !== generation || !text) return { ...decision, messages: clean };
      return { ...decision, messages: [...clean, createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'yunshu-persona', form: 'snapshot', sections: [{ name: 'yunshu-reference', text }] } })] };
    }, { prepend: true });
  }
  openPersona() {
    if (this.identity || this.closed || !enabled('persona')) return;
    this.activationError = null;
    try {
      this.identity = new IdentityStore(this.database ?? dshHomePath('plugins', 'yunshu-persona', 'identity.sqlite'));
      this.standards = new StandardsStore(this.identity.db);
      this.affectError = null;
      try { this.affect = new AffectStore(this.identity.db); } catch { this.affectError = '情感状态暂不可用'; }
      this.checkIdentity(this.identity.read().content);
      this.refreshIdentity();
      if (this.dynamicSection) this.referenceSection = this.ownerContext.systemPrompt.section({
        name: 'yunshu-reference', order: 960, interpolate: false, text: '',
      });
    } catch (error) {
      this.releasePersona();
      throw error;
    }
  }
  releasePersona() {
    const identity = this.identity, offIdentity = this.identitySection, offReference = this.referenceSection;
    this.identitySection = this.referenceSection = this.identity = this.standards = this.affect = null;
    this.rulesSnapshot = this.affectError = this.activationError = null;
    this.last = new WeakMap(); this.latestMessage = new WeakMap();
    try { offReference?.(); } finally { try { offIdentity?.(); } finally { identity?.close(); } }
  }
  sessionMessage(agent) {
    const events = agent?.session?.snapshotEvents?.() ?? agent?.session?.events ?? [];
    if (!Array.isArray(events)) return null;
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.type !== 'user/message') continue;
      const message = events[i].data?.message ?? events[i].data;
      if (message?.role === 'user' && message.source?.kind === 'user') return message;
    }
    return null;
  }
  async composeFor(agent, query, signal, latest) {
    if (!this.controlsContext) return '';
    const generation = this.identity;
    const affectGeneration = this.affect && agent?.session?.header?.id ? this.affect.generationFor(affectScope(agent)) : null;
    const states = this.componentHealth(), memory = enabled('memory') && this.ctx.get('yunshuMemory');
    let candidates = [];
    try {
      if (memory?.contextCandidates && query.trim()) {
        const capturedScope = memoryScope(memory, agent);
        const recalled = capturedScope === null ? [] : await memory.contextCandidates(agent, query, signal);
        // The lookup may have yielded (for example for an embedding). Do not send data for a replaced directory.
        candidates = capturedScope === memoryScope(memory, agent) ? recalled : [];
        const profile = memory.store.master().content;
        // Only owner-saved conversation settings apply without a topical match.
        for (const [group, key] of [['identity','称呼'], ['preferences','交流语言'], ['preferences','回复方式'], ['preferences','篇幅']]) {
          const value = profile[group]?.[key];
          const field = group + '.' + key;
          if (typeof value !== 'string' || !value.trim() || value.length > 160 ||
              candidates.some(c => c.id === 'master:' + field)) continue;
          candidates.push({ id: 'master:' + field, layer: 'profile', priority: 74,
            reason: 'saved-conversation-setting', data: { key: field, value, owner: 'user', provenance: 'user-maintained-profile' } });
        }
      }
    }
    catch (error) {
      signal?.throwIfAborted();
      const state = states.find(item => item.id === 'memory');
      if (state) Object.assign(state, { state: 'failed', evidence: 'retrieval-failed' });
    }
    signal?.throwIfAborted();
    if (!this.controlsContext || this.identity !== generation) return '';
    let affectState = null;
    try {
      if (this.affect) {
        const scope = affectScope(agent);
        affectState = this.affect.update(scope, latest, affectGeneration);
        const candidate = affectGeneration === this.affect.generationFor(scope) ? this.affect.candidate(scope) : null;
        if (candidate) candidates.push(candidate);
        // Hormone/drive weights are applied after the current message updates the state,
        // so this turn's retrieval can actually change instead of showing a fixed label.
        candidates = this.affect.rankCandidates(scope, candidates);
        this.affectError = null;
      }
    } catch { this.affectError = '情感状态暂不可用'; }
    const relevantStates = states.filter(item => item.id === 'memory' && item.state !== 'ready' || item.id === 'voice' && /语音|声音|听|朗读|麦克风|说话|voice|audio/i.test(query));
    try {
      const sharedRules = this.sharedRulesSnapshot();
      const packet = composeContext({ identityText: sharedRules.text, candidates, capabilities: relevantStates, ...this.budget });
      this.last.set(agent, { status: 'composed', mode: this.dynamicSection ? 'host-section' : 'pre-step-fallback',
        assistantName: this.identity.read().content.name, ...packet.diagnostics, affect: affectState ? { observedMessage: Boolean(latest), emotion: affectState.emotion, signal: affectState.lastSignal, eventCount: affectState.eventCount, memoryWeights: affectState.memoryWeights } : null, componentHealth: states });
      return packet.text;
    } catch {
      this.last.set(agent, { status: 'degraded', reason: 'composition-failed', componentHealth: states });
      return '';
    }
  }
  memory() { const service = this.ctx.get('yunshuMemory'); if (!service?.store?.evidence || !service.scopeFor) throw new Error('请启用兼容版本的云舒记忆插件'); return service; }
  checkIdentity(content, standards = this.standards.list()) {
    const clean = validateIdentityContent(content);
    const rendered = renderIdentity({ instanceId: 'validation', version: 'validation', content: clean }, standards);
    createSharedRulesSnapshot({ identity: { instanceId: 'validation', version: 'validation' }, text: rendered });
    const standardText = standards.map(row => row.text).join('\n');
    if (estimateContextTokens(legacyIdentityBudgetText(clean) + standardText) > Math.min(IDENTITY_LIMITS.contextTokens, Math.floor(this.budget.maxTokens * 0.6))) throw new Error('个人规则过长，超过上下文预算，请缩短协作约定或个人标准');
    composeContext({ identityText: rendered, ...this.budget });
  }
  sharedRulesSnapshot() {
    if (this.closed || !this.identity || !enabled('persona')) return null;
    const identity = this.identity.read();
    const snapshot = createSharedRulesSnapshot({ identity, text: renderIdentity(identity, this.standards.list()) });
    this.rulesSnapshot = snapshot;
    return snapshot;
  }
  refreshIdentity() {
    if (this.closed || !this.identity || !enabled('persona')) return;
    this.identitySection?.();
    // Remote requests carry their own invocation context. Registration must
    // belong to the plugin owner, otherwise an edit can leak past unload.
    const snapshot = this.sharedRulesSnapshot();
    this.identitySection = this.ownerContext.systemPrompt.section({ name: PERSONAL_RULES_SECTION, order: 950, interpolate: false, text: renderSharedRulesSection(snapshot) });
  }
  affectStatus(agent) {
    try {
      if (!this.affect || this.affectError) return { available: false, error: this.affectError ?? '情感状态暂不可用' };
      const state = this.affect.read(affectScope(agent));
      return { available: true, ...state, memoryMatches: state.enabled && state.strength ? (this.last.get(agent)?.selected ?? []).filter(s => s.layer !== 'affect').length : 0 };
    } catch { return { available: false, error: '情感状态暂不可用' }; }
  }
  componentHealth() {
    return [['memory', 'yunshuMemory'], ['voice', 'yunshuVoice']].map(([id, key]) => {
      const service = this.ctx.get(key);
      if (!service) return missing(id);
      if (!service.health) return { id, state: 'unknown', configured: null, evidence: 'health-interface-missing', checkedAt: new Date().toISOString() };
      try { return service.health(); } catch { return { id, state: 'failed', configured: null, evidence: 'health-check-failed', checkedAt: new Date().toISOString() }; }
    });
  }
  capabilities(agent, query = '') {
    if (typeof query !== 'string' || query.length > 300) throw new Error('能力查询无效');
    const schemas = this.ctx.tools.schemas(agent).sort((a, b) => compareId(a.name, b.name));
    const key = query.toLowerCase(), matches = schemas.filter(s => !s.name.startsWith('yunshu_') || this.ctx.get('yunshuControl')?.toolEnabled(s.name)!==false).filter(s => !key || s.name.toLowerCase().includes(key) || s.description?.toLowerCase().includes(key));
    return { extensions:(this.ctx.get('yunshuControl')?.catalog()??[]).filter(x=>x.active), components:this.componentHealth().map(c=>enabled(c.id)?c:{id:c.id,state:'disabled'}), tools: matches.slice(0, 50).map(s => ({ name: s.name, description: s.description, ...(s.name === query ? { parameters: s.parameters } : {}), state: 'registered-not-probed' })), total: matches.length, truncated: matches.length > 50, coverage: 'tools-visible-to-this-agent-and-yunshu-components', networkProbed: false };
  }
  async request(agent, action, payload, signal) {
    requireOwner(this.ctx, signal);
    try {
      requireFeature('persona');
      if (this.activationError) throw this.activationError;
      const p = z.record(z.string(), z.json()).parse(payload);
      if (action === 'persona-status' || action === 'status') {
        const identity = this.identity.read(), shared = this.sharedRulesSnapshot();
        const legacy = action === 'status';
        // The persona pane only projects persona data. Old clients still receive their combined status.
        return {
          identity, standards: this.standards.list(),
          rules: { registered: !!this.identitySection && !this.closed, automatic: true, section: PERSONAL_RULES_SECTION,
            version: identity.version, shared: { schema: shared.schema, source: shared.source, section: shared.section,
              instanceId: shared.instanceId, version: shared.version, digest: shared.digest,
              textInjectedToHostSection: !!this.identitySection && !this.closed },
            limits: { ...IDENTITY_LIMITS, contextTokens: Math.min(IDENTITY_LIMITS.contextTokens, Math.floor(this.budget.maxTokens * 0.6)) } },
          ...(legacy ? { components: this.componentHealth(), context: this.last.get(agent) ?? { status: 'not_composed' },
            budget: this.budget } : {}),
          affect: this.affectStatus(agent),
        };
      }
      if (action === 'affect-enable') { if (!this.affect) throw new Error('情感状态暂不可用'); this.affect.setEnabled(p.enabled); return this.affectStatus(agent); }
      if (action === 'affect-reset') { if (!this.affect) throw new Error('情感状态暂不可用'); this.affect.reset(affectScope(agent)); return this.affectStatus(agent); }
      if (action === 'capabilities') return this.capabilities(agent, p.query ?? '');
      if (action === 'identity-history') return this.identity.history();
      if (action === 'standards-history') return this.standards.history(p.familyId);
      if (action === 'standards-create') { const saved = this.standards.create(p.standard, p.confirmed, next => this.checkIdentity(this.identity.read().content, next)); this.refreshIdentity(); return saved; }
      if (action === 'standards-revise') { const saved = this.standards.revise(p.id, p.version, p.standard, p.confirmed, next => this.checkIdentity(this.identity.read().content, next)); this.refreshIdentity(); return saved; }
      if (action === 'standards-withdraw') { const saved = this.standards.withdraw(p.id, p.version, p.reason, p.confirmed); this.refreshIdentity(); return saved; }
      if (action === 'identity-save') { this.checkIdentity(p.content); const saved = this.identity.save(p.content, p.version, p.confirmed); this.refreshIdentity(); return saved; }
      if (action === 'identity-restore') {
        const old = this.identity.history().find(r => r.version === p.targetVersion); if (!old) throw new Error('身份历史不存在');
        this.checkIdentity(old.content); const saved = this.identity.restore(p.targetVersion, p.version, p.confirmed); this.refreshIdentity(); return saved;
      }
      throw new Error('未知人格操作');
    } catch (error) { throw dataError(error); }
  }
}
