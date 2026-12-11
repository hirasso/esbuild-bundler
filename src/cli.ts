#!/usr/bin/env node

/**
 * bundler [--config <file>]         watch mode with live reload, production build on exit
 * bundler build [--config <file>]   build once, minified
 */

import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { build, loadConfig, watch } from './index.ts';

const usage = `Usage: bundler [dev|build] [--config <file>]

  dev (default)   watch mode with live reload, production build on exit
  build           build once, minified
  -c, --config    .ts or .mts config file (default: bundler.config.{ts,mts} in the cwd)
  -h, --help      show this help`;

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: { config: { type: 'string', short: 'c' }, help: { type: 'boolean', short: 'h' } },
  });
} catch (error) {
  console.error(`${(error as Error).message}\n\n${usage}`);
  process.exit(1);
}
const { values: args, positionals } = parsed;

if (args.help) {
  console.log(usage);
  process.exit(0);
}

const [command = 'dev'] = positionals;

try {
  /** esbuild.build() rejects on errors */
  if (command === 'build') {
    await build(await loadConfig('production', args.config));
    process.exit(0);
  } else if (command === 'dev') {
    const watcher = await watch(await loadConfig('development', args.config));
    // don't leave a dev build behind (it keeps polling the reload server)
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, async () => {
        await watcher.stop();
        /** erase the terminal's `^C` echo; tests have no TTY */
        /* node:coverage ignore next */
        const eraseLine = process.stdout.isTTY ? '\r\x1b[2K' : '';
        console.log(`${eraseLine}\n⚡ Production build`);
        /** fresh process: Ctrl+C also killed this one's esbuild service */
        const configArgs = args.config ? ['--config', args.config] : [];
        const { status } = spawnSync(process.execPath, [...process.execArgv, import.meta.filename, 'build', ...configArgs], {
          stdio: 'inherit',
        });
        /** null: build killed by a signal */
        process.exit(status ?? 1);
      });
    }
  } else {
    console.error(`Unknown command: ${command}\n\n${usage}`);
    process.exit(1);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
