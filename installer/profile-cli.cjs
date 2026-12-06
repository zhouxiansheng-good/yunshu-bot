'use strict';
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');

async function main() {
  const [cli, node, pnpm, ...args] = process.argv.slice(2);
  const entry = createRequire(cli).resolve('@deepseek-ai/dsh/lib/bin.js');
  const { runCli } = await import(pathToFileURL(entry).href);
  process.argv = [process.execPath, cli, ...args];
  // Keep pnpm's content-addressed store outside the system drive when the caller supplies one.
  const env = { PATH: path.dirname(node) + path.delimiter + (process.env.PATH || '') };
  const store = process.env.YUNSHU_PNPM_STORE_DIR;
  if (store) {
    // PNPM_HOME controls the executable location; store-dir controls where
    // existing profile links are resolved. Keep both explicit for rc.5/alpha2.
    process.env.PNPM_HOME = store;
    process.env.npm_config_store_dir = store;
    env.PNPM_HOME = store;
    env.npm_config_store_dir = store;
  }
  await runCli({
    manageDesktopProfile: true,
    packageManager: {
      command: node,
      args: ['--expose-internals', pnpm, ...(store ? ['--store-dir', store] : [])],
      env
    }
  });
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
