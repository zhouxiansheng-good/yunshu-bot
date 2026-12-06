// Durable supervisor projection for long-lived goals.
// The authoritative goal state remains goal-ledger.mjs; this file stores only
// resumable worker metadata, like a checkpoint/lease table in durable agent runtimes.
import { existsSync, mkdirSync, openSync, closeSync, unlinkSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const schema = 1;
const copy = value => structuredClone(value);
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const safeId = value => text(value, 200) && /^[a-zA-Z0-9._:-]+$/u.test(value);

function empty() {
  return {schema, revision: 0, supervisorEpoch: randomUUID(), updatedAt: 0, goals: {}};
}

function validate(state) {
  if (!object(state) || state.schema !== schema || !integer(state.revision) ||
      !text(state.supervisorEpoch, 80) || !integer(state.updatedAt) || !object(state.goals)) {
    throw Object.assign(new Error('目标监督快照损坏。'), {code: 'SUPERVISOR_CORRUPT'});
  }
  for (const [id, row] of Object.entries(state.goals)) {
    if (!safeId(id) || !object(row) || row.objectiveId !== id ||
        !text(row.sessionId, 240) || !text(row.workspace, 4096) ||
        !text(row.runId, 200) || !text(row.status, 80) ||
        !integer(row.ownerEpoch) || !integer(row.updatedAt) ||
        (row.nextWakeAt !== null && !integer(row.nextWakeAt)) ||
        (row.nextProbeAt !== undefined && row.nextProbeAt !== null && !integer(row.nextProbeAt)) ||
        (row.lastError !== null && !text(row.lastError, 160)) ||
        (row.inFlight !== null && !text(row.inFlight, 240))) {
      throw Object.assign(new Error('目标监督条目损坏。'), {code: 'SUPERVISOR_CORRUPT'});
    }
  }
  return state;
}

function lockFile(file) {
  const lock = file + '.lock';
  try { return {fd: openSync(lock, 'wx'), lock}; }
  catch (error) {
    if (error.code === 'EEXIST') throw Object.assign(new Error('目标监督器正在提交，请稍后重试。'), {code: 'SUPERVISOR_BUSY'});
    throw error;
  }
}

function atomic(file, value) {
  mkdirSync(dirname(file), {recursive: true});
  const temporary = file + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', {flag: 'wx'});
  renameSync(temporary, file);
}

export function createGoalSupervisor({clock = Date.now} = {}) {
  const cache = new Map();
  const pathFor = root => join(root, '_report', 'goal-supervisor.json');
  function load(root) {
    const file = pathFor(root);
    if (!existsSync(file)) return empty();
    const source = readFileSync(file, 'utf8');
    let state;
    try { state = JSON.parse(source); }
    catch (error) { throw Object.assign(new Error('目标监督快照不可解析。'), {code: 'SUPERVISOR_CORRUPT', cause: error}); }
    return validate(state);
  }
  function save(root, state) {
    validate(state);
    state.revision++;
    state.updatedAt = clock();
    atomic(pathFor(root), state);
    cache.set(root, copy(state));
    return copy(state);
  }
  function edit(root, fn) {
    const file = pathFor(root);
    mkdirSync(dirname(file), {recursive: true});
    const holder = lockFile(file);
    try {
      const state = load(root);
      const result = fn(state) ?? {};
      if (result.changed !== false) save(root, state);
      return result.value === undefined ? copy(state) : copy(result.value);
    } finally {
      closeSync(holder.fd);
      try { unlinkSync(holder.lock); } catch {}
    }
  }
  function register(root, input) {
    if (!object(input) || !safeId(input.objectiveId) || !text(input.sessionId, 240) ||
        !text(input.workspace, 4096) || !text(input.runId, 200) || !text(input.status, 80) ||
        !integer(input.ownerEpoch)) throw Error('目标监督登记参数无效。');
    return edit(root, state => {
      const prior = state.goals[input.objectiveId];
      state.goals[input.objectiveId] = {
        ...(prior ?? {}), objectiveId: input.objectiveId, sessionId: input.sessionId,
        workspace: input.workspace, runId: input.runId, status: input.status,
        ownerEpoch: input.ownerEpoch, nextWakeAt: input.nextWakeAt ?? null,
        nextProbeAt: input.nextProbeAt ?? prior?.nextProbeAt ?? null,
        inFlight: input.inFlight ?? null, lastError: input.lastError ?? null,
        recovery: input.recovery ?? prior?.recovery ?? 'attached', updatedAt: clock(),
      };
      return {value: copy(state.goals[input.objectiveId])};
    });
  }
  function update(root, objectiveId, patch) {
    if (!safeId(objectiveId) || !object(patch)) throw Error('目标监督更新参数无效。');
    return edit(root, state => {
      const row = state.goals[objectiveId];
      if (!row) return {changed: false, value: null};
      state.goals[objectiveId] = {...row, ...patch, objectiveId, updatedAt: clock()};
      return {value: copy(state.goals[objectiveId])};
    });
  }
  function remove(root, objectiveId) {
    return edit(root, state => {
      if (!Object.hasOwn(state.goals, objectiveId)) return {changed: false, value: false};
      delete state.goals[objectiveId];
      return {value: true};
    });
  }
  function list(root) { return Object.values(load(root).goals).map(copy); }
  function snapshot(root) { return copy(load(root)); }
  function markPending(root, objectiveId, status = 'awaiting_session') {
    return update(root, objectiveId, {status, recovery: 'pending'});
  }
  return {pathFor, register, update, remove, list, snapshot, markPending};
}
