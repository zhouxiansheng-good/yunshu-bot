import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'yunshu-gemini-desktop';
export const inject = ['tools', 'yunshuControl'];

const bridge = fileURLToPath(new URL('./bridge.py', import.meta.url));
const types = {
  text: ['文字咨询', 'agents', '在本机 Gemini 的独立对话中咨询，读回本轮文本。'],
  image: ['生图', 'image', '使用本机已登录的 Gemini 生成一张图片，下载并返回工作区中的文件。'],
  video: ['生视频', 'video', '使用本机已登录的 Gemini 生成一段动画或视频，下载并返回 MP4。']
};

function interpreter(config) {
  if (config.pythonPath) {
    if (!isAbsolute(config.pythonPath) || !existsSync(config.pythonPath)) throw Error('请检查插件设置中的 Python 可执行文件路径。');
    return config.pythonPath;
  }
  if (process.platform !== 'win32') throw Error('本渠道需要登录了 Gemini 的 Windows 桌面。');
  const root = join(process.env.LOCALAPPDATA || '', 'Programs', 'Python');
  if (existsSync(root)) {
    const versions = readdirSync(root).filter(v => /^Python3\d+$/.test(v)).sort((a,b) => Number(b.slice(6)) - Number(a.slice(6)));
    for (const v of versions) {
      const program = join(root, v, 'python.exe');
      if (existsSync(program) && existsSync(join(root, v, 'Lib', 'site-packages', 'pywinauto'))) return program;
    }
  }
  throw Error('本机需要安装含 pywinauto 的 Python，或在插件设置里指定 pythonPath。');
}

async function invoke(program, request, signal) {
  signal.throwIfAborted();
  const timeout = AbortSignal.timeout((request.timeoutSeconds + 45) * 1000);
  const child = spawn(program, ['-I', '-B', '-X', 'utf8', bridge], {
    cwd: dirname(bridge), windowsHide: true, shell: false,
    stdio: ['pipe', 'pipe', 'pipe'], signal: AbortSignal.any([signal, timeout])
  });
  const buffers = [];
  let count = 0;
  child.stdin.on('error', () => {});
  child.stderr.resume();
  const data = new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => {
      count += chunk.length;
      if (count <= 1024 * 1024) buffers.push(chunk);
      else child.kill();
    });
    child.once('error', reject);
    child.once('close', () => {
      if (count === 0 || count > 1024 * 1024) return reject(Error('Gemini 桌面助手未交回可读结果。请核对 Python 及桌面状态。'));
      try { resolve(JSON.parse(Buffer.concat(buffers).toString('utf8'))); }
      catch { reject(Error('Gemini 桌面助手的回执格式错误。')); }
    });
  });
  child.stdin.end(JSON.stringify(request));
  try { return await data; }
  catch (error) {
    signal.throwIfAborted();
    if (timeout.aborted) throw Error('等待 Gemini 回执超时。请用相同任务标识查询原请求。');
    throw error;
  }
}

const string = (description, required = false) => ({ type: 'string', description, ...(required ? {required} : {}) });

