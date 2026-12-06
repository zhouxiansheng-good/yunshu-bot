// Outbox events share the original authority file. Their run IDs are separate
// from legacy task events, so old task reducers never misinterpret send events.
import { closeSync, existsSync, openSync, realpathSync, unlinkSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { LedgerV2 } from './task-engine/bin/ledger-v2.mjs';
import { MemoryOutboxStore } from './external-outbox.mjs';

const need = (ok, code, message) => { if (!ok) throw Object.assign(Error(message), {code}); };
const op = 'external_outbox_state';
export function createExternalOutboxLedger(root) {
  need(typeof root === 'string' && isAbsolute(root) && realpathSync(root) === resolve(root), 'OUTBOX_SCOPE_INVALID', '发件箱必须使用已有原聊账本。');
  const file = join(root, 'ledger-v2.ndjson'), lock = join(root, '.united.lock');
  need(existsSync(file), 'OUTBOX_LEDGER_MISSING', '原聊尚无可核对的原单账本。');
  function projection(db) {
    const rows = new Map();
    for (const frame of db.frames) {
      if (frame.op !== op) continue;
      const {row,version} = frame.payload ?? {};
      need(row?.schema === 1 && /^out-[a-f0-9-]{36}$/u.test(row.id ?? '') &&
        frame.run_id === 'external-' + row.id && frame.op_id === 'external:' + row.id + ':' + version &&
        version === (rows.get(row.id)?.version ?? 0) + 1,
        'OUTBOX_CORRUPT', '发件箱事件版本不连续。');
      rows.set(row.id, {row,version});
    }
    const store = new MemoryOutboxStore([...rows.values()].map(value => value.row));
    return {rows,store};
  }
  function read(id) {
    return projection(new LedgerV2(file, {readOnly:true})).store.read(id);
  }
  function transact(work) {
    let fd;
    try { fd = openSync(lock, 'wx'); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      throw Object.assign(Error('原账本正在提交，先读回原操作。'), {code:'ENGINE_BUSY'});
    }
    try {
      const db = new LedgerV2(file), {rows,store} = projection(db);
      const memoryWrite = store.write.bind(store);
      store.write = row => {
        const version = (rows.get(row.id)?.version ?? 0) + 1;
        db.commit({runId:'external-' + row.id, opId:'external:' + row.id + ':' + version,
          op, payload:{ticketId:row.intent.ticketId,version,row},at:row.updatedAt});
        rows.set(row.id,{row,version});
        return memoryWrite(row);
      };
      const result = work(store,db);
      need(!result || typeof result.then !== 'function', 'ASYNC_TRANSACTION', '原账本锁内不得等待网络。');
      return result;
    } finally { closeSync(fd); unlinkSync(lock); }
  }
  return {read,transact};
}
