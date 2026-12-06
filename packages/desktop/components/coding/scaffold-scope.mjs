import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';

// Directory operations are part of the signed writer contract. They are kept
// separate from the file list because a directory rename moves an entire tree.
const safePart = part => part && !part.startsWith('.') && !/[ .]$/u.test(part) &&
  !/[<>:"|?*~\\\x00-\x1f]/u.test(part) &&
  !/^(?:node_modules|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part);
const key = path => process.platform === 'win32' ? path.toLowerCase() : path;
const prefix = (path, parent) => key(path) === key(parent) || key(path).startsWith(key(parent) + '/');

function normalizePath(value, label) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 240)
    throw new TypeError(label + ' must be a relative path');
  const normalized = value.replaceAll('\\', '/');
  if (!normalized || normalized.split('/').some(part => !safePart(part)))
    throw new TypeError(label + ' contains an invalid or escaping path');
  return normalized;
}

export function normalizeDirectoryRenames(value = []) {
  if (!Array.isArray(value) || value.length > 16) throw new TypeError('directoryRenames must contain at most 16 entries');
  const result = value.map((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row) ||
      Object.keys(row).some(key => !['from', 'to'].includes(key)) ||
      !Object.hasOwn(row, 'from') || !Object.hasOwn(row, 'to'))
      throw new TypeError('directoryRenames[' + index + '] must contain only from and to');
    const from = normalizePath(row.from, 'directoryRenames[' + index + '].from');
    const to = normalizePath(row.to, 'directoryRenames[' + index + '].to');
    if (key(from) === key(to) || prefix(from, to) || prefix(to, from))
      throw new TypeError('directoryRenames[' + index + '] has overlapping source and target');
    return { from, to };
  });
  const sources = new Set(result.map(row => key(row.from))), targets = new Set(result.map(row => key(row.to)));
  if (sources.size !== result.length || targets.size !== result.length ||
      result.some(row => result.some(other => row !== other &&
        (prefix(row.from, other.from) || prefix(row.to, other.to) ||
         prefix(row.from, other.to) || prefix(row.to, other.from)))))
    throw new TypeError('directoryRenames contains duplicate or overlapping operations');
  return result;
}

export function normalizeDirectoryCreates(value = []) {
  if (!Array.isArray(value) || value.length > 64) throw new TypeError('directoryCreates must contain at most 64 entries');
  const result = value.map((path, index) => normalizePath(path, 'directoryCreates[' + index + ']'));
  if (new Set(result.map(key)).size !== result.length) throw new TypeError('directoryCreates contains duplicates');
  return result;
}

export function directoryIdentity(cwd, name) {
  const stat = lstatSync(resolve(cwd, name), { throwIfNoEntry: false, bigint: true });
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return null;
  // Keep filesystem identity as text so large Windows inode values do not lose precision.
  const dev = stat.dev.toString(), ino = stat.ino.toString();
  return dev !== '0' || ino !== '0' ? dev + ':' + ino : null;
}

export function directoryOperationBaseline(cwd, before, directoryRenames, directoryCreates) {
  const errors = [], beforeIds = new Map();
  for (const { from, to } of directoryRenames) {
    if (before.get(from) !== 'dir') errors.push('directory-rename-source-missing:' + from);
    if (before.has(to)) errors.push('directory-rename-target-exists:' + to);
    const id = directoryIdentity(cwd, from);
    if (!id) errors.push('directory-rename-source-identity-unavailable:' + from);
    else beforeIds.set(from, id);
  }
  for (const path of directoryCreates) {
    if (before.has(path)) errors.push('directory-create-target-exists:' + path);
    if (directoryRenames.some(row => prefix(path, row.from) || prefix(path, row.to)))
      errors.push('directory-create-overlaps-rename:' + path);
  }
  return { errors, beforeIds };
}

