// JSON.stringify escapes isolated UTF-16 surrogates. The Messages API rejects
// those escapes, including in replayed tool results and the session log.
const suspect = /\\u[dD][89a-fA-F][0-9a-fA-F]{2}/;
const jsonEscapes = /\\\\|\\u[dD][89abAB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}|\\u[dD][89a-fA-F][0-9a-fA-F]{2}/g;

export function repairJsonText(payload) {
  if (!suspect.test(payload)) return payload;
  // Consume literal backslashes and valid escaped pairs before matching a
  // single surrogate. Leave spelling, field order and all other bytes intact.
  return payload.replace(jsonEscapes, escape => escape.length === 6 ? '\\ufffd' : escape);
}

const fetchOwner = Symbol.for('@yunshu/dsh-desktop/deepseek-request-repair');

export function installDeepSeekRequestRepair(target = globalThis) {
  const original = target.fetch;
  if (typeof original !== 'function') return () => {};
  let owner = original[fetchOwner];
  if (!owner || owner.target !== target) {
    owner = { target, users: 0 };
    const wrapped = function (input, init) {
      // The official adapter adds these headers after merging its extensions.
      // This is the boundary shared by messages and dsh_session_log.
      if (owner.users > 0 && typeof input === 'string' && input.endsWith('/messages') &&
          init?.method === 'POST' && typeof init.body === 'string' &&
          init.headers?.['content-type'] === 'application/json' &&
          init.headers['accept'] === 'text/event-stream' &&
          init.headers['anthropic-version'] && Object.hasOwn(init.headers, 'x-deepseek-harness-user-id')) {
        const body = repairJsonText(init.body);
        if (body !== init.body) return original.call(this, input, { ...init, body });
      }
      return original.apply(this, arguments);
    };
    owner.restore = () => {
      if (target.fetch === wrapped) target.fetch = original;
    };
    Object.defineProperty(wrapped, fetchOwner, { value: owner });
    target.fetch = wrapped;
  }
  owner.users++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--owner.users === 0) owner.restore();
  };
}

function repairToolText(content) {
  if (!Array.isArray(content)) return content;
  let repaired = content;
  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    if (block?.type !== 'text' || typeof block.text !== 'string' || block.text.isWellFormed()) continue;
    if (repaired === content) repaired = content.slice();
    repaired[i] = { ...block, text: block.text.toWellFormed() };
  }
  return repaired;
}

export function registerDeepSeekRequestRepair(ctx) {
  ctx.effect(() => installDeepSeekRequestRepair());
  ctx.on('tools/post-execute', async (_exec, result, next) => {
    const decision = await next();
    if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision;
    const content = decision.content ?? result.content;
    const repaired = repairToolText(content);
    return repaired === content ? decision : { ...decision, content: repaired };
  }, { prepend: true });
  ctx.on('tools/ptc-dispatch-log', async (_dispatch, next) => repairToolText(await next()), { prepend: true });
}
