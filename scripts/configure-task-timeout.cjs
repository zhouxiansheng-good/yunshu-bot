'use strict';

// Profile-layer maintenance only; later home/CLI overlays can override this cap.
// Run with Harness Electron in Node mode so js-yaml
// comes from the installed host, not a new global dependency.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const { isDeepStrictEqual } = require('node:util');
const { TextDecoder } = require('node:util');

const requiredMaxTimeoutMs = 7200000;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const need = (ok, reason) => { if (!ok) throw Error(reason); };
const mapping = value => value && typeof value === 'object' && !Array.isArray(value);

function hostYaml() {
  const hostRoot = process.env.YUNSHU_CHECK_HOST_ROOT ||
    path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh');
  return createRequire(path.join(hostRoot, 'package.json'))('js-yaml');
}

class Expression { constructor(source) { this.source = source; } }
function parseProfile(source, yaml) {
  const nodes = new WeakMap(), stack = [];
  const offset = source.startsWith('\ufeff') ? 1 : 0;
  // Loader expressions remain inert. No profile expression is evaluated here.
  const schema = yaml.DEFAULT_SCHEMA.extend(new yaml.Type('tag:yaml.org,2002:js', {
    kind: 'scalar', construct: source => new Expression(source)
  }));
  let document;
  try {
    document = yaml.load(source, {schema, listener(event, state) {
      if (event === 'open') stack.push({start: state.position + offset, children: []});
      else {
        const node = {...stack.pop(), end: state.position + offset, kind: state.kind, value: state.result};
        if (mapping(node.value) || Array.isArray(node.value)) nodes.set(node.value, node);
        stack.at(-1)?.children.push(node);
      }
    }});
  } catch (error) {
    const mark = error?.mark;
    const location = Number.isSafeInteger(mark?.line) && mark.line >= 0 &&
      Number.isSafeInteger(mark?.column) && mark.column >= 0
      ? ' at line ' + (mark.line + 1) + ', column ' + (mark.column + 1) : '';
    // Parser messages include profile source snippets, which can contain keys.
    throw Error('Invalid profile YAML' + location + '.');
  }
  need(Array.isArray(document), 'Profile patch must contain a YAML entry list.');
  const rows = [];
  function collect(list) {
    for (const row of list) {
      need(mapping(row), 'Profile patch contains an invalid entry.');
      if (row.id === 'ptc-runtime') rows.push(row);
      if (row.insert !== undefined) {
        need(Array.isArray(row.insert), 'Profile insert must contain an entry list.');
        collect(row.insert);
      }
    }
  }
  collect(document);
  need(rows.length <= 1, 'Multiple ptc-runtime entries require manual reconciliation.');
  const row = rows[0];
  if (row) {
    need(!row.name || row.name === '@deepseek-ai/dsh-ptc-runtime-node', 'ptc-runtime refers to another plugin.');
    need(row.disabled !== true, 'ptc-runtime is disabled.');
    need(row.config === undefined || mapping(row.config), 'ptc-runtime config must be a mapping.');
    for (const key of ['timeoutMs', 'maxTimeoutMs']) {
      const value = row.config?.[key];
      need(value === undefined || Number.isSafeInteger(value) && value > 0, 'Invalid ptc-runtime ' + key + '.');
    }
    need(!Object.hasOwn(row.config || {}, '<<'), 'Merged ptc-runtime config requires manual reconciliation.');
  }
  return {document, row, nodes};
}

