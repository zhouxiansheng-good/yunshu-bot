import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = 1;
const sha = value => createHash('sha256').update(value, 'utf8').digest('hex');
const canonical = value => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(item => canonical(item === undefined ? null : item)).join(',') + ']';
  return '{' + Object.keys(value).filter(key => value[key] !== undefined).sort()
    .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
};
const clone = value => JSON.parse(JSON.stringify(value));
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

function payload(state) {
  return { formatVersion: state.formatVersion, ledger: state.ledger, outbox: state.outbox, userData: state.userData ?? {} };
}

export function makeRecoverySnapshot(state, capturedAt = new Date().toISOString()) {
  if (!state || !Number.isSafeInteger(state.formatVersion) || state.formatVersion < 1) fail('SNAPSHOT_INVALID', '恢复快照缺少格式版本。');
  if (!Array.isArray(state.ledger) || !Array.isArray(state.outbox)) fail('SNAPSHOT_INVALID', '恢复快照缺少账本或发件箱。');
  // A captured snapshot must not retain aliases to the still-running caller.
  const body = clone(payload(state));
  return Object.freeze({ schema: SCHEMA, capturedAt, body, bodySha256: sha(canonical(body)) });
}

export function verifyRecoverySnapshot(snapshot) {
  if (!snapshot || snapshot.schema !== SCHEMA || !snapshot.body || snapshot.bodySha256 !== sha(canonical(snapshot.body)))
    fail('SNAPSHOT_CORRUPT', '恢复快照摘要不匹配。');
  if (!Number.isSafeInteger(snapshot.body.formatVersion) || snapshot.body.formatVersion < 1 ||
      !Array.isArray(snapshot.body.ledger) || !Array.isArray(snapshot.body.outbox)) fail('SNAPSHOT_INVALID', '恢复快照结构无效。');
  return true;
}

export function settleInFlightForRestart(snapshot) {
  verifyRecoverySnapshot(snapshot);
  const body = clone(snapshot.body), now = new Date().toISOString();
  body.outbox = body.outbox.map(row => row.state === 'sending'
    ? { ...row, state: 'unknown', updatedAt: now, failure: { code: 'RESTART_RECONCILIATION_REQUIRED', message: '重启后先按原标识对账。' } }
    : row);
  return makeRecoverySnapshot(body, now);
}

export function restoreRecoverySnapshot(snapshot, { supportedFormatVersion = 1 } = {}) {
  verifyRecoverySnapshot(snapshot);
  if (!Number.isSafeInteger(supportedFormatVersion) || supportedFormatVersion < 1)
    fail('SUPPORTED_FORMAT_INVALID', '恢复程序必须声明有效的账本格式版本。');
  if (snapshot.body.formatVersion > supportedFormatVersion) fail('INCOMPATIBLE_SNAPSHOT', '新账本版本不能强行回退到旧程序。');
  return clone(snapshot.body);
}

export function writeRecoverySnapshot(file, snapshot) {
  verifyRecoverySnapshot(snapshot);
  mkdirSync(dirname(file), { recursive: true });
  const temp = file + '.tmp-' + process.pid + '-' + Date.now();
  writeFileSync(temp, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
  renameSync(temp, file);
  return file;
}

export function readRecoverySnapshot(file) {
  const snapshot = JSON.parse(readFileSync(file, 'utf8'));
  verifyRecoverySnapshot(snapshot);
  return snapshot;
}
