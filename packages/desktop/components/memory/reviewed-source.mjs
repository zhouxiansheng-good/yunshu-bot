import { createHash } from 'node:crypto';

export const reviewNoteStamp = note => createHash('sha256')
  .update(JSON.stringify([note.scope, note.id, note.version, note.kind, note.content, note.source])).digest('hex');

// Only a local reviewed receipt can supply this binding. Manual or imported
// provenance has no row here; changing or withdrawing a note invalidates it.
export function verifiedTaskExperience(store, scope, id) {
  const note = store.get(scope, id);
  if (note?.source?.type !== 'reviewed-task' || note.source.closeout!==1 || note.kind !== 'long_term') return null;
  if (!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='yunshu_reviewed_experience'").get()) return null;
  const receipt = store.db.prepare('SELECT stamp FROM yunshu_reviewed_experience WHERE id=? AND scope=?').get(id, scope);
  return receipt?.stamp === reviewNoteStamp(note) ? note : null;
}