function propertyNode(node, key) {
  for (let i = 0; i < node.children.length - 1; i += 2)
    if (node.children[i].value === key) return node.children[i + 1];
}
function contentStart(source, node) {
  return node.start + source.slice(node.start, node.end).match(/^\s*/u)[0].length;
}
function insertProperty(source, node, key, value) {
  const start = contentStart(source, node);
  if (source[start] === '{') {
    const end = node.end - source.slice(start, node.end).match(/\s*$/u)[0].length - 1;
    need(source[end] === '}', 'Unsupported flow mapping.');
    const separator = Object.keys(node.value).length ? ', ' : '';
    return source.slice(0, end) + separator + key + ': ' + value + source.slice(end);
  }
  const first = node.children[0];
  need(first, 'Unsupported empty mapping.');
  const at = contentStart(source, first), indent = at - (source.lastIndexOf('\n', at - 1) + 1);
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  return source.slice(0, at) + key + ': ' + value + newline + ' '.repeat(indent) + source.slice(at);
}

function decode(bytes) {
  try { return new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes); }
  catch { throw Error('Profile patch is not valid UTF-8.'); }
}
function planBytes(bytes, yaml) {
  const source = decode(bytes), parsed = parseProfile(source, yaml), row = parsed.row;
  const previousMax = row?.config?.maxTimeoutMs ?? null;
  const timeoutMs = row?.config?.timeoutMs ?? 120000;
  const nextMax = Math.max(requiredMaxTimeoutMs, previousMax || 0, timeoutMs);
  let nextSource = source;
  if (previousMax !== nextMax) {
    if (!row) {
      const node = parsed.nodes.get(parsed.document), start = contentStart(source, node);
      const newline = source.includes('\r\n') ? '\r\n' : '\n';
      if (source[start] === '[') {
        const end = node.end - source.slice(start, node.end).match(/\s*$/u)[0].length - 1;
        need(source[end] === ']', 'Unsupported flow entry list.');
        nextSource = source.slice(0, end) + (parsed.document.length ? ', ' : '') +
          '{id: ptc-runtime, config: {maxTimeoutMs: ' + nextMax + '}}' + source.slice(end);
      } else {
        nextSource = source + (source.endsWith('\n') ? '' : newline) +
          '- id: ptc-runtime' + newline + '  config:' + newline + '    maxTimeoutMs: ' + nextMax + newline;
      }
      parsed.document.push({id: 'ptc-runtime', config: {maxTimeoutMs: nextMax}});
    } else if (row.config === undefined) {
      nextSource = insertProperty(source, parsed.nodes.get(row), 'config', '{maxTimeoutMs: ' + nextMax + '}');
      row.config = {maxTimeoutMs: nextMax};
    } else if (previousMax === null) {
      nextSource = insertProperty(source, parsed.nodes.get(row.config), 'maxTimeoutMs', String(nextMax));
      row.config.maxTimeoutMs = nextMax;
    } else {
      const value = propertyNode(parsed.nodes.get(row.config), 'maxTimeoutMs');
      need(value, 'Inherited maxTimeoutMs requires manual reconciliation.');
      const original = source.slice(value.start, value.end);
      nextSource = source.slice(0, value.start) + original.match(/^\s*/u)[0] + nextMax +
        original.match(/\s*$/u)[0] + source.slice(value.end);
      row.config.maxTimeoutMs = nextMax;
    }
    const checked = parseProfile(nextSource, yaml);
    need(isDeepStrictEqual(checked.document, parsed.document), 'Patch would change unrelated profile configuration.');
  }
  const next = Buffer.from(nextSource, 'utf8');
  return {beforeSha256: digest(bytes), afterSha256: digest(next), changed: !bytes.equals(next),
    timeoutMs, previousMaxTimeoutMs: previousMax, maxTimeoutMs: nextMax, requiredMaxTimeoutMs, bytes: next};
}

