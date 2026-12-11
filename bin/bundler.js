#!/usr/bin/env node
// @ts-check

/**
 * bundler [--config <file>]         watch mode with live reload, production build on exit
 * bundler build [--config <file>]   build once, minified
 */

import { parseArgs } from 'node:util';
import { build, loadConfig, watch } from '../src/index.js';

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: { config: { type: 'string', short: 'c' } },
});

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
    console.error(`Unknown command: ${command}. Usage: bundler [dev|build] [--config <file>]`);
    process.exit(1);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