function renameTreeEntries(before, after, from, to) {
  const errors = [], allowed = new Set();
  const oldEntries = [...before].filter(([name]) => prefix(name, from));
  const newEntries = [...after].filter(([name]) => prefix(name, to));
  for (const [name, type] of oldEntries) {
    const suffix = name.slice(from.length);
    const mapped = to + suffix;
    allowed.add(name); allowed.add(mapped);
    if (after.get(mapped) !== type) errors.push('directory-rename-tree-mismatch:' + from + '->' + to + ':' + suffix);
  }
  for (const [name, type] of newEntries) {
    const suffix = name.slice(to.length);
    const mapped = from + suffix;
    allowed.add(name); allowed.add(mapped);
    if (before.get(mapped) !== type) errors.push('directory-rename-extra-entry:' + from + '->' + to + ':' + suffix);
  }
  return { errors, allowed };
}

export function writerScopeChanges(changed, before, after, allowed, target, operations = {}) {
  const directoryRenames = normalizeDirectoryRenames(operations.directoryRenames ?? []);
  const directoryCreates = normalizeDirectoryCreates(operations.directoryCreates ?? []);
  const operationErrors = [], renamedDirs = [], createdDirs = [], operationAllowed = new Set();
  const beforeIds = operations.beforeDirectoryIds ?? new Map(), afterIds = operations.afterDirectoryIds ?? new Map();
  for (const { from, to } of directoryRenames) {
    if (before.get(from) !== 'dir') operationErrors.push('directory-rename-source-missing:' + from);
    if (before.has(to)) operationErrors.push('directory-rename-target-was-present:' + to);
    if (after.has(from)) operationErrors.push('directory-rename-source-remains:' + from);
    if (after.get(to) !== 'dir') operationErrors.push('directory-rename-target-missing:' + to);
    const tree = renameTreeEntries(before, after, from, to);
    operationErrors.push(...tree.errors); for (const name of tree.allowed) operationAllowed.add(name);
    const sourceId = beforeIds.get(from), targetId = afterIds.get(to);
    if (!sourceId || !targetId || sourceId !== targetId)
      operationErrors.push('directory-rename-not-single-operation:' + from + '->' + to);
    renamedDirs.push({from, to, sourceAbsentAfter: !after.has(from), targetPresentAfter: after.get(to) === 'dir',
      sourceIdentity: sourceId ?? null, targetIdentity: targetId ?? null, treePreserved: tree.errors.length === 0});
  }
  for (const path of directoryCreates) {
    if (before.has(path)) operationErrors.push('directory-create-was-present:' + path);
    if (after.get(path) !== 'dir') operationErrors.push('directory-create-missing:' + path);
    else createdDirs.push(path);
    operationAllowed.add(path);
  }
  const created = [], outOfScope = [], base = target && key(target);
  for (const name of changed) {
    if (operationAllowed.has(name)) continue;
    const inProject = base && (key(name) === base || key(name).startsWith(base + '/'));
    if (inProject && !before.has(name) && after.get(name) === 'dir' && name.split('/').every(safePart)) {
      created.push(name);
      if (target) createdDirs.push(name);
    } else if (allowed.has(name)) {
      // File targets and their parent directories are already in the contract.
    } else {
      outOfScope.push(name);
    }
  }
  return {createdDirs:[...new Set([...createdDirs,...created])].sort(), renamedDirs, outOfScope:[...new Set(outOfScope)].sort(),
    operationErrors:[...new Set(operationErrors)].sort()};
}

export function projectTarget(target, files) {
  if (typeof target !== 'string' || !target.split('/').every(safePart)) return null;
  const base = key(target) + '/';
  return files.some(file => key(file).startsWith(base)) ? target : null;
}

export function absentAtDispatch(before, target) {
  if (!target) return false;
  const targetKey = key(target);
  const parts = targetKey.split('/');
  const ancestors = new Set(parts.slice(0,-1).map((_,i) => parts.slice(0,i+1).join('/')));
  for (const [name,type] of before) {
    if (key(name) === targetKey || (ancestors.has(key(name)) && type !== 'dir')) return false;
  }
  return true;
}

