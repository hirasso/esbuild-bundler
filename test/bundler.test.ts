import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import type { BuildResult, OnLoadArgs, OnLoadResult, PluginBuild } from 'esbuild';
import {
  build,
  copy,
  defineConfig,
  favicons,
  getBuildOptions,
  lanAccess,
  loadConfig,
  tailwindcss,
  watch,
  type BundlerPlugin,
} from '../src/index.ts';
import { importPeer } from '../src/peer.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
/** inside the repo, so the fixture resolves `tailwindcss` from node_modules */
const tmpRoot = join(root, 'tmp');

let dir: string;

function writeFiles(files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

const read = (path: string) => readFileSync(join(dir, path), 'utf8');

const listenOn = (server: Server, port = 0) =>
  new Promise<number>((resolve) => server.listen(port, () => resolve((server.address() as AddressInfo).port)));

/** a port nothing listens on */
async function getClosedPort() {
  const server = createServer();
  const port = await listenOn(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

before(() => {
  mkdirSync(tmpRoot, { recursive: true });
  dir = mkdtempSync(join(tmpRoot, 'fixture-'));
  writeFiles({
    '.browserslistrc': 'safari >= 13\n',
    'src/main.js': "import { shared } from './shared.js';\nshared('main');\nimport('./lazy.js');\n",
    'src/admin.js': "import { shared } from './shared.js';\nshared('admin');\n",
    'src/shared.js': 'export const shared = (name) => console.log(name);\n',
    'src/lazy.js': "console.log('lazy');\n",
    'src/style.scss': '@use "partial";\nbody { color: red; }\n',
    'src/_partial.scss': '.partial { display: flex; }\n',
    'src/plain.css': '.plain { inset: 0; }\n',
    'src/tw.css': '@import "tailwindcss";\n@source "../templates";\n',
    'templates/index.php': '<div class="grid-cols-7"></div>\n',
  });
  process.chdir(dir);
});

after(() => {
  process.chdir(root);
  rmSync(dir, { recursive: true, force: true });
});

test('loads a .mts config file, function form gets command and mode', async () => {
  writeFiles({
    'bundler.config.mts': "export default ({ command, mode }) => ({ input: 'src/main.js', outDir: `${command}-${mode}` });\n",
  });
  assert.equal((await loadConfig('production')).outDir, 'build-production');
  assert.equal((await loadConfig('development')).outDir, 'serve-development');
  rmSync(join(dir, 'bundler.config.mts'));
});

test('explains TypeScript syntax Node cannot strip, rethrows other import errors', async () => {
  writeFiles({ 'enum.config.ts': "enum Dir { Out = 'out' }\nexport default { input: 'src/main.js', outDir: Dir.Out };\n" });
  await assert.rejects(loadConfig('production', 'enum.config.ts'), /enum is not supported[\s\S]*Node only strips types/);
  writeFiles({ 'broken.config.ts': "throw new Error('broken');\n" });
  await assert.rejects(loadConfig('production', 'broken.config.ts'), /^Error: broken$/);
  rmSync(join(dir, 'enum.config.ts'));
  rmSync(join(dir, 'broken.config.ts'));
});

test('loads .env files like Vite: mode and local ones win, set variables win over all', async () => {
  const keys = ['A', 'B', 'C', 'D', 'E'].map((key) => `BUNDLER_TEST_${key}`);
  const files = {
    '.env': keys.map((key) => `${key}=env`).join('\n'),
    '.env.local': 'BUNDLER_TEST_B=local\nBUNDLER_TEST_C=local\nBUNDLER_TEST_D=local\n',
    '.env.production': 'BUNDLER_TEST_C=mode\nBUNDLER_TEST_D=mode\n',
    '.env.production.local': 'BUNDLER_TEST_D=mode-local\n',
    '.env.development': 'BUNDLER_TEST_E=development\n',
  };
  writeFiles({
    ...files,
    'env.config.ts': `export default { input: 'src/main.js', outDir: [${keys.map((key) => `process.env.${key}`).join()}].join() };\n`,
  });
  process.env.BUNDLER_TEST_A = 'set';
  try {
    assert.equal((await loadConfig('production', 'env.config.ts')).outDir, 'set,local,mode,mode-local,env');
  } finally {
    for (const key of keys) delete process.env[key];
    for (const file of [...Object.keys(files), 'env.config.ts']) rmSync(join(dir, file));
  }
});

test('loads a .ts config file', async () => {
  writeFiles({
    'bundler.config.ts': "const outDir: string = 'out';\nexport default { input: 'src/main.js', outDir };\n",
  });
  assert.equal((await loadConfig('development')).outDir, 'out');
  rmSync(join(dir, 'bundler.config.ts'));
});

test('defineConfig returns the config, loadConfig without a config file throws', async () => {
  const config = { input: 'src/main.js', outDir: 'x' };
  assert.equal(defineConfig(config), config);
  await assert.rejects(loadConfig('production'), /No config file found \(bundler\.config\.ts, /);
  await assert.rejects(loadConfig('production', 'missing.ts'), /No config file found \(missing\.ts\)/);
  await assert.rejects(loadConfig('production', 'bundler.config.mjs'), /Config file must be \.ts or \.mts: bundler\.config\.mjs/);
});

test('getBuildOptions: no entries, extra esbuild plugins go last', () => {
  assert.throws(() => getBuildOptions({ input: 'nope/*.js', outDir: 'x' }, 'production'), /No entry files found for "nope\/\*\.js"/);
  const extra = { name: 'extra', setup() {} };
  const options = getBuildOptions({ input: 'src/main.js', outDir: 'x', esbuild: { plugins: [extra] } }, 'production');
  assert.equal(options.plugins?.at(-1), extra);
});

test('getBuildOptions: plugins skip falsy values, flatten arrays', () => {
  const [a, b, c] = ['a', 'b', 'c'].map((name) => ({ name, setup() {} }));
  const options = getBuildOptions({ input: 'src/main.js', outDir: 'x', plugins: [a, false, [b, null, [c]], undefined] }, 'production');
  assert.deepEqual(options.plugins?.slice(1).map((plugin) => plugin.name), ['a', 'b', 'c']);
});

test('import.meta.env.MODE, DEV and PROD', async () => {
  writeFiles({ 'src/env.js': 'console.log(import.meta.env.MODE, import.meta.env.DEV, import.meta.env.PROD);\n' });
  await build({ input: 'src/env.js', outDir: 'dist/env', esbuild: { logLevel: 'silent' } });
  assert.match(read('dist/env/env.js'), /console\.log\("production",!1,!0\)/);
});

test('emptyOutDir: never the project root or outside of it', async () => {
  const warn = mock.method(console, 'warn', () => {});
  const outside = `../${basename(dir)}-outside`;
  try {
    writeFiles({ 'keep.txt': 'x', [`${outside}/keep.txt`]: 'x' });
    for (const outDir of ['.', outside]) {
      await build({ input: 'src/lazy.js', outDir, esbuild: { logLevel: 'silent' } });
      assert.ok(existsSync(join(dir, outDir, 'keep.txt')), outDir);
    }
    assert.equal(warn.mock.callCount(), 2);
  } finally {
    warn.mock.restore();
    rmSync(join(dir, outside), { recursive: true, force: true });
  }
});

/**
 * Run the styles plugin's setup with a fake build: get its css onLoad callback
 */
async function getCssLoader(plugins: BundlerPlugin[]) {
  const loaders: ((args: OnLoadArgs) => Promise<OnLoadResult>)[] = [];
  const [styles] = getBuildOptions({ input: 'src/main.js', outDir: 'x', plugins }, 'production').plugins ?? [];
  await styles!.setup({ initialOptions: {}, onLoad: (_options: unknown, callback: never) => loaders.push(callback) } as unknown as PluginBuild);
  return (path: string) => loaders[0]!({ path: join(dir, path) } as OnLoadArgs);
}

test('styles: reloads files changed while loading (max 3 times), reports plugin errors', async (t) => {
  /** a clock ahead of the fixture's mtimes, moved only by touch(): independent of real timing and fs clock */
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 });
  const touch = () => {
    /** Linux coarse fs clock: mtime a few ms behind Date.now() */
    const mtime = new Date(Date.now() - 5);
    utimesSync(join(dir, 'src/plain.css'), mtime, mtime);
    t.mock.timers.tick(1000);
  };
  let behavior: 'touch-once' | 'touch-always' | 'throw-string' | 'throw-remote' = 'touch-once';
  let runs = 0;
  const load = await getCssLoader([
    {
      name: 'test',
      postcss: () => [
        {
          postcssPlugin: 'test',
          Once(_root, { result }) {
            runs++;
            if (behavior === 'throw-string') throw 'plain string';
            if (behavior === 'throw-remote') throw Object.assign(new Error('remote'), { span: { url: new URL('https://example.test/a.scss') } });
            if (behavior === 'touch-always' || runs === 1) touch();
            result.messages.push({ type: 'dependency', plugin: 'test', file: join(tmpRoot, 'missing.css'), parent: '' });
          },
        },
      ],
    },
  ]);

  /** a missing watch file isn't stale */
  assert.ok((await load('src/plain.css')).contents);
  assert.equal(runs, 2);

  behavior = 'touch-always';
  runs = 0;
  assert.ok((await load('src/plain.css')).contents);
  assert.equal(runs, 3);

  behavior = 'throw-string';
  assert.deepEqual(await load('src/plain.css'), { errors: [{ text: 'plain string' }], watchFiles: [] });

  behavior = 'throw-remote';
  assert.deepEqual(await load('src/plain.css'), { errors: [{ text: 'remote' }], watchFiles: [] });
});

test('builds iife bundles and styles', async () => {
  await build({
    input: ['src/main.js', 'src/style.scss', 'src/plain.css'],
    outDir: 'dist/iife',
    format: 'iife',
    esbuild: { logLevel: 'silent' },
  });
  assert.match(read('dist/iife/main.js'), /^"use strict";\(\(\)=>\{/);
  assert.doesNotMatch(read('dist/iife/main.js'), /EventSource/);
  assert.match(read('dist/iife/style.css'), /\.partial\{display:flex\}/);
  assert.match(read('dist/iife/plain.css'), /top:0/);
});

test('splitting needs esm', async () => {
  await assert.rejects(build({ input: 'src/main.js', outDir: 'dist/x', format: 'iife', splitting: true }), /format: "esm"/);
});

test('defaults to esm + splitting, chunks named [name]-[hash]', async () => {
  await build({ input: 'src/{main,admin}.js', outDir: 'dist/esm', esbuild: { logLevel: 'silent' } });
  assert.match(read('dist/esm/main.js'), /^import/);
  const files = readdirSync(join(dir, 'dist/esm'));
  assert.ok(files.includes('main.js') && files.includes('admin.js'));
  assert.ok(files.some((file) => /^lazy-[A-Z0-9]+\.js$/.test(file)), files.join());
  assert.ok(files.some((file) => /^chunk-[A-Z0-9]+\.js$/.test(file)), files.join());
});

test('tailwindcss() scans @source templates', async () => {
  await build({ input: 'src/tw.css', outDir: 'dist/tw', plugins: [tailwindcss()], esbuild: { logLevel: 'silent' } });
  assert.match(read('dist/tw/tw.css'), /\.grid-cols-7/);
});

test('flat output for entries from different folders', async () => {
  writeFiles({ 'resources/js/front.js': 'console.log(1);\n', 'resources/css/front.css': '.a { color: red; }\n' });
  await build({ input: 'resources/{js,css}/*', outDir: 'dist/flat', esbuild: { logLevel: 'silent' } });
  assert.deepEqual(readdirSync(join(dir, 'dist/flat')).sort(), ['front.css', 'front.js']);
});

test('emptyOutDir', async () => {
  writeFiles({ 'dist/keep/foreign.txt': 'x' });
  await build({ input: 'src/main.js', outDir: 'dist/keep', emptyOutDir: false, esbuild: { logLevel: 'silent' } });
  assert.ok(existsSync(join(dir, 'dist/keep/foreign.txt')));
  await build({ input: 'src/main.js', outDir: 'dist/keep', esbuild: { logLevel: 'silent' } });
  assert.ok(!existsSync(join(dir, 'dist/keep/foreign.txt')));
});

/**
 * Collect server-sent events from the reload server
 */
async function listen(url: string) {
  const events: string[] = [];
  const controller = new AbortController();
  const response = await fetch(url, { signal: controller.signal });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        for (const block of decoder.decode(value).split('\n\n')) {
          const [, event, data] = block.match(/event: (\w+)\ndata: (.*)/) ?? [];
          if (event) events.push(`${event} ${data}`);
        }
      }
    } catch {
      /** aborted */
    }
  })();
  const waitFor = async (pattern: RegExp) => {
    for (let i = 0; i < 100; i++) {
      const index = events.findIndex((event) => pattern.test(event));
      if (index !== -1) return events.splice(0, index + 1).at(-1);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`No event matching ${pattern}, got: ${events.join(', ')}`);
  };
  return { waitFor, close: () => controller.abort() };
}

