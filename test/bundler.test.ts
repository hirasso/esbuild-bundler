import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { build, copy, favicons, lanAccess, loadConfig, tailwind, watch } from '../src/index.ts';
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

test('loads a config file, function form gets the mode', async () => {
  writeFiles({
    'bundler.config.mjs': "export default ({ mode }) => ({ entries: 'src/main.js', outDir: mode });\n",
  });
  assert.equal((await loadConfig('production')).outDir, 'production');
  rmSync(join(dir, 'bundler.config.mjs'));
});

test('loads .env, set variables win', async () => {
  writeFiles({
    '.env': 'BUNDLER_TEST_A=file\nBUNDLER_TEST_B=file\n',
    'env.config.mjs': "export default { entries: 'src/main.js', outDir: process.env.BUNDLER_TEST_A + process.env.BUNDLER_TEST_B };\n",
  });
  process.env.BUNDLER_TEST_A = 'env-';
  assert.equal((await loadConfig('production', 'env.config.mjs')).outDir, 'env-file');
  delete process.env.BUNDLER_TEST_A;
  delete process.env.BUNDLER_TEST_B;
  rmSync(join(dir, '.env'));
  rmSync(join(dir, 'env.config.mjs'));
});

test('loads a .ts config file', async () => {
  writeFiles({
    'bundler.config.ts': "const outDir: string = 'out';\nexport default { entries: 'src/main.js', outDir };\n",
  });
  assert.equal((await loadConfig('development')).outDir, 'out');
  rmSync(join(dir, 'bundler.config.ts'));
});

test('builds iife bundles and styles', async () => {
  await build({
    entries: ['src/main.js', 'src/style.scss', 'src/plain.css'],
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
  await assert.rejects(build({ entries: 'src/main.js', outDir: 'dist/x', format: 'iife', splitting: true }), /format: "esm"/);
});

test('defaults to esm + splitting, chunks named [name]-[hash]', async () => {
  await build({ entries: 'src/{main,admin}.js', outDir: 'dist/esm', esbuild: { logLevel: 'silent' } });
  assert.match(read('dist/esm/main.js'), /^import/);
  const files = readdirSync(join(dir, 'dist/esm'));
  assert.ok(files.includes('main.js') && files.includes('admin.js'));
  assert.ok(files.some((file) => /^lazy-[A-Z0-9]+\.js$/.test(file)), files.join());
  assert.ok(files.some((file) => /^chunk-[A-Z0-9]+\.js$/.test(file)), files.join());
});

test('tailwind scans @source templates', async () => {
  await build({ entries: 'src/tw.css', outDir: 'dist/tw', plugins: [tailwind()], esbuild: { logLevel: 'silent' } });
  assert.match(read('dist/tw/tw.css'), /\.grid-cols-7/);
});

test('flat output for entries from different folders', async () => {
  writeFiles({ 'resources/js/front.js': 'console.log(1);\n', 'resources/css/front.css': '.a { color: red; }\n' });
  await build({ entries: 'resources/{js,css}/*', outDir: 'dist/flat', esbuild: { logLevel: 'silent' } });
  assert.deepEqual(readdirSync(join(dir, 'dist/flat')).sort(), ['front.css', 'front.js']);
});

test('emptyOutDir', async () => {
  writeFiles({ 'dist/keep/foreign.txt': 'x' });
  await build({ entries: 'src/main.js', outDir: 'dist/keep', emptyOutDir: false, esbuild: { logLevel: 'silent' } });
  assert.ok(existsSync(join(dir, 'dist/keep/foreign.txt')));
  await build({ entries: 'src/main.js', outDir: 'dist/keep', esbuild: { logLevel: 'silent' } });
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
    entries: ['src/{main,admin}.js', 'src/style.scss', 'src/tw.css'],
    outDir: 'dist/dev',
    plugins: [tailwind()],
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
  const watcher = await watch({ entries: 'src/broken.scss', outDir: 'dist/broken', esbuild: { logLevel: 'silent' } });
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

test('copy(): folders, files and globs below their base', async () => {
  writeFiles({
    'static/logo.svg': '<svg/>',
    'static/sub/a.txt': 'a',
    'vendor-lib/lib.js': '1',
    'vendor-lib/plugins/p/p.js': '2',
    'vendor-lib/README.md': 'x',
  });
  await build({
    entries: 'src/main.js',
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
    build({ entries: 'src/main.js', outDir: 'dist/copy', plugins: [copy([{ src: 'nope/*', dest: '.' }])], esbuild: { logLevel: 'silent' } }),
    /nothing found for nope/,
  );
});

test('favicons(): icons, manifest, favicon.ico in another folder', async () => {
  writeFiles({
    'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="red"/></svg>',
  });
  await build({
    entries: 'src/main.js',
    outDir: 'dist/fav',
    plugins: [favicons({ src: 'icon.svg', name: 'Test Site', shortName: 'TS', ico: 'public' })],
    esbuild: { logLevel: 'silent' },
  });
  assert.ok(existsSync(join(dir, 'dist/fav/favicons/apple-touch-icon-180x180.png')));
  assert.ok(existsSync(join(dir, 'public/favicon.ico')));
  assert.equal(JSON.parse(read('dist/fav/favicons/manifest.webmanifest')).short_name, 'TS');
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
      `<i>${String(req.headers['x-forwarded-proto'])}</i>`,
    );
  });
  await new Promise((resolve) => upstream.listen(0, () => resolve(undefined)));
  const upstreamPort = (upstream.address() as AddressInfo).port;

  const watcher = await watch({
    entries: 'src/main.js',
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
    assert.equal(html.headers.get('content-security-policy'), null);
    assert.doesNotMatch(html.headers.get('set-cookie') ?? '', /secure/i);

    const json = await (await fetch(`${proxy}/api`)).json();
    assert.deepEqual(json, { url: 'http://localhost:3100/x', host: 'example.test' });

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
