# @hirasso/esbuild-bundler

[![Latest Version on npm](https://img.shields.io/npm/v/@hirasso/esbuild-bundler.svg?color=3ef09d)](https://www.npmjs.com/package/@hirasso/esbuild-bundler)
[![Test Status](https://img.shields.io/github/actions/workflow/status/hirasso/esbuild-bundler/tests.yml?label=tests&color=3ef09d)](https://github.com/hirasso/esbuild-bundler/actions/workflows/tests.yml)
[![Test Coverage](https://img.shields.io/badge/coverage-100%25-3ef09d)](https://github.com/hirasso/esbuild-bundler/actions/workflows/tests.yml)

"No BS" bundler for sites whose HTML comes from a server. fixed-name bundles, live reload with CSS injection, LAN proxy for phones

## Features

- Familiar API leaning on Vite
- Live reload with CSS injection
- `http`/`https`-unaware ("just works")
- No "is the dev server running?" dance, like with Vite
- No difference between dev and prod builds, except optimizations
- No need to pass in certificates manually
- Optional LAN access
- Fixed-name bundles (`main.ts` produces `main.js`, without hash in the filename). Append a version query string yourself for cache busting, e.g. `main.js?v={{filemtime}}`
- Bundled first-party [plugins](#plugins)

## Install

```sh
pnpm add -D @hirasso/esbuild-bundler --allow-build=esbuild
```

`--allow-build` saves pnpm's build script decision to `pnpm-workspace.yaml`, else pnpm stops and asks.

Node: see `engines` in `package.json`. Targets come from the project's browserslist config.

Optional features need their own packages. Missing ones stop the build with the exact install command:

| Feature | Packages |
| --- | --- |
| `.scss` files (automatic) | `sass` (pnpm: add `--allow-build='!@parcel/watcher'`, unused) |
| `tailwindcss()` | `tailwindcss @tailwindcss/postcss` |
| `favicons()` | `favilib` (pnpm: add `--allow-build=sharp`) |

## Usage

```sh
bundler          # watch mode with live reload; production build on exit (Ctrl+C)
bundler build    # build once, minified
bundler --config path/to/bundler.config.ts
```

Config: `bundler.config.ts` in the cwd (`bundler.config.mts` if your `package.json` has no `"type": "module"`). Node only strips types: use `import type` for types and no enums or namespaces. `.env`, `.env.local`, `.env.[mode]` and `.env.[mode].local` in the cwd are loaded into `process.env` first, like in Vite: later files win, variables already set win over all.

```js
import { defineConfig, tailwindcss } from '@hirasso/esbuild-bundler';

export default defineConfig({
  input: ['resources/js/*.ts', 'resources/css/[!_]*.css'],
  outDir: 'assets/dist',
  plugins: [tailwindcss()],
});
```

`defineConfig` also takes a function: `({ command, mode }) => config` (`command`: `serve` | `build`, `mode`: `development` | `production`).

## Options

| Option | Default | |
| --- | --- | --- |
| `input` | | entry files or glob patterns |
| `outDir` | | output folder, flat: file names = entry names (no hashes, no subfolders) |
| `emptyOutDir` | `true` | wipe `outDir` first. Never outside the project |
| `format` | `'esm'` | `'iife'` for classic scripts (older sites) |
| `splitting` | on for `esm` | shared + dynamic-import chunks (`[name]-[hash].js`) |
| `refresh` | | globs that reload the browser on change, e.g. `'**/*.php'` (`node_modules`, `vendor`, `outDir` ignored) |
| `url` | | site URL: printed on start, proxied by `lanAccess()` |
| `reloadPort` | random | live reload server port. With `url`, the page connects to `<url protocol + host>:<reloadPort>` |
| `plugins` | | `tailwindcss()`, `lanAccess()`, `copy()`, `favicons()`, esbuild plugins. Falsy values are skipped, arrays flattened: `[isProduction && favicons(…)]` |
| `esbuild` | | extra esbuild options, merged last (`loader` and `define` are merged) |

Bundled code gets `process.env.NODE_ENV` and `import.meta.env.MODE`, `.DEV`, `.PROD`, like in Vite.

`esm` output is loaded as a module: `<script type="module">`, in WordPress `wp_enqueue_script_module()`.

Dev builds connect to the live reload server via a banner script. Only stylesheets changed → CSS is injected, else the page reloads.

## Plugins

### `tailwindcss()`

Tailwind v4 via `@tailwindcss/postcss`, before postcss-preset-env. `@source` templates are watched: new classes rebuild the CSS, also in new files.

### `lanAccess(options)`

Makes the site (`url`) reachable from phones and other devices on the LAN in watch mode, via a small proxy (with a QR code). Site URLs in responses and redirects point to the proxy, `secure` is stripped from cookies, CSP headers are dropped. Live reload works through the proxy too.

| Option | Default | |
| --- | --- | --- |
| `proxyTarget` | `http://localhost` | plain-http server for `url` (Herd: `http://localhost:60`) |
| `port` | `3000` | next free one if taken |
| `lanIp` | detected | host LAN IP for the phone URL (wrong inside containers: pass it in) |
| `publicPort` | | host port mapped to `port`, for the printed URLs (Docker) |

### `copy(targets)`

Copies files into `outDir`, once per run (after `emptyOutDir`; not on changes in watch mode). Symlinks are followed (pnpm).

```js
copy([
  /** a folder: its contents */
  { src: 'resources/static', dest: 'static' },
  /** a glob: paths below its static part are kept, here `static/lazysizes/plugins/…` */
  { src: 'node_modules/lazysizes/**/*.js', dest: 'static/lazysizes' },
  /** a file */
  { src: 'resources/robots.txt', dest: '.' },
]);
```

`src`: folder, file or glob. `dest`: folder in `outDir`. A `src` without matches stops the build.

### `favicons(options)`

Favicons and a webmanifest via [favilib](https://github.com/withpwa/favilib), once per run.

```js
favicons({
  src: process.env.APP_ICON,
  name: process.env.APP_NAME,
  shortName: process.env.APP_NAME_SHORT,
  ico: 'web',
});
```

| Option | Default | |
| --- | --- | --- |
| `src` | | source image, e.g. an svg |
| `name` | | app name in the webmanifest |
| `shortName` | `name` | |
| `dest` | `favicons` | folder in `outDir` |
| `ico` | | another folder for `favicon.ico`, e.g. the web root |
| `favilib` | | more favilib options (`themes`, `background`, `icons`, …) |

### Your own

Plain esbuild plugins. `setup` runs once per run, so one-off steps go there; `onStart`/`onEnd` run on every rebuild.

```js
import { writeFileSync } from 'node:fs';

/** @type {import('esbuild').Plugin} */
const buildInfo = {
  name: 'build-info',
  setup() {
    writeFileSync('assets/dist/build.txt', new Date().toISOString());
  },
};

export default defineConfig({ /* … */ plugins: [buildInfo] });
```

Bundler hooks, besides `setup`: `postcss()` returns postcss plugins (run before postcss-preset-env), `devServer({ url, addReloadClient })` starts a server in watch mode, e.g. a proxy (returns `{ stop() }`). Pages it serves get live reload from `/__bundler/reload`: route that to `addReloadClient(req, res)`.

## Example configs

### WordPress theme in DDEV, with LAN access

```js
import { defineConfig, tailwindcss, lanAccess } from '@hirasso/esbuild-bundler';

export default defineConfig({
  input: ['resources/js/*.ts', 'resources/css/[!_]*.css'],
  outDir: 'web/app/themes/site/assets/dist',
  refresh: ['web/app/themes/site/**/*.php'],
  url: process.env.DDEV_PRIMARY_URL,
  plugins: [
    tailwindcss(),
    lanAccess({
      /** passed in by `just watch`: the container sees neither */
      lanIp: process.env.LAN_IP,
      publicPort: Number(process.env.PUBLIC_PORT) || undefined,
    }),
  ],
});
```

### Older WordPress theme, classic scripts

```js
export default defineConfig({
  input: ['resources/js/*.js', 'resources/css/[!_]*.scss'],
  outDir: 'web/app/themes/site/assets/dist',
  format: 'iife',
  refresh: ['web/app/themes/site/**/*.php'],
});
```

### WordPress plugin in DDEV, live reload only

The page connects to `https://<project>.ddev.site:35729`: expose the port via `web_extra_exposed_ports` in `.ddev/config.yaml`.

```js
export default defineConfig({
  input: 'assets-src/*.{js,scss}',
  outDir: 'assets/dist',
  refresh: '**/*.php',
  url: process.env.DDEV_PRIMARY_URL,
  reloadPort: process.env.DDEV_PRIMARY_URL ? 35729 : undefined,
});
```

### Herd

```js
export default defineConfig({
  input: 'resources/js/app.ts',
  outDir: 'public/build',
  refresh: 'resources/views/**/*.php',
  url: 'https://my-site.test',
  plugins: [lanAccess({ proxyTarget: 'http://localhost:60' })],
});
```

## Development

```sh
pnpm test       # node:test, fixture in tmp/. Fails below 100% coverage (lines, branches, functions; browser-only code: `node:coverage disable`)
pnpm typecheck
pnpm lint       # oxlint + ESLint Stylistic (--fix: lint:fix), on commit via lefthook (once: pnpm exec lefthook install)
pnpm fallow     # dead code, duplication, complexity (https://fallow.tools)
pnpm demo       # watch mode on demo/, to see the CLI output (demo/README.md)
```