test('watch: css injection, reload, refresh, one reload client with splitting', async () => {
  const watcher = await watch({
    input: ['src/{main,admin}.js', 'src/style.scss', 'src/tw.css'],
    outDir: 'dist/dev',
    plugins: [tailwindcss()],
    refresh: '**/*.php',
    esbuild: { logLevel: 'silent' },
  });
  try {
    assert.ok(watcher.reloadUrl);
    const chunk = readdirSync(join(dir, 'dist/dev')).find((file) => file.startsWith('chunk-'));
    assert.ok(chunk);
    for (const file of ['main.js', chunk]) assert.match(read(`dist/dev/${file}`), /__bundlerLiveReload/);

    const sse = await listen(watcher.reloadUrl);
    /** esbuild polls for changes */
    await new Promise((resolve) => setTimeout(resolve, 300));

    writeFiles({ 'src/_partial.scss': '.partial { display: grid; }\n' });
    /** Tailwind also scans the partial (finds `grid`): tw.css may get its own event first */
    await sse.waitFor(/^css \[.*"style\.css"/);

    writeFiles({ 'src/shared.js': 'export const shared = (name) => console.info(name);\n' });
    assert.equal(await sse.waitFor(/^reload/), 'reload ');

    writeFiles({ 'templates/index.php': '<div class="grid-cols-9"></div>\n' });
    assert.equal(await sse.waitFor(/^reload/), 'reload ');
    assert.match(read('dist/dev/tw.css'), /\.grid-cols-9/);
    sse.close();
  } finally {
    await watcher.stop();
  }
});

test('watch: fixing a broken sass partial rebuilds', async () => {
  writeFiles({ 'src/broken.scss': '@use "broken-partial";\n', 'src/_broken-partial.scss': '.broken { color: }\n' });
  const watcher = await watch({ input: 'src/broken.scss', outDir: 'dist/broken', esbuild: { logLevel: 'silent' } });
  try {
    const sse = await listen(watcher.reloadUrl);
    await new Promise((resolve) => setTimeout(resolve, 300));
    writeFiles({ 'src/_broken-partial.scss': '.broken { color: red; }\n' });
    await sse.waitFor(/^css \["broken\.css"\]/);
    sse.close();
  } finally {
    await watcher.stop();
  }
});

test('watch: reloadPort with url, refresh despite build errors, stop ends reload streams', async () => {
  writeFiles({ 'src/refresh.js': 'console.log(1);\n', 'src/theme.json': '{}' });
  const reloadPort = await getClosedPort();
  const log = mock.method(console, 'log', () => {});
  const watcher = await watch({
    input: 'src/refresh.js',
    outDir: 'dist/refresh',
    url: 'https://example.test',
    reloadPort,
    refresh: ['*.php', 'src/theme.json', 'missing/**'],
    esbuild: { logLevel: 'silent' },
  });
  log.mock.restore();
  let sse;
  try {
    assert.equal(watcher.reloadUrl, `https://example.test:${reloadPort}`);
    sse = await listen(`http://localhost:${reloadPort}`);
    writeFiles({ 'src/refresh.js': 'console.log(;\n' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    writeFiles({ 'page.php': '<?php' });
    assert.equal(await sse.waitFor(/^reload/), 'reload ');
    writeFiles({ 'src/theme.json': '{ "a": 1 }' });
    assert.equal(await sse.waitFor(/^reload/), 'reload ');
  } finally {
    await watcher.stop();
    sse?.close();
  }
});

test('watch: own log lines at the default log level', async () => {
  writeFiles({ 'src/log.js': 'console.log(1);\n', 'src/log.css': '.log { color: red; }\n', 'log/page.html': '' });
  const log = mock.method(console, 'log', () => {});
  const waitForLog = async (pattern: RegExp) => {
    for (let i = 0; i < 100; i++) {
      if (log.mock.calls.some((call) => pattern.test(String(call.arguments[0])))) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`No log line matching ${pattern}`);
  };
  const watcher = await watch({ input: ['src/log.js', 'src/log.css'], outDir: 'dist/log', refresh: 'log/*.html' });
  try {
    await waitForLog(/built in/);
    /** esbuild polls for changes */
    await new Promise((resolve) => setTimeout(resolve, 300));
    writeFiles({ 'src/log.css': '.log { color: blue; }\n' });
    await waitForLog(/log\.css .*css injected/);
    writeFiles({ 'src/log.js': 'console.log(2);\n' });
    await waitForLog(/log\.js .*\(reload\)/);
    writeFiles({ 'src/log.js': 'console.log(2 );\n' });
    await waitForLog(/no changes/);
    writeFiles({ 'log/page.html': '<p>' });
    await waitForLog(/page\.html .*\(reload\)/);
  } finally {
    await watcher.stop();
    log.mock.restore();
  }
});

test('watch: a failing start stops the servers already running', async () => {
  const reloadPort = await getClosedPort();
  let isStopped = false;
  const started = { name: 'started', devServer: async () => ({ stop: () => (isStopped = true) }) };
  await assert.rejects(
    watch({ input: 'src/lazy.js', outDir: 'dist/fail', reloadPort, plugins: [started, lanAccess()] }),
    /needs `url`/,
  );
  assert.ok(isStopped);
  const server = createServer();
  assert.equal(await listenOn(server, reloadPort), reloadPort, 'reload server closed');
  server.close();
});

test('copy(): folders, files and globs below their base', async () => {
  writeFiles({
    'static/logo.svg': '<svg/>',
    'static/sub/a.txt': 'a',
    'vendor-lib/lib.js': '1',
    'vendor-lib/plugins/p/p.js': '2',
    'vendor-lib/README.md': 'x',
  });
  await build({
    input: 'src/main.js',
    outDir: 'dist/copy',
    plugins: [
      copy([
        { src: 'static', dest: 'static' },
        { src: 'vendor-lib/**/*.js', dest: 'static/lib' },
        { src: 'static/logo.svg', dest: '.' },
      ]),
    ],
    esbuild: { logLevel: 'silent' },
  });
  for (const file of ['static/logo.svg', 'static/sub/a.txt', 'static/lib/lib.js', 'static/lib/plugins/p/p.js', 'logo.svg']) {
    assert.ok(existsSync(join(dir, 'dist/copy', file)), file);
  }
  assert.ok(!existsSync(join(dir, 'dist/copy/static/lib/README.md')));
  await assert.rejects(
    build({ input: 'src/main.js', outDir: 'dist/copy', plugins: [copy([{ src: 'nope/*', dest: '.' }])], esbuild: { logLevel: 'silent' } }),
    /nothing found for nope/,
  );
});

test('favicons(): icons, manifest, favicon.ico in another folder', async () => {
  writeFiles({
    'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="red"/></svg>',
  });
  await build({
    input: 'src/main.js',
    outDir: 'dist/fav',
    plugins: [favicons({ src: 'icon.svg', name: 'Test Site', shortName: 'TS', ico: 'public' })],
    esbuild: { logLevel: 'silent' },
  });
  assert.ok(existsSync(join(dir, 'dist/fav/favicons/apple-touch-icon-180x180.png')));
  assert.ok(existsSync(join(dir, 'public/favicon.ico')));
  assert.equal(JSON.parse(read('dist/fav/favicons/manifest.webmanifest')).short_name, 'TS');
  await assert.rejects(
    build({
      input: 'src/main.js',
      outDir: 'dist/fav',
      plugins: [favicons({ src: 'missing.svg', name: 'Test Site' })],
      esbuild: { logLevel: 'silent' },
    }),
    /missing\.svg/,
  );
});

test('copy() and favicons() write to the cwd without outdir', async () => {
  writeFiles({
    'static/logo.svg': '<svg/>',
    'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64"/></svg>',
  });
  const onEnd: Parameters<PluginBuild['onEnd']>[0][] = [];
  const fakeBuild = { initialOptions: {}, onEnd: (callback) => onEnd.push(callback) } as Partial<PluginBuild> as PluginBuild;
  await copy([{ src: 'static/logo.svg', dest: 'copied' }]).setup!(fakeBuild);
  assert.ok(existsSync(join(dir, 'copied/logo.svg')));
  await favicons({ src: 'icon.svg', name: 'Site', dest: 'fav-cwd' }).setup!(fakeBuild);
  const result = {} as BuildResult;
  await onEnd[0]!(result);
  assert.equal(JSON.parse(read('fav-cwd/manifest.webmanifest')).short_name, 'Site');
  /** rebuilds don't wait */
  await onEnd[0]!(result);
});

test('missing peer: install hint from lockfiles, else npm', async () => {
  const message = (install: string) => ({ message: `thing() needs not-installed-pkg. Install: ${install} not-installed-pkg` });
  await assert.rejects(importPeer('not-installed-pkg', 'thing()'), message('npm install -D'));
  for (const [lockfile, install] of [['yarn.lock', 'yarn add -D'], ['bun.lockb', 'bun add -d']] as const) {
    writeFiles({ [lockfile]: '' });
    await assert.rejects(importPeer('not-installed-pkg', 'thing()'), message(install));
    rmSync(join(dir, lockfile));
  }
});

test('missing peer: pnpm allows build scripts, other import errors pass through', async () => {
  writeFiles({ 'package.json': '{ "packageManager": "pnpm@12.0.0" }' });
  await assert.rejects(importPeer('not-installed-pkg', 'x', ['sass', 'favilib', 'not-installed-pkg']), {
    message: "x needs sass + favilib + not-installed-pkg. Install: pnpm add -D sass favilib not-installed-pkg --allow-build='!@parcel/watcher' --allow-build=sharp",
  });
  rmSync(join(dir, 'package.json'));
  await assert.rejects(importPeer('data:text/javascript,throw new Error("boom")', 'x'), /boom/);
});

test('lanAccess(): needs a valid url, next free port, detected LAN IP, 502 if the target is down', async () => {
  const plugin = lanAccess({ proxyTarget: `http://localhost:${await getClosedPort()}`, port: 3200 });
  const devServer = (url?: string) => plugin.devServer!({ url, addReloadClient: () => {} });
  await assert.rejects(devServer(), /needs `url`/);
  await assert.rejects(devServer('not a url'), /Invalid url: not a url/);

  const blockers = Array.from({ length: 20 }, () => createServer());
  await listenOn(blockers[0]!, 3200);
  const log = mock.method(console, 'log', () => {});
  const warn = mock.method(console, 'warn', () => {});
  try {
    const proxy = await devServer('https://example.test');
    assert.match(String(warn.mock.calls[0]?.arguments[0]), /Port 3200 is taken, using 3201/);
    const response = await fetch('http://localhost:3201');
    assert.equal(response.status, 502);
    assert.match(await response.text(), /not reachable/);
    proxy.stop();

    /** no LAN IP detected: placeholder, no QR code */
    mock.method(os, 'networkInterfaces', () => ({}));
    syncBuiltinESMExports();
    const offline = await devServer('https://example.test');
    assert.ok(log.mock.calls.some((call) => String(call.arguments[0]).includes('<lan-ip>')));
    offline.stop();

    for (const [i, blocker] of blockers.entries()) if (i) await listenOn(blocker, 3200 + i);
    await assert.rejects(devServer('https://example.test'), /No free port in 3200–3219/);
    await assert.rejects(lanAccess({ port: 70000 }).devServer!({ url: 'https://example.test', addReloadClient: () => {} }), RangeError);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    for (const blocker of blockers) blocker.close();
  }
});

test('lanAccess(): x-forwarded-proto follows the site URL', async () => {
  const upstream = createServer((req, res) => res.end(String(req.headers['x-forwarded-proto'])));
  await new Promise((resolve) => upstream.listen(0, () => resolve(undefined)));
  const proxyTarget = `http://localhost:${(upstream.address() as AddressInfo).port}`;
  mock.method(console, 'log', () => {});
  try {
    const proxy = await lanAccess({ proxyTarget, port: 3300 }).devServer!({ url: 'http://example.test', addReloadClient: () => {} });
    assert.equal(await (await fetch('http://localhost:3300')).text(), 'http');
    proxy.stop();
  } finally {
    mock.restoreAll();
    upstream.close();
  }
});

test("missing peer: install hint for the project's package manager", async () => {
  writeFiles({ 'package.json': '{ "packageManager": "pnpm@12.0.0" }' });
  await assert.rejects(importPeer('not-installed-pkg', 'thing()'), {
    message: 'thing() needs not-installed-pkg. Install: pnpm add -D not-installed-pkg',
  });
  rmSync(join(dir, 'package.json'));
});

test('lanAccess(): proxies the site, rewrites site URLs, serves the reload stream', async () => {
  /** fake site behind the proxy */
  const upstream = createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'https://example.test/target' });
      return res.end();
    }
    if (req.url === '/api') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ url: 'https://example.test/x', host: req.headers.host }));
    }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'self'",
      'set-cookie': 'session=1; Secure; HttpOnly',
    });
    res.end(
      '<a href="https://example.test/page">x</a><script src="https://example.test:35729/keep"></script>' +
      '<script>const url = "https:\\/\\/example.test\\/escaped";</script>' +
      `<i>${String(req.headers['x-forwarded-proto'])}</i>`,
    );
  });
  await new Promise((resolve) => upstream.listen(0, () => resolve(undefined)));
  const upstreamPort = (upstream.address() as AddressInfo).port;

  const watcher = await watch({
    input: 'src/main.js',
    outDir: 'dist/lan',
    url: 'https://example.test',
    esbuild: { logLevel: 'silent' },
    plugins: [lanAccess({ proxyTarget: `http://localhost:${upstreamPort}`, port: 3100, lanIp: '10.0.0.2' })],
  });
  try {
    const proxy = 'http://localhost:3100';
    const html = await fetch(proxy);
    const body = await html.text();
    assert.match(body, /href="http:\/\/localhost:3100\/page"/);
    assert.match(body, /https:\/\/example\.test:35729\/keep/, 'URLs with a port stay');
    assert.match(body, /<i>https<\/i>/);
    assert.match(body, /"http:\\\/\\\/localhost:3100\\\/escaped"/, 'JSON-escaped URLs');
    assert.equal(html.headers.get('content-security-policy'), null);
    assert.doesNotMatch(html.headers.get('set-cookie') ?? '', /secure/i);

    const json = await (await fetch(`${proxy}/api`)).json();
    assert.deepEqual(json, { url: 'http://localhost:3100/x', host: 'example.test' });

    /** HTTP/1.0 without a Host header: URLs point to localhost:<port> */
    const raw = await new Promise<string>((resolve) => {
      let response = '';
      const socket: Socket = connect(3100, 'localhost', () => socket.write('GET /api HTTP/1.0\r\n\r\n'));
      socket.on('data', (chunk) => (response += chunk)).on('end', () => resolve(response));
    });
    assert.match(raw, /"url":"http:\/\/localhost:3100\/x"/);
    assert.doesNotMatch(raw, /keep-alive/i, "the site's connection headers aren't forwarded");

    const redirect = await fetch(`${proxy}/redirect`, { redirect: 'manual' });
    assert.equal(redirect.headers.get('location'), 'http://localhost:3100/target');

    /** the client connects same-origin when proxied */
    assert.match(read('dist/lan/main.js'), /"example\.test","\/__bundler\/reload"/);
    const sse = await listen(`${proxy}/__bundler/reload`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    writeFiles({ 'src/shared.js': 'export const shared = (name) => console.warn(name);\n' });
    assert.equal(await sse.waitFor(/^reload/), 'reload ');
    sse.close();
  } finally {
    await watcher.stop();
    upstream.close();
  }
});

