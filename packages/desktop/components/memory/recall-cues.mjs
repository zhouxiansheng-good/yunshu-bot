// Automatic context should ignore conversational scaffolding. Explicit archive
// searches still use the original tokenizer and can retrieve weak matches.
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const filler = new Set(`
  你好 您好 好啊 大家 今天 现在 这次 这轮 这个 那个 这些 那些 我们 你们 他们 我的 你的
  可以 需要 能否 能不能 帮忙 帮我 麻烦 请问 请帮 帮助 怎么 怎样 如何 什么 哪里 哪些 是否 为什么
  还有 有没有 已经 一下 一些 事情 东西 继续 上次 最近 刚才 之前 以前 接着 然后 先前 记得 记住
  查查 想起 记忆 处理 讨论 聊聊 说说 刚刚 知道 项目 相关 问题 关于 进行 好的 谢谢 完成 这里
  应该 一张 出去 开始 换个 话题 喜欢 做完 改为 改成 修改 调整 设为 改用 改动 设置 变成 改过
  there how what with when have about please can could would should help some that the this my your our
  you we for and are is me to a an from was were of it do did last time continue previous again
`.trim().split(/\s+/));
const bareContinuation = /^(?:(?:好[的啊]?|嗯|请|麻烦|我们|你|帮我|那就|那|就|再|吧|一下|聊|说|做|刚才|刚刚|上次|之前|前面|的|内容|工作|任务|话题|进度|没说完|没做完|到哪[里了]?|说到哪[里了]?|继续|接着|往下|[\s\p{P}]))+$/u;

export const projectDecisionPredicate = '项目决定';

export function recallCues(query) {
  const normalized = query.normalize('NFKC').toLowerCase().trim();
  const directAssistant = /^(?:(?:请问|你好|您好|你好呀|能告诉我|请介绍一下)[，, ]*)*(?:你(?:是(?:谁|什么(?:人|助手|模型|身份))|叫(?:什么(?:名字)?|啥(?:名字)?)|的(?:名字|身份|称呼)(?:是(?:谁|什么))?)|你能做什么|介绍(?:一下)?你自己|怎么称呼你)[呢吗呀啊？?。！!\s]*$/u;
  const greeting = /^(?:你好|您好|早上好|晚上好|下午好|早安|晚安|哈[喽啰]|您好呀|在吗|谢谢|hi|hey|hello|thanks)[呀啊哇哦！!？?。~\s]*$/iu;
  if (directAssistant.test(normalized) || greeting.test(normalized)) return { terms: [], personal: false, continuity: false };
  const continuity = /继续|接着|上次|刚才|往下/.test(normalized) && bareContinuation.test(normalized)
    || /^(?:please )?(?:continue|pick up where we left off|carry on)[.!? ]*$/.test(normalized);
  const words = [];
  let previous = '';
  for (const { segment, isWordLike } of segmenter.segment(normalized)) {
    // ICU can split compounds such as 工单、配乐 into two single characters.
    const single = isWordLike && /^\p{Script=Han}$/u.test(segment)
      && !'的了吧吗啊呢呀是和与把将请我你他她它们在让从到对按向么谁哪这那就再先又一有也会能可该还要为用更'.includes(segment);
    if (single && previous && !filler.has(previous + segment)) words.push(previous + segment);
    if (isWordLike && !filler.has(segment) && (segment.length > 1 || single && normalized === segment)) words.push(segment);
    previous = single ? segment : '';
  }
  const terms = [...new Set(words)];
  const personal = /^(?:请问|告诉我|你知道|你记得|说说|看看|查看|总结|列出|请)*\s*(?:我是谁|关于我|我的(?:个人)?(?:档案|偏好|习惯|要求|名字|称呼)|个人档案)(?:是什么|有哪些|是什么样的|叫?什么|吗)?[？?。！!\s]*$/u.test(normalized);
  return { terms, personal, continuity };
}

// Terms come from language-aware word boundaries; an overlap on "怎么" or
// the final character of two unrelated words is not a topical match.
export function cueScore(value, cue) {
  if (!cue.terms.length) return 0;
  const text = value.normalize('NFKC').toLowerCase();
  const latin = new Set(text.match(/[a-z0-9_]+/g) ?? []);
  const matched = cue.terms.filter(t => /^[a-z0-9_]+$/.test(t) ? latin.has(t) : text.includes(t)).length;
  return matched / cue.terms.length;
}

export function automaticScore(lexical, semantic, cue, model, runnerUp) {
  if (!cue.terms.length) return 0;
  // Word evidence can stand on its own. A vector alone must indicate a
  // strong match; weak positive cosines occur even between unrelated rounds.
  const distinctive = model?.startsWith('bge-m3-int8:') && semantic >= 0.50 && semantic - runnerUp >= 0.08;
  return Math.max(lexical, semantic >= 0.72 || distinctive ? semantic : 0);
}

// Compare each BGE result with the best alternative across the eligible pool.
// Keeping the two strongest values handles ties without giving either a margin.
export function semanticRunnersUp(values) {
  let first = 0, second = 0;
  for (const score of values) {
    if (score > first) { second = first; first = score; }
    else if (score > second) second = score;
  }
  return score => score === first ? second : first;
}
