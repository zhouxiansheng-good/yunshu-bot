/** A disposable Git worktree for coding; the source checkout stays the promotion target. */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

function git(cwd, args, raw = false) {
  try {
    const output = execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024,
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return raw ? output : output.trim();
  } catch (error) {
    const detail = String(error.stderr ?? error.message).trim().slice(-500);
    throw new Error('git-command-failed: ' + detail);
  }
}

export function requireGitHead(cwd, expectedHead) {
  const actual = git(cwd, ['rev-parse', 'HEAD']);
  if (actual !== expectedHead) throw new Error('git-head-changed');
}

function listedWorktrees(cwd) {
  const output = git(cwd, ['worktree', 'list', '--porcelain', '-z'], true);
  if (!output.endsWith('\0\0')) throw Error('git-stage-catalog-unavailable');
  return output.split('\0\0').filter(Boolean).map(row => row.split('\0'));
}

/** A matching commit is not evidence that this is the source repo's linked checkout. */
export function requireStageWorktree(cwd, stage, expectedHead) {
  if (lstatSync(stage).isSymbolicLink()) throw Error('stage-worktree-path-is-link');
  const physical = realpathSync.native(stage);
  const gitPath = (dir, what) => {
    const location = git(dir, ['rev-parse', what], true).replace(/\r?\n$/, '');
    if (!location || (what === '--show-toplevel' && !isAbsolute(location)))
      throw Error('git-stage-metadata-unavailable');
    return realpathSync.native(resolve(dir, location));
  };
  const common = gitPath(cwd, '--git-common-dir');
  const stageAdmin = gitPath(physical, '--git-dir');
  if (physical !== gitPath(physical, '--show-toplevel') ||
      gitPath(physical, '--git-common-dir') !== common || stageAdmin === common ||
      stageAdmin === gitPath(cwd, '--git-dir'))
    throw Error('stage-worktree-not-linked-to-source');
  // NUL records preserve Windows paths with spaces/Unicode; a stale/prunable
  // registration and a branch checkout are not the detached stage we issued.
  const matches = listedWorktrees(cwd).filter(fields => {
    if (!fields[0]?.startsWith('worktree ') || fields.some(f => /^prunable(?: |$)/u.test(f))) return false;
    try { return realpathSync.native(fields[0].slice('worktree '.length)) === physical; }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false; throw error; }
  });
  if (matches.length !== 1 || !matches[0].includes('detached') || matches[0].some(f => /^branch |^bare$/u.test(f)))
    throw Error('stage-worktree-not-registered-detached');
  requireGitHead(physical, expectedHead);
  if (!matches[0].includes('HEAD ' + expectedHead)) throw Error('git-stage-catalog-head-changed');
}

export function requireCleanGitRoot(cwd, expectedHead = null) {
  const root = git(cwd, ['rev-parse', '--show-toplevel']);
  if (realpathSync.native(root) !== realpathSync.native(cwd))
    throw new Error('git-worktree-mode-requires-repository-root');
  if (git(cwd, ['rev-parse', '--is-bare-repository']) !== 'false')
    throw new Error('git-worktree-mode-requires-nonbare-repository');
  const head = git(cwd, ['rev-parse', 'HEAD']);
  if (expectedHead !== null && head !== expectedHead) throw new Error('source-head-changed');
  if (git(cwd, ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none']))
    throw new Error('source-worktree-not-clean');
  if (git(cwd, ['ls-files', '--stage']).split('\n').some(line => line.startsWith('160000 ')))
    throw new Error('git-submodules-not-supported');
  return head;
}

export function createStageWorktree(cwd, stateDir, ticketId, head) {
  const parent = join(stateDir, 'stages');
  const path = join(parent, ticketId);
  if (existsSync(path)) throw new Error('ticket-stage-already-exists');
  listedWorktrees(cwd); // Reject an unsupported Git before adding a registry entry.
  mkdirSync(parent, { recursive: true });
  // Override hooks for this one Git command; repository hooks must not run at checkout.
  git(cwd, ['-c', 'core.hooksPath=' + join(parent, 'no-hooks'),
    'worktree', 'add', '--detach', path, head]);
  requireStageWorktree(cwd, path, head);
  return path;
}

/** Release only the unmodified detached worktree created for this admission attempt. */
export function removeUnusedStage(cwd, stateDir, ticketId, stage) {
  const expected = join(stateDir, 'stages', ticketId);
  if (realpathSync.native(stage.path) !== realpathSync.native(expected)) throw Error('invalid-new-stage');
  requireStageWorktree(cwd, expected, stage.head);
  requireCleanGitRoot(expected, stage.head);
  git(cwd, ['-c', 'core.hooksPath=' + join(stateDir,'stages','no-hooks'), 'worktree', 'remove', expected]);
}