/**
 * Run the CLI in the fixture
 */
function cli(args: string[], env: NodeJS.ProcessEnv = {}) {
  /** detached: own process group, so tests can send Ctrl+C like a terminal does */
  return spawn(process.execPath, [join(root, 'src/cli.ts'), ...args], { cwd: dir, env: { ...process.env, ...env }, detached: true });
}

async function getCliResult(...args: string[]) {
  const child = cli(args);
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const [code] = await once(child, 'exit');
  return { code, output };
}

test('cli: help, usage errors, build', async () => {
  const help = await getCliResult('-h');
  assert.equal(help.code, 0);
  assert.match(help.output, /^Usage: bundler/);
  for (const args of [['--nope'], ['nope']]) {
    const { code, output } = await getCliResult(...args);
    assert.equal(code, 1);
    assert.match(output, /Usage: bundler/);
  }
  assert.deepEqual(await getCliResult('build', '-c', 'missing.ts'), { code: 1, output: 'No config file found (missing.ts)\n' });

  writeFiles({ 'throws.config.ts': "export default () => { throw 'plain string'; };\n" });
  assert.deepEqual(await getCliResult('build', '-c', 'throws.config.ts'), { code: 1, output: 'plain string\n' });

  writeFiles({ 'cli.config.ts': "export default { input: 'src/lazy.js', outDir: 'dist/cli', esbuild: { logLevel: 'silent' } };\n" });
  assert.equal((await getCliResult('build', '-c', 'cli.config.ts')).code, 0);
  assert.ok(existsSync(join(dir, 'dist/cli/lazy.js')));
});

