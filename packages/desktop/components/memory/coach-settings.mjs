import {mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {dirname} from 'node:path';

const modes = new Set(['off', 'local', 'model']);
const revisionOK = r => Number.isSafeInteger(r) && r >= 0 && r < Number.MAX_SAFE_INTEGER;

// Shared by the panel and the background worker. No initial write and no model
// endpoint lookup: installing the component is not consent to a billable call.
export class CoachModeSettings {
  constructor({file}) { this.file = file; }

  status() {
    try {
      const s = JSON.parse(readFileSync(this.file, 'utf8'));
      if (s?.schema !== 1 || !modes.has(s.mode) || !revisionOK(s.revision) ||
          (s.mode === 'model' && s.allowModelCost !== true)) throw Error('invalid');
      return {mode:s.mode, revision:s.revision};
    } catch (err) {
      if (err.code === 'ENOENT') return {mode:'local', revision:0};
      return {mode:'off', revision:0, unavailable:true};
    }
  }

  set(payload) {
    if (!payload || !modes.has(payload.mode) || !revisionOK(payload.revision) ||
        (payload.mode === 'model' && payload.allowModelCost !== true))
      throw Error('教练模式无效；启用当前模型需要明确同意可能产生的费用。');
    mkdirSync(dirname(this.file), {recursive:true});
    const tmp = this.file + '.' + randomUUID() + '.tmp';
    const db = new DatabaseSync(this.file + '.lock.sqlite');
    let written = false;
    try {
      // Same crash-released OS lock as the idle coach. The sidecar may remain
      // on disk after a crash; mere file existence never prevents revocation.
      db.exec('PRAGMA busy_timeout=80; BEGIN IMMEDIATE');
      const old = this.status();
      if (old.unavailable) throw Error('教练设置无法读取，已停用；请先修复设置文件。');
      if (old.revision !== payload.revision) throw Error('教练设置已更新，请按面板中的最新状态重试。');
      if (old.mode === payload.mode) { db.exec('COMMIT'); return old; }
      const next = {mode:payload.mode, revision:old.revision + 1};
      if (!revisionOK(next.revision)) throw Error('教练设置版本超出范围。');
      writeFileSync(tmp, JSON.stringify({schema:1, ...next, allowModelCost:next.mode === 'model'})+'\n', {flag:'wx',mode:0o600});
      written = true;
      renameSync(tmp, this.file); written = false;
      db.exec('COMMIT');
      return next;
    } catch (err) {
      if (err.errcode === 5 || err.errcode === 6) throw Error('教练设置正在写入，请稍后重试。');
      throw err;
    } finally {
      try {if (written) unlinkSync(tmp);} finally {db.close();}
    }
  }
}
