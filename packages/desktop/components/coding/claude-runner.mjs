/** Claude Code CLI transport. It reuses user relay settings and never handles the token itself. */
import { transportSignal } from '../system/channel-failure-signal.mjs';
import { connectionEnv } from '../system/worker-profiles.mjs';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { channelIssue } from '../system/channel-status.mjs';

const execFileAsync = promisify(execFile);

export function claudeArgs(request, config) {
  const args = [...(config.argvPrefix ?? []), '-p', '--output-format', request.roleReceipt ? 'stream-json' : 'json',
    '--permission-mode', request.sandbox === 'read-only' ? 'plan' : 'acceptEdits', '--permission-prompts', 'none',
    '--setting-sources', 'user', '--strict-mcp-config', '--no-chrome',
    '--tools', request.receiptCorrection ? '' : request.sandbox === 'read-only' ? 'Read,Glob,Grep' : 'Read,Edit,Write,Glob,Grep'];
  if (typeof request.systemPromptAppend === 'string' && request.systemPromptAppend.trim())
    args.push('--append-system-prompt', request.systemPromptAppend);
  if (request.roleReceipt) args.push('--verbose','--settings',JSON.stringify({env:receiptRetryControls(process.env)}));
  if (config.model) args.push('--model', config.model);
  if (config.maxBudgetUsd) args.push('--max-budget-usd', String(config.maxBudgetUsd));
  if (request.resumeThreadId) args.push('--resume', request.resumeThreadId);
  return args;
}