test('cli: dev builds for production on exit, exits 1 if that fails', async () => {
  const config =
    "export default ({ mode }) => {\n  if (mode === 'production' && process.env.BUNDLER_TEST_FAIL === 'throw') throw new Error('fail');\n" +
    "  if (mode === 'production' && process.env.BUNDLER_TEST_FAIL === 'kill') process.kill(process.pid, 'SIGKILL');\n" +
    "  return { input: 'src/lazy.js', outDir: 'dist/cli-dev', esbuild: { logLevel: 'silent' } };\n};\n";
  /** default config file for the passing run, to cover both ways of finding the config */
  writeFiles({ 'bundler.config.ts': config, 'dev.config.ts': config });
  for (const [fail, args, expected] of [['', [], 0], ['throw', ['-c', 'dev.config.ts'], 1], ['kill', ['-c', 'dev.config.ts'], 1]] as const) {
    rmSync(join(dir, 'dist/cli-dev'), { recursive: true, force: true });
    const child = cli([...args], { BUNDLER_TEST_FAIL: fail });
    for (let i = 0; !existsSync(join(dir, 'dist/cli-dev/lazy.js')); i++) {
      assert.ok(i < 100, 'no dev build');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    /** signal handlers are registered right after the first build */
    await new Promise((resolve) => setTimeout(resolve, 300));
    /** Ctrl+C: the whole process group, esbuild's service included */
    process.kill(-child.pid!, 'SIGINT');
    const [code] = await once(child, 'exit');
    assert.equal(code, expected);
    if (!fail) assert.doesNotMatch(read('dist/cli-dev/lazy.js'), /__bundlerLiveReload/);
  }
  rmSync(join(dir, 'bundler.config.ts'));
});