function profileFile(file) {
  need(path.isAbsolute(file), 'Use an absolute profile patch path.');
  const target = path.resolve(file);
  need(path.basename(target) === 'cordis.patch.yml', 'Expected a cordis.patch.yml profile patch.');
  const stat = fs.lstatSync(target);
  need(stat.isFile() && !stat.isSymbolicLink(), 'Profile patch must be a regular file.');
  need(fs.realpathSync(target).toLowerCase() === target.toLowerCase(), 'Linked profile paths are not supported.');
  return target;
}
function publicPlan(plan, file) {
  const {bytes, ...summary} = plan;
  return {file, ...summary};
}
function inspect(file, {yaml = hostYaml()} = {}) {
  const target = profileFile(file), before = fs.readFileSync(target);
  const plan = planBytes(before, yaml);
  return {...plan, file: target};
}
function verify(file, options) {
  const plan = inspect(file, options);
  return {...publicPlan(plan, plan.file), verified: !plan.changed};
}
function apply(file, expectedSha256, {yaml = hostYaml()} = {}) {
  need(typeof expectedSha256 === 'string' && /^[a-f0-9]{64}$/u.test(expectedSha256),
    'Apply requires --expect-sha256 from the dry-run result.');
  const target = profileFile(file), original = fs.readFileSync(target);
  need(digest(original) === expectedSha256, 'Profile changed since dry-run; inspect it again.');
  const plan = planBytes(original, yaml);
  if (!plan.changed) return {...publicPlan(plan, target), applied: false, verified: true, backup: null};
  const suffix = new Date().toISOString().replace(/[:.]/gu, '-') + '-' + randomUUID();
  const backup = target + '.before-task-timeout-' + suffix + '.bak';
  const temporary = target + '.task-timeout-' + suffix + '.tmp';
  fs.writeFileSync(backup, original, {flag: 'wx'});
  try {
    need(digest(fs.readFileSync(backup)) === expectedSha256, 'Profile backup verification failed.');
    fs.writeFileSync(temporary, plan.bytes, {flag: 'wx'});
    need(profileFile(target) === target && digest(fs.readFileSync(target)) === expectedSha256,
      'Profile changed while preparing the patch; nothing was replaced.');
    fs.renameSync(temporary, target);
    need(digest(fs.readFileSync(target)) === plan.afterSha256, 'Installed profile patch changed during verification.');
    return {...publicPlan(plan, target), applied: true, verified: true, backup};
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

module.exports = {requiredMaxTimeoutMs, parseProfile, planBytes, inspect, verify, apply, publicPlan};
if (require.main === module) {
  try {
    const argv = process.argv.slice(2);
    if (argv[0] === '--host-exe') {
      need(argv[1] && path.isAbsolute(argv[1]) && fs.statSync(argv[1]).isFile(), 'Use an absolute Harness executable path.');
      const executable = path.resolve(argv[1]), resources = path.join(path.dirname(executable), 'resources');
      const hostRoot = fs.existsSync(path.join(resources, 'app.asar'))
        ? path.join(resources, 'app.asar', 'dsh') : path.join(resources, 'app', 'dsh');
      const child = require('node:child_process').spawnSync(executable, [__filename, ...argv.slice(2)], {
        stdio: 'inherit', windowsHide: true,
        env: {...process.env, ELECTRON_RUN_AS_NODE: '1', YUNSHU_CHECK_HOST_ROOT: hostRoot}
      });
      if (child.error) throw child.error;
      process.exitCode = child.status ?? 1;
      return;
    }
    const [action, ...args] = argv, values = {};
    need(['dry-run', 'verify', 'apply'].includes(action) && args.length % 2 === 0,
      'Usage: configure-task-timeout.cjs dry-run|verify|apply --profile ABS/cordis.patch.yml [--expect-sha256 HASH]');
    for (let i = 0; i < args.length; i += 2) {
      need(['--profile', '--expect-sha256'].includes(args[i]) && !Object.hasOwn(values, args[i]), 'Unknown or repeated option.');
      values[args[i]] = args[i + 1];
    }
    need(values['--profile'], 'Missing --profile.');
    const result = action === 'apply' ? apply(values['--profile'], values['--expect-sha256']) :
      action === 'verify' ? verify(values['--profile']) : publicPlan(inspect(values['--profile']), values['--profile']);
    console.log(JSON.stringify(result, null, 2));
    if (action === 'verify' && !result.verified) process.exitCode = 1;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
