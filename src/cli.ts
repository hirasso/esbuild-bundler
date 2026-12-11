#!/usr/bin/env node

/**
 * bundler [--config <file>]         watch mode with live reload, production build on exit
 * bundler build [--config <file>]   build once, minified
 */

import { parseArgs } from 'node:util';
import { build, loadConfig, watch } from './index.ts';

const usage = `Usage: bundler [dev|build] [--config <file>]

  dev (default)   watch mode with live reload, production build on exit
  build           build once, minified
  -c, --config    config file (default: bundler.config.{ts,mjs,js} in the cwd)
  -h, --help      show this help`;

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: { config: { type: 'string', short: 'c' }, help: { type: 'boolean', short: 'h' } },
  });
} catch (error) {
  console.error(`${error instanceof Error ? error.message : String(error)}\n\n${usage}`);
  process.exit(1);
}
const { values: args, positionals } = parsed;

if (args.help) {
  console.log(usage);
  process.exit(0);
}

const [command = 'dev'] = positionals;

try {
  if (command === 'build') {
    const { errors } = await build(await loadConfig('production', args.config));
    process.exit(errors.length ? 1 : 0);
  } else if (command === 'dev') {
    const watcher = await watch(await loadConfig('development', args.config));
    // don't leave a dev build behind (it keeps polling the reload server)
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, async () => {
        await watcher.stop();
        try {
          const { errors } = await build(await loadConfig('production', args.config));
          process.exit(errors.length ? 1 : 0);
        } catch {
          process.exit(1);
        }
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
