import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function targetPath(root, name) {
  if (typeof name !== 'string' || name.length > 240 || name.split('/').some(part =>
    !part || part.startsWith('.') || /[ .]$/u.test(part) || /[\\:*?"<>|\u0000-\u001f~]/u.test(part) ||
    /^(?:node_modules|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) throw Error('无效的删除路径：'+name);
  const path = resolve(root,name), rel = relative(root,path);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..'+sep)) throw Error('删除路径超出工作区。');
  let cursor = root;
  for (const part of name.split('/')) {
    cursor = join(cursor,part);
    const stat = lstatSync(cursor,{throwIfNoEntry:false});
    if (!stat) break;
    if (stat.isSymbolicLink() || (cursor !== path && !stat.isDirectory())) throw Error('删除路径已变为链接或非目录：'+name);
  }
  return path;
}

// The sandbox starts in the authorised workspace. No model-supplied paths or
// recursive removal; an unplanned child leaves its directory intact.
export function removePlannedEntries(manifest, cwd) {
  const root = realpathSync.native(cwd);
  if (root !== manifest.cwd || manifest.schema !== 1) throw Error('工作区与删除清单不匹配。');
  const {files,dirs} = manifest, names = [...files.map(file=>file.path),...dirs.map(dir=>dir.path)];
  if (!names.length || names.length>64 || new Set(names.map(v=>v.toLowerCase())).size !== names.length) throw Error('删除清单为空、重复或超限。');
  const children = new Set(names);
  const inspectFile = ({path,before}) => {
    const full=targetPath(root,path), stat=lstatSync(full,{throwIfNoEntry:false});
    if (!stat) return false;
    if (!stat.isFile() || !/^[a-f0-9]{64}$/u.test(before??'') || digest(readFileSync(full)) !== before)
      throw Error('文件相对派单基线已变化：'+path);
    return true;
  };
  const inspectDir = ({path,present}) => {
    const full=targetPath(root,path), stat=lstatSync(full,{throwIfNoEntry:false});
    if (!stat) return false;
    if (!present || !stat.isDirectory() || readdirSync(full).some(name=>!children.has(path+'/'+name)))
      throw Error('目录已变化或含计划外的条目：'+path);
    return true;
  };
  files.forEach(inspectFile);
  dirs.forEach(inspectDir);
  const removed=[], alreadyAbsent=[];
  for (const file of files) {
    if (inspectFile(file)) { unlinkSync(targetPath(root,file.path)); removed.push(file.path); }
    else alreadyAbsent.push(file.path);
  }
  for (const dir of [...dirs].sort((a,b)=>b.path.length-a.path.length)) {
    if (inspectDir(dir)) { rmdirSync(targetPath(root,dir.path)); removed.push(dir.path); }
    else alreadyAbsent.push(dir.path);
  }
  if (names.some(name=>existsSync(targetPath(root,name)))) throw Error('删除后回读出现残留。');
  return {removed,alreadyAbsent};
}

