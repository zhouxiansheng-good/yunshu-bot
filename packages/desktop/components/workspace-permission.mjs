import { realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';

// Use the same per-session policy resolver as the Harness bash and file tools.
export function requireWorkspaceWrite(ctx, exec, requestedCwd) {
  const session = exec.agent?.session;
  const policy = session && ctx.get('sandboxPolicy')?.resolve({ session });
  if (!policy || !['workspace-write', 'danger-full-access'].includes(policy.mode)) {
    throw Error(policy?.mode === 'read-only'
      ? '当前 Harness 会话为只读。请在主输入框选择工作区可修改，再接续工单。'
      : '无法读取 Harness 会话的写入权限。请检查宿主的沙箱策略后接续工单。');
  }
  const cwd = requestedCwd ?? session.header.cwd;
  if (!isAbsolute(cwd ?? '')) throw Error('请先为工单选择一个工作区。');
  if (policy.mode === 'workspace-write') {
    const workspace = realpathSync(cwd);
    const within = [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])].some(root => {
      if (!root || !isAbsolute(root)) return false;
      const path = relative(realpathSync(root), workspace);
      return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
    });
    if (!within) throw Error('工单目录位于当前会话允许写入的工作区之外。');
  }
}
