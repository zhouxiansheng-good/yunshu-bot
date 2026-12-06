import { createHash } from 'node:crypto';

export const SHARED_RULES_SCHEMA = 1;
export const SHARED_RULES_SOURCE = 'yunshu-persona';
export const SHARED_RULES_SECTION = 'yunshu-personal-rules';
const digestPattern = /^[a-f0-9]{64}$/u;
const check = (ok, message) => { if (!ok) throw new Error(message); };

export function rulesDigest(text) {
  check(typeof text === 'string' && text.length > 0, '共享个人规则正文不能为空');
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function createSharedRulesSnapshot({ identity, text }) {
  check(identity && typeof identity === 'object', '共享个人规则身份快照无效');
  check(typeof identity.instanceId === 'string' && identity.instanceId.length > 0, '共享个人规则缺少身份实例');
  check(typeof identity.version === 'string' && identity.version.length > 0, '共享个人规则缺少版本');
  check(typeof text === 'string' && text.length > 0, '共享个人规则正文不能为空');
  const digest = rulesDigest(text);
  return Object.freeze({
    schema: SHARED_RULES_SCHEMA,
    source: SHARED_RULES_SOURCE,
    section: SHARED_RULES_SECTION,
    instanceId: identity.instanceId,
    version: identity.version,
    digest,
    text,
  });
}

export function assertSharedRulesSnapshot(snapshot) {
  check(snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot), '共享个人规则快照无效');
  check(snapshot.schema === SHARED_RULES_SCHEMA, '共享个人规则版本不受支持');
  check(snapshot.source === SHARED_RULES_SOURCE, '共享个人规则来源不受支持');
  check(snapshot.section === SHARED_RULES_SECTION, '共享个人规则 section 不匹配');
  check(typeof snapshot.instanceId === 'string' && snapshot.instanceId.length > 0, '共享个人规则缺少身份实例');
  check(typeof snapshot.version === 'string' && snapshot.version.length > 0, '共享个人规则缺少版本');
  check(typeof snapshot.text === 'string' && snapshot.text.length > 0, '共享个人规则正文不能为空');
  check(typeof snapshot.digest === 'string' && digestPattern.test(snapshot.digest), '共享个人规则摘要无效');
  check(rulesDigest(snapshot.text) === snapshot.digest, '共享个人规则正文与摘要不一致');
  return snapshot;
}

export function rulesBinding(snapshot) {
  const valid = assertSharedRulesSnapshot(snapshot);
  return Object.freeze({
    schema: valid.schema,
    source: valid.source,
    section: valid.section,
    instanceId: valid.instanceId,
    version: valid.version,
    digest: valid.digest,
  });
}

export function sameRulesBinding(left, right) {
  if (!left || !right) return false;
  return left.schema === right.schema && left.source === right.source && left.section === right.section &&
    left.instanceId === right.instanceId && left.version === right.version && left.digest === right.digest;
}

export function composeAgentSystemPrompt(snapshot, { role, roleRules }) {
  const valid = assertSharedRulesSnapshot(snapshot);
  check(typeof role === 'string' && role.trim(), '协作者角色不能为空');
  check(typeof roleRules === 'string' && roleRules.trim(), '协作者专属规则不能为空');
  return [
    '# 云舒共同体共享个人规则',
    `规则来源：${valid.source}`,
    `规则 section：${valid.section}`,
    `规则版本：${valid.version}`,
    `规则摘要：sha256:${valid.digest}`,
    '以下正文是用户维护的共同体级个人规则。它必须与 DeepSeek 主会话及其他协作者使用同一版本；它不替换宿主、模型或渠道本身的更高优先级规则。',
    '## 共同体规则正文',
    valid.text,
    '## 当前 Agent 角色叠加规则',
    `角色：${role.trim()}`,
    roleRules.trim(),
    '## 合并顺序',
    '云舒共同体个人规则 → 当前 Agent 角色专属规则 → 当前工单、文件范围与验收合同。',
  ].join('\n');
}

export function renderSharedRulesSection(snapshot) {
  const valid = assertSharedRulesSnapshot(snapshot);
  return [
    `# 云舒共同体个人规则 · ${valid.section}`,
    `规则版本：${valid.version}`,
    `规则摘要：sha256:${valid.digest}`,
    valid.text,
  ].join('\n');
}