export function makeCapability(kind, config, execute = invoke) {
  const [label, moduleId, purpose] = types[kind];
  const media = kind !== 'text';
  return {
    id: 'gemini.desktop.' + kind, group: media ? 'media' : 'tasks', moduleId,
    tool: 'yunshu_ext_gemini_' + kind, label: 'Gemini 桌面端 · ' + label,
    description: purpose + '首次提交用 submit，等待或中断后用相同 jobKey 和 status 查询原请求。每次提交使用对应 Gemini 账户额度。',
    requiresWorkspaceWrite: media,
    parameters: {
      jobKey: string('本对话内稳定的唯一任务标识，例如 episode01-shot01。对同一个请求重试或查询时沿用该标识。', true),
      action: {type:'string', enum:['submit','status'], description:'首次 submit，查询已有请求用 status。默认 submit。'},
      prompt: string('提交给 Gemini 的完整提示词；查询时省略。'),
      ...(media ? {
        outputPath: string(kind === 'video' ? '本次工作区内约定的相对 MP4 路径。提交时填写。' : '本次工作区内约定的相对 PNG/JPEG/WebP 路径。提交时填写。'),
        referencePaths: {type:'array', items:{type:'string'}, description:'用户授权提供给 Gemini 的参考图片，工作区相对路径，最多五张。'}
      } : {})
    },
    async run(args, {sessionId, cwd, signal}) {
      const key = args.jobKey;
      if (typeof key !== 'string' || !key.trim() || key.length > 128) throw Error('请填写 1–128 个字符的稳定任务标识。');
      const status = args.action === 'status';
      if (args.action && !['submit','status'].includes(args.action)) throw Error('未知操作。');
      if (!status && (typeof args.prompt !== 'string' || !args.prompt.trim())) throw Error('请填写 Gemini 提示词。');
      if (!status && media && (typeof args.outputPath !== 'string' || !args.outputPath.trim())) throw Error('请填写工作区内的交付文件路径。');
      const requestId = createHash('sha256').update(JSON.stringify([sessionId,kind,key])).digest('hex');
      const request = {action: status ? 'status' : kind, requestId, workspace: cwd, timeoutSeconds: kind === 'video' ? 420 : 140};
      if (status) Object.assign(request, {expectedKind:kind, ...(media && args.outputPath ? {outputPath:args.outputPath} : {})});
      if (!status) Object.assign(request, {prompt: args.prompt, ...(media ? {outputPath: args.outputPath, referencePaths: args.referencePaths ?? []} : {})});
      const reply = await execute(interpreter(config), request, signal);
      if (reply?.ok !== true || reply.state !== 'completed') {
        throw Error((reply?.summary || '尚未收到本次 Gemini 结果。') + ' 任务标识 ' + key + '。');
      }
      if (typeof reply.summary !== 'string' || !reply.summary.trim() || !Array.isArray(reply.artifacts) ||
          (media ? reply.artifacts.length !== 1 : reply.artifacts.length !== 0)) throw Error('Gemini 回执缺少约定的交付结果。');
      if (media && args.outputPath && reply.artifacts[0].path.replaceAll('\\','/') !== args.outputPath.replaceAll('\\','/')) throw Error('Gemini 返回的文件与约定的输出路径不符。');
      const text = reply.summary;
      return {summary: text.length <= 12000 ? text : text.slice(0,11940).toWellFormed() + '\n（超出主聊天回执长度，余文保留在 Gemini 会话。）', artifacts: reply.artifacts};
    }
  };
}

export function apply(ctx, config = {}) {
  const control = ctx.get('yunshuControl');
  for (const kind of Object.keys(types)) control.registerCapability(ctx, makeCapability(kind, config));
  ctx.logger?.info?.('Gemini 桌面渠道已注册：文字咨询、图像生成、视频生成。');
  ctx.on('tools/pre-execute', async (exec, next) => {
    const gate = await next();
    if (!['allow','ask'].includes(gate.kind) || !control.taskWorkers?.authorizedChannel?.(exec)) return gate;
    const kind = {yunshu_ext_gemini_image:'image', yunshu_ext_gemini_video:'video'}[exec.name];
    if (!kind) return gate;
    // An external capability receives the session, but not the dispatcher ticket.
    // Use the same session-scoped board projection exposed by yunshu_task_current.
    const board = await ctx.get('yunshuUnited')?.request(exec.agent,'board',{limit:100},exec.signal);
    const tickets = board?.tasks.filter(({native}) => native?.phase === 'executing' &&
      native.plan?.channels?.includes('gemini.desktop.' + kind)) ?? [];
    const output = exec.arguments?.outputPath;
    if (tickets.length !== 1 || typeof output !== 'string' ||
        !tickets[0].native.plan.files?.includes(output.replaceAll('\\','/'))) {
      return {kind:'deny', reason:'Gemini 的交付文件必须匹配本会话正在执行的唯一工单及其 Claude 规划的文件路径。'};
    }
    return gate;
  });
}
