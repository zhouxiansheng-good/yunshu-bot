import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';

// The chat workspace is only a conversation/ledger location. A task may bind a
// different explicit project root; every writer and verifier must use this value.
export function taskWorkspace(projectRoot, sessionCwd) {
  const requested = projectRoot ?? sessionCwd;
  if (typeof requested !== 'string' || !isAbsolute(requested))
    throw Error('项目根目录必须是绝对路径。');
  const root = realpathSync(requested);
  if (!lstatSync(root).isDirectory()) throw Object.assign(Error('项目根目录不是目录。'),{code:'ENOTDIR'});
  return root;
}
