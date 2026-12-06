import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

const PROVIDERS = ['claude', 'codex'];
const DEFAULT_ROLES = {
  plan: ['claude', 'codex'],
  execute: ['codex'],
  review: ['claude', 'codex'],
};
const FAILURE_CODES = new Set(['CONNECTION', 'TIMEOUT', 'UPSTREAM_5XX', 'PROXY', 'NETWORK_SIGNAL']);

const iso = clock => new Date(clock()).toISOString();
const safe = (value, fallback = '') => typeof value === 'string' ? value.slice(0, 300) : fallback;
function atomic(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  renameSync(temp, path);
}
function read(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}
function normalizeStatus(value) {
  const providers = value?.providers && typeof value.providers === 'object' ? value.providers : {};
  return Object.fromEntries(Object.keys(providers).map(provider => {
    const row = providers[provider] ?? {};
    return [provider, { available: row.available === true, ready: row.ready === true,
      reason: safe(row.reason, 'status-unavailable') }];
  }));
}
function roleOrder(role, configured) {
  const value = configured?.[role] ?? DEFAULT_ROLES[role];
  if (!Array.isArray(value)) return [...DEFAULT_ROLES[role]];
  const result = [...new Set(value.filter(provider => typeof provider==='string'&&provider.length>0))];
  return result.length ? result : [...DEFAULT_ROLES[role]];
}

/**
 * Provider watchdog. It owns only provider health and failover state. It never
 * replays a business task; the role runner decides whether a retry is idempotent.
 */
export class ProviderResilienceSupervisor {
  constructor({ file, status, repair = async () => ({ repaired: false, reason: 'no-repair-hook' }),
    notify = async () => {}, roleProviders = DEFAULT_ROLES, clock = Date.now,
    intervalMs = 24 * 60 * 60 * 1000, repairAttempts = 2, repairDelayMs = 1500 } = {}) {
    if (typeof file !== 'string' || !file) throw new TypeError('provider resilience state file is required');
    if (typeof status !== 'function') throw new TypeError('provider resilience status callback is required');
    this.file = file; this.statusProbe = status; this.repair = repair; this.notify = notify;
    this.clock = clock; this.intervalMs = Math.max(1000, intervalMs);
    this.repairAttempts = Math.max(1, Math.min(5, repairAttempts));
    this.repairDelayMs = Math.max(0, Math.min(30000, repairDelayMs));
    this.roleSource=typeof roleProviders==='function'?roleProviders:null;
    this.roleProviders = Object.fromEntries(Object.keys(DEFAULT_ROLES).map(role =>
      [role, roleOrder(role, this.roleSource?this.roleSource():roleProviders)]));
    this.state = read(file) ?? { schema: 1, startedAt: null, lastRun: null, lastFailure: null,
      providers: {}, roles: {}, repairs: [], escalation: null };
    this.timer = null; this.inFlight = null; this.stopped = false;
  }

  start() {
    if (this.timer) return () => this.stop();
    this.stopped = false;
    void this.run('startup');
    this.timer = setInterval(() => void this.run('daily'), this.intervalMs);
    this.timer.unref?.();
    return () => this.stop();
  }
  async stop() {
    this.stopped = true;
    clearInterval(this.timer); this.timer = null;
    await this.inFlight?.catch(() => {});
  }
  roleCandidates(role) { return [...(this.roleSource?.()?.[role]??this.roleProviders[role] ?? DEFAULT_ROLES[role] ?? [])]; }
  choose(role, snapshot) {
    const providers = normalizeStatus(snapshot);
    const order = this.roleCandidates(role);
    const provider = order.find(name => providers[name]?.ready) ?? null;
    return { role, provider, candidates: order, providers };
  }
  status() {
    return { schema: 1, running: Boolean(this.inFlight), lastRun: this.state.lastRun,
      lastFailure: this.state.lastFailure, providers: this.state.providers,
      roles: this.state.roles, repairs: this.state.repairs.slice(-10), escalation: this.state.escalation };
  }
  async observeFailure({ provider, signalCode, message } = {}) {
    if (typeof provider!=='string' || (!FAILURE_CODES.has(signalCode) && !message)) return this.status();
    this.state.lastFailure = { at: iso(this.clock), provider, signalCode: safe(signalCode, 'provider-failure'),
      message: safe(message, '') };
    this.persist();
    return this.run('failure');
  }
  async run(trigger = 'manual') {
    if (this.stopped) return this.status();
    if (this.inFlight) return this.inFlight;
    this.inFlight = this._run(trigger).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }
  async _run(trigger) {
    const startedAt = this.clock();
    let snapshot;
    try { snapshot = this.statusProbe(true); }
    catch (error) {
      this.state.escalation = { at: iso(this.clock), trigger, reason: 'status-probe-failed', detail: safe(error?.message, String(error)) };
      this.persist();
      return this.status();
    }
    let providers = normalizeStatus(snapshot);
    this.state.startedAt ??= iso(this.clock);
    const repairs = [];
    for (const provider of new Set(Object.keys(DEFAULT_ROLES).flatMap(role=>this.roleCandidates(role)))) {
      if (providers[provider]?.ready) continue;
      for (let attempt = 1; attempt <= this.repairAttempts; attempt++) {
        if (this.stopped) break;
        let result;
        try { result = await this.repair({ provider, attempt, trigger, status: providers[provider] }); }
        catch (error) { result = { repaired: false, reason: safe(error?.message, 'repair-failed') }; }
        repairs.push({ provider, attempt, ...(result && typeof result === 'object' ? result : { repaired: Boolean(result) }) });
        if (result?.repaired === true) {
          try { snapshot = this.statusProbe(true); providers = normalizeStatus(snapshot); } catch { /* next attempt */ }
          if (providers[provider]?.ready) break;
        }
        if (attempt < this.repairAttempts && this.repairDelayMs)
          await new Promise(resolve => setTimeout(resolve, this.repairDelayMs));
      }
    }
    this.state.providers = providers;
    this.state.roles = Object.fromEntries(Object.keys(this.roleProviders).map(role => [role, this.choose(role, { providers })]));
    this.state.repairs = [...this.state.repairs, ...repairs].slice(-100);
    const unavailableRoles = Object.values(this.state.roles).filter(row => !row.provider).map(row => row.role);
    if (unavailableRoles.length===Object.keys(DEFAULT_ROLES).length) {
      const escalation = { at: iso(this.clock), trigger, reason: 'all-provider-candidates-unavailable',
        roles: unavailableRoles, providers };
      const stable = value => value && JSON.stringify({reason:value.reason,roles:value.roles,providers:value.providers});
      const changed = stable(this.state.escalation) !== stable(escalation);
      this.state.escalation = escalation;
      if (changed) await Promise.resolve(this.notify(escalation)).catch(() => {});
    } else this.state.escalation = null;
    this.state.lastRun = { at: iso(this.clock), trigger, durationMs: this.clock() - startedAt,
      repaired: repairs.filter(row => row.repaired === true).length, unavailableRoles };
    this.persist();
    return this.status();
  }
  persist() { atomic(this.file, this.state); }
}

export { DEFAULT_ROLES };
