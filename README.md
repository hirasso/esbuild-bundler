# @hirasso/bundler

esbuild for sites whose HTML comes from a server (WordPress, Laravel, Kirby, Craft, …): fixed-name bundles, live reload with CSS injection, Browsersync proxy for phones. No dev server.

## Install

```sh
pnpm add -D @hirasso/bundler
```

Requirements: see `engines` in `package.json`. Targets come from the project's browserslist config.

Optional features need their own packages. Missing ones stop the build with the exact install command:

| Feature | Packages |
| --- | --- |
| `.scss` files (automatic) | `sass` |
| `tailwind()` | `tailwindcss @tailwindcss/postcss` |
| `browserSync()` | `browser-sync uqr` |

pnpm asks once to approve build scripts: `pnpm approve-builds esbuild '!@parcel/watcher'` (`@parcel/watcher` comes with sass, unused).

## Usage

```sh
bundler          # watch mode with live reload; production build on exit (Ctrl+C)
bundler build    # build once, minified
bundler --config path/to/build.config.mjs
```

Config: `build.config.ts`, `build.config.mjs` or `build.config.js` in the cwd.

```js
import { defineConfig, tailwind } from '@hirasso/bundler';

export default defineConfig({
  entries: ['resources/js/*.ts', 'resources/css/[!_]*.css'],
  outDir: 'assets/dist',
  plugins: [tailwind()],
});
```

`defineConfig` also takes a function: `({ mode }) => config` (`mode`: `development` | `production`).

## Options

| Option | Default | |
| --- | --- | --- |
| `entries` | | entry files or glob patterns |
| `outDir` | | output folder, file names = entry names (no hashes) |
| `emptyOutDir` | `true` | wipe `outDir` first. Never outside the project |
| `format` | `'esm'` | `'iife'` for classic scripts (older sites) |
| `splitting` | on for `esm` | shared + dynamic-import chunks (`[name]-[hash].js`) |
| `refresh` | | globs that reload the browser on change, e.g. `'**/*.php'` (`node_modules`, `vendor`, `outDir` ignored) |
| `url` | | site URL: printed on start, proxied by `browserSync()` |
| `reloadPort` | random | live reload server port. With `url`, the page connects to `<url protocol + host>:<reloadPort>` |
| `plugins` | | `tailwind()`, `browserSync()`, esbuild plugins |
| `esbuild` | | extra esbuild options, merged last (`loader` and `define` are merged) |

`esm` output is loaded as a module: `<script type="module">`, in WordPress `wp_enqueue_script_module()`.

Dev builds connect to the live reload server via a banner script, unless `browserSync()` is used (it injects its own client). Only stylesheets changed → CSS is injected, else the page reloads.

## Plugins

### `tailwind()`

Tailwind v4 via `@tailwindcss/postcss`, before postcss-preset-env. `@source` templates are watched: new classes rebuild the CSS, also in new files.

### `browserSync(options)`

Proxies `url` in watch mode, on localhost and the LAN (with a QR code for phones).

| Option | Default | |
| --- | --- | --- |
| `proxyTarget` | `http://localhost` | plain-http server for `url` (Herd: `http://localhost:60`) |
| `port` | `3000` | next free one if taken |
| `lanIp` | detected | host LAN IP for the phone URL (wrong inside containers: pass it in) |
| `publicPort` | | host port mapped to `port`, for the printed URLs (Docker) |

### Your own

Plain esbuild plugins. `setup` runs once per run, so one-off steps go there; `onStart`/`onEnd` run on every rebuild.

```js
import { cpSync } from 'node:fs';

/** @type {import('esbuild').Plugin} */
const copyStatic = {
  name: 'copy-static',
  setup() {
    cpSync('resources/static', 'assets/static', { recursive: true });
  },
};

export default defineConfig({ /* … */ plugins: [copyStatic] });
```

Bundler hooks, besides `setup`: `postcss()` returns postcss plugins (run before postcss-preset-env), `devServer({ url })` replaces the live reload server (returns `{ reload(cssFiles?), stop() }`).

## Example configs

### WordPress theme in DDEV, with Browsersync

```js
import { defineConfig, tailwind, browserSync } from '@hirasso/bundler';

export default defineConfig({
  entries: ['resources/js/*.ts', 'resources/css/[!_]*.css'],
  outDir: 'web/app/themes/site/assets/dist',
  refresh: ['web/app/themes/site/**/*.php'],
  url: process.env.DDEV_PRIMARY_URL,
  plugins: [
    tailwind(),
    browserSync({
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
  entries: ['resources/js/*.js', 'resources/css/[!_]*.scss'],
  outDir: 'web/app/themes/site/assets/dist',
  format: 'iife',
  refresh: ['web/app/themes/site/**/*.php'],
});
```

### WordPress plugin in DDEV, live reload only

The page connects to `https://<project>.ddev.site:35729`: expose the port via `web_extra_exposed_ports` in `.ddev/config.yaml`.

```js
export default defineConfig({
  entries: 'assets-src/*.{js,scss}',
  outDir: 'assets/dist',
  refresh: '**/*.php',
  url: process.env.DDEV_PRIMARY_URL,
  reloadPort: process.env.DDEV_PRIMARY_URL ? 35729 : undefined,
});
```

### Herd

```js
export default defineConfig({
  entries: 'resources/js/app.ts',
  outDir: 'public/build',
  refresh: 'resources/views/**/*.php',
  url: 'https://my-site.test',
  plugins: [browserSync({ proxyTarget: 'http://localhost:60' })],
});
```

## Development

```sh
pnpm test       # node:test, fixture in tmp/
pnpm typecheck
```

Plan and open points: `docs/issues/config-file/issue.md`
