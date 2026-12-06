import { spawn, execFile } from 'node:child_process'
import { realpathSync, mkdirSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const configError = '无法核对 Codex 的 Windows 沙箱配置。请确认渠道使用的 Codex CLI 支持 app-server 配置读取。'

// Ask Codex itself so includes, project configuration and TOML quoting follow its rules.
// The response may contain provider credentials. Keep only the sandbox selectors.
async function readPolicy(executable, cwd, env, signal) {
  signal?.throwIfAborted()
  const child = spawn(executable, ['app-server'], { cwd, env, windowsHide: true, stdio: ['pipe','pipe','ignore'] })
  const lines = createInterface({ input: child.stdout })
  try {
    return await new Promise((ok, fail) => {
      const timer = setTimeout(() => stop(), 10000)
      function stop() { fail(new Error(configError)); child.kill() }
      function write(request) { child.stdin.write(JSON.stringify(request) + '\n') }
      signal?.addEventListener('abort', stop, { once: true })
      child.once('close', () => { clearTimeout(timer); signal?.removeEventListener('abort', stop); fail(new Error(configError)) })
      child.once('error', stop)
      child.stdin.on('error', stop)
      lines.on('line', line => {
        let data
        try { data = JSON.parse(line) } catch { return }
        if (data.id === 1 && data.result) {
          write({id: 2, method: 'config/read', params: {cwd, includeLayers: false}})
        } else if (data.id === 2 && data.result?.config) {
          const cfg = data.result.config
          ok({backend: cfg.windows?.sandbox, mode: cfg.sandbox_mode, profile: cfg.default_permissions})
        } else if (data.error && data.id != null) stop()
      })
      write({id: 1, method: 'initialize', params: {clientInfo: {name: 'yunshu', version: '1'}}})
    })
  } finally {
    lines.close()
    child.kill()
  }
}

function checkPolicy(policy, writing) {
  const profiles = writing ? [':workspace', ':danger-full-access'] : [':read-only', ':workspace', ':danger-full-access']
  if (policy.profile && !profiles.includes(policy.profile))
    throw Error('当前 Codex 客户端使用自定义权限配置。请核对该配置可用于本次命令后再继续。')
  if (writing && policy.mode === 'read-only')
    throw Error('Codex 当前配置限制工作区写入。请在所选客户端确认权限配置后再继续。')
}

export async function workspaceBackend(executable, config, cwd, env, signal, mode = 'workspace-write') {
  if (!['workspace-write', 'read-only'].includes(mode)) throw Error('无效的 Codex 工作区权限。')
  const writing = mode === 'workspace-write'
  cwd = realpathSync.native(cwd)
  if (config.channelRef) mkdirSync(env.CODEX_HOME, { recursive: true })
  const local = await readPolicy(executable, cwd, env, signal)
  checkPolicy(local, writing)
  let backend = local.backend
  if (config.sandboxSourceHome && resolve(config.sandboxSourceHome) !== resolve(env.CODEX_HOME)) {
    const source = await readPolicy(executable, cwd, {...env, CODEX_HOME: config.sandboxSourceHome}, signal)
    checkPolicy(source, writing)
    backend ??= source.backend
  }
  if (!['elevated','unelevated'].includes(backend)) throw Error('当前 Codex 渠道没有可用的 Windows 沙箱。请先在本机 Codex 设置中配置 Windows 沙箱，再继续任务。')
  const backendOption = 'windows.sandbox=' + JSON.stringify(backend)
  const marker = randomUUID()
  const steps = [
    "$ErrorActionPreference='Stop'",
    '$expected=$env:YUNSHU_PROBE_CWD',
    'if([Environment]::CurrentDirectory -ine $expected){exit 3}',
    '$null=Get-Item -LiteralPath $expected',
  ]
  if (writing) {
    steps.push("$path=[IO.Path]::Combine($expected,'" + marker + "')",
      '$file=[IO.FileStream]::new($path,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None,1,[IO.FileOptions]::DeleteOnClose)',
      'try{$file.WriteByte(0)}finally{$file.Dispose()}')
  }
  steps.push("Write-Output '" + marker + "'")
  const script = steps.join('; ')
  const shell = join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
  let stdout
  try {
    const result = await exec(executable, ['sandbox','-P',writing ? ':workspace' : ':read-only','--include-managed-config','-C',cwd,'-c',backendOption,'--',shell,'-NoProfile','-NonInteractive','-Command',script],
      {cwd, env:{...env, YUNSHU_PROBE_CWD:cwd}, signal, timeout: 20000, windowsHide: true, maxBuffer: 256 * 1024})
    stdout = result.stdout
  } catch {
    signal?.throwIfAborted()
    if (!writing) throw Error('Codex 的 Windows 只读沙箱无法在当前工作区启动检查命令。请核对工作区路径、Windows 沙箱设置及客户端版本，再继续。')
    throw Error('Codex 的 Windows 沙箱无法在当前工作区运行命令并写入文件。请核对工作区路径、Windows 沙箱设置及客户端版本，再继续。')
  }
  if (stdout.trim() !== marker) throw Error('Codex 工作区权限检查没有返回凭据，执行已停止。')
  return backendOption
}