function nonnegative(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

const retryCategories = new Set(['authentication_failed','oauth_org_not_allowed','account_on_hold','billing_error',
  'rate_limit','overloaded','invalid_request','model_not_found','server_error','max_output_tokens','cloud_credential_error','unknown']);
const failureCategories=[
  [/insufficient.quota|quota.exhaust|billing|credit balance|余额|欠费|额度不足/iu,'billing'],
  [/rate.limit|too many requests|频率过高|限制了请求频率/iu,'rate-limit'],
  [/unauthori[sz]ed|not.logged.in|sign.in.required|credential.unavailable|invalid.api.key|authentication|oauth_org_not_allowed|cloud_credential_error/iu,'authentication'],
  [/forbidden|access.denied|permission.denied|权限不足/iu,'permission-denied'],
  [/model.not.found|model.unavailable/iu,'model-not-found'],
  [/ETIMEDOUT|time.?out|超时/iu,'ETIMEDOUT'],
  [/ENOTFOUND|ECONNREFUSED|ECONNRESET|network|DNS|fetch failed/iu,'network'],
  [/overloaded|service.unavailable|server.error/iu,'service-unavailable'],
  [/cancelled|aborted|取消|暂停/iu,'aborted'],
];
function retriesFrom(stdout) {
  const retries=[];
  for (const line of String(stdout).split(/\r?\n/u)) {
    let value;
    try { value=JSON.parse(line); } catch { continue; }
    if (value?.type !== 'system' || value.subtype !== 'api_retry') continue;
    retries.push({
      status:Number.isSafeInteger(value.error_status) && value.error_status>=100 && value.error_status<=599 ? value.error_status : null,
      category:retryCategories.has(value.error) ? value.error : 'unknown',
      attempt:nonnegative(value.attempt),maxRetries:nonnegative(value.max_retries),
      delayMs:nonnegative(value.retry_delay_ms),
    });
  }
  return retries.slice(-16);
}
// Require a typed API event immediately before the failed result. A retry that
// recovered later, model output, or text in a generic error is not proof.
function terminalApiSignal(stdout) {
  const lines=String(stdout).trimEnd().split(/\r?\n/u);
  let event;
  try {event=JSON.parse(lines.at(-2));}catch{return null;}
  if(event?.type!=='system'||event.subtype!=='api_retry'||
     !Number.isInteger(event.error_status)||event.error_status<500||event.error_status>599||!retryCategories.has(event.error))return null;
  return transportSignal({status:event.error_status,category:event.error});
}
function safeFailure(value) {
  const text=typeof value==='string'?value:JSON.stringify(value);
  const status=/\b([45]\d\d)\b/u.exec(text??'');
  // Only fixed categories reach the classifier: its workflow-receipt branch may echo its input.
  const codes=failureCategories.filter(([pattern])=>pattern.test(text??'')).map(([,code])=>code);
  const issue=channelIssue([status?.[1]??'',...codes].join(' '));
  return {status:status?Number(status[1]):null,label:issue.label,reason:issue.reason,action:issue.action};
}
function lastApiFailure(stdout) {
  const observed=retriesFrom(stdout).at(-1);
  if (!observed) return '';
  const issue=channelIssue([observed.status,observed.category].join(' '));
  return '已收到'+(observed.status?' HTTP '+observed.status:' API '+observed.category)+' 失败。'+issue.reason+issue.action;
}
function receiptRetryControls(env) {
  const raw=env.CLAUDE_CODE_MAX_RETRIES?.trim();
  const limit=raw?Number(raw.replaceAll('_','')):NaN;
  // These controls apply to this invocation only. Preserve a stricter inherited cap.
  return {CLAUDE_CODE_MAX_RETRIES:String(Number.isSafeInteger(limit)&&limit>=0?Math.min(limit,2):2),
    CLAUDE_CODE_RETRY_WATCHDOG:'0'};
}

export function parseClaudeResult(stdout, exitCode = 0, roleReceipt = false) {
  let result;
  try { result = JSON.parse(String(stdout).trim()); }
  catch {
    try {
      const messages=String(stdout).trim().split(/\r?\n/u).map(line=>JSON.parse(line));
      const results=messages.filter(value=>value?.type==='result');
      if (results.length===1 && messages.at(-1)===results[0]) result=results[0];
    } catch {}
  }
  if (!result || result.type !== 'result') throw new Error('claude-result-json-unavailable');
  const raw = result.usage;
  const cacheCreation = nonnegative(raw?.cache_creation_input_tokens);
  const cacheRead = nonnegative(raw?.cache_read_input_tokens);
  const input = nonnegative(raw?.input_tokens) + cacheCreation + cacheRead;
  const output = nonnegative(raw?.output_tokens);
  const usage = raw && Number.isSafeInteger(input + output)
    ? { inputTokens: input, outputTokens: output, cachedInputTokens: cacheRead,
      totalTokens: input + output } : null;
  const completed = exitCode === 0 && result.is_error !== true && result.subtype === 'success';
  const errors=(Array.isArray(result.errors)?result.errors:[]).slice(0,16).map(safeFailure);
  const apiRetries=retriesFrom(stdout);
  // Only typed API retries and CLI error fields are diagnostic signals; result.result
  // may contain model-authored text even on failure and must never wake the healer.
  const lastRetry=apiRetries.at(-1), nativeErrors=Array.isArray(result.errors)?result.errors.slice(-5):[];
  const channelSignal=completed?null:transportSignal({status:lastRetry?.status,category:lastRetry?.category,
    message:nativeErrors.map(e=>typeof e==='string'?e:e?.code??e?.message??'').join(' | ')});

  const terminalTransportSignal=!completed&&result.is_error===true?terminalApiSignal(stdout):null;

  let answer = typeof result.result === 'string' ? result.result : '';
  if (roleReceipt && completed) {
    if (result.stop_reason === 'max_tokens' || result.stop_reason === 'model_context_window_exceeded')
      throw Error('Claude 因输出上限而截断回执，请缩短规划或审核说明后继续。');
    if (result.structured_output != null) answer = JSON.stringify(result.structured_output);
    if (!answer.trim()) throw Error('Claude 已结束，但没有返回规划或审核正文。');
    if (Buffer.byteLength(answer, 'utf8') > 128 * 1024)
      throw Error('Claude 的规划或审核回执超过大小上限，请缩短说明后继续。');
  } else if (completed) {
    answer = answer.slice(0,12000);
  } else {
    // A provider may echo request headers in its error. Keep only classified diagnostics.
    if (answer.trim()) errors.unshift(safeFailure(answer));
    const observed=apiRetries.at(-1);
    if (observed) errors.push(safeFailure([observed.status,observed.category].join(' ')));
    const failure=errors.find(row=>row.status!=null)??errors[0]??safeFailure('');
    answer=(failure.status?'HTTP '+failure.status+'。':'')+failure.reason+failure.action;
  }
  return {
    status: completed ? 'completed' : 'failed',
    threadId: typeof result.session_id === 'string' ? result.session_id : null,
    answer,
    ...(errors.length?{errors}:{}),
    ...(apiRetries.length?{apiRetries}:{}),...(channelSignal?{channelSignal}:{}),
    ...(terminalTransportSignal?{terminalTransportSignal}:{}),
    usage,
    costUsd: typeof result.total_cost_usd === 'number' && Number.isFinite(result.total_cost_usd)
      && result.total_cost_usd >= 0 ? result.total_cost_usd : null,
  };
}

export async function runClaudeRequest(config, request, context = {}) {
  const startedAt = new Date().toISOString();
  if (typeof request.prompt !== 'string' || !request.prompt.trim()) throw Error('工单缺少要交给 Claude Code 的正文。');
  const args = claudeArgs(request, config);
  let stdout, closed, exitCode = 0;
  try {
    const inherited={ ...process.env, ...await connectionEnv(config,context.signal), CLAUDE_CONFIG_DIR: config.home };
    const running = execFileAsync(config.path, args, {
      cwd: request.cwd, env: request.roleReceipt?{...inherited,...receiptRetryControls(inherited)}:inherited,
      windowsHide: true, signal: context.signal, timeout: config.runTimeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    });
    closed=new Promise(resolve=>running.child.once('close',resolve));
    // --tools consumes following positional arguments. Print mode reads UTF-8 through EOF.
    let inputError;
    running.child.stdin.on('error', error => { inputError = error; });
    running.child.stdin.end(request.prompt, 'utf8');
    const result = await running;
    if (inputError) throw inputError;
    stdout = result.stdout;
  } catch (error) {
    if (context.signal?.aborted) { await closed; throw error; }
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
      throw Error('Claude 客户端输出超过本机读取上限，请缩短回执或减少工具输出后继续。');
    if (error.killed) throw Error('Claude 客户端未在时限内完成。'+(lastApiFailure(error.stdout)||'请核对最近一次运行后继续。'));
    stdout = error.stdout;
    exitCode = typeof error.code === 'number' ? error.code : 1;
    if (!stdout) {
      const issue=channelIssue(error.killed ? 'ETIMEDOUT' : error.stderr?.trim() || error.code);
      throw Error(issue.reason+issue.action);
    }
  }
  if (request.roleReceipt && !String(stdout).trim().split(/\r?\n/u).some(line=>{
    try { return JSON.parse(line)?.type==='result'; } catch { return false; }
  })) {
    const observed=lastApiFailure(stdout);
    if (observed) throw Error('Claude 未交回完整运行回执。'+observed);
  }
  const parsed = parseClaudeResult(stdout, exitCode, request.roleReceipt === true);
  return { kind: 'run', outcome: {
    ...parsed, runId: 'claude-' + randomUUID(),
    resumedThreadId: request.resumeThreadId ?? null,
    startedAt, endedAt: new Date().toISOString(),
  } };
}
