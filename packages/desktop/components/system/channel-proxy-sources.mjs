import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { selectedRelayOrigin } from './codex-relay.mjs';
import { selected } from './worker-profiles.mjs';
import { defaultChannelSelfHealSources } from './channel-self-heal.mjs';

function origin(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash ? u.origin : null;
  } catch { return null; }
}

function localSettings(file) {
  try {
    const settings = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
    return settings?.env ?? {};
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw Error('CLAUDE_PROXY_CONFIG_UNREADABLE');
  }
}

// Re-read the directory each pass: a channel or CLI home can change without restarting.
// Selection follows worker-profiles.bindings(); never use standby worker homes or unseal keys.
export function desktopChannelProxySources({ directory, env = process.env, claudeHome, codexHome,
  home = homedir(), hostTargets = [], mediaEnabled = () => true } = {}) {
  const config = directory.config();
  const claude = selected(config, 'claude'), codex = selected(config, 'codex');
  let file = null;
  if (claude?.enabled) {
    const base = claude.mode === 'api' ? join(directory.root, 'clients', claude.id) :
      claude.home || claudeHome || env.CLAUDE_CONFIG_DIR || join(home, '.claude');
    // Do not treat a relative path as permission to edit cwd/settings.json.
    if (isAbsolute(base)) file = join(base, 'settings.json');
  }
  const explicit = Array.isArray(hostTargets) ? hostTargets : [];
  const targets = () => {
    const values = [...explicit, env.DEEPSEEK_BASE_URL].filter(Boolean);
    if (codex?.enabled) {
      const base = codex.home || codexHome || env.CODEX_HOME || join(home, '.codex');
      const endpoint = codex.mode === 'api' ? codex.endpoint : isAbsolute(base) ? selectedRelayOrigin(base) : null;
      if (endpoint) values.push(endpoint);
    }
    if (claude?.enabled) {
      const endpoint = claude.mode === 'api' ? claude.endpoint :
        (file && localSettings(file).ANTHROPIC_BASE_URL) || env.ANTHROPIC_BASE_URL;
      if (endpoint) values.push(endpoint);
    }
    if (mediaEnabled() && config.switches?.image !== false) {
      for (const row of config.channels ?? []) {
        const profile = config.imageProfiles?.[row.binding];
        // Listing models is a real authenticated metadata read even before a model is chosen.
        if (row.moduleId === 'image' && profile?.secret && !config.removedBindings?.includes(row.binding)
          && config.switches?.[row.id] !== false && config.switches?.['ext.' + row.binding] !== false) values.push(profile.endpoint);
      }
    }
    // If a configured destination uses local HTTP, or has an invalid address, partial
    // evidence from a different provider is not enough to switch a shared proxy.
    const origins = values.map(origin);
    return origins.includes(null) ? [] : [...new Set(origins)];
  };
  const sources = defaultChannelSelfHealSources({ env, claudeSettingsFile: file, hostTargets: targets });
  const claudeFile = sources.find(s => s.file);
  if (claudeFile) {
    claudeFile.inheritedEnv = env;
    claudeFile.targets = (section) => {
      const value = claude.mode === 'api' ? claude.endpoint : section?.ANTHROPIC_BASE_URL || env.ANTHROPIC_BASE_URL;
      return [origin(value)].filter(Boolean);
    };
  }
  return sources;
}
