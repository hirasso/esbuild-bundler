# @hirasso/esbuild-bundler

## 0.1.4

### Patch Changes

- adb958a: Breaking: config closer to Vite. `tailwind()` → `tailwindcss()`, `entries` → `input`. Also new: `({ command, mode })` in the config function, falsy and nested `plugins` (`[isProduction && favicons(…)]`), `import.meta.env.MODE`/`DEV`/`PROD` in bundled code, `.env.local`, `.env.[mode]` and `.env.[mode].local` next to `.env`

## 0.1.3

### Patch Changes

- 371d68c: Watch output: `⚡ Watching <url>` and `🤳 LAN Access <url>` as aligned columns, no blank line between

## 0.1.2

### Patch Changes

- 3efe461: `lanAccess()`: derive `X-Forwarded-Proto` from the site URL instead of always sending `https`
- 6addfa3: `lanAccess()`: drop the redundant `local` URL from the watch output (the site URL already works on the host), show the LAN URL unindented as `🤳 LAN access: <url>`; site and LAN URL both cyan
- 8326051: Optimize performance: `refresh` watches only the glob bases and never descends into `node_modules`, `vendor`, `.git` or `outDir` (Linux/DDEV start 12s → 2s); `favicons()` generates in parallel with the first build
- 9443700: Config files must be `.ts` or `.mts` (default: `bundler.config.ts` or `bundler.config.mts`, also for `--config`). TypeScript syntax Node can't strip (enums, namespaces) gets an explanatory error
- 86c58a4: Tidier watch output: spaced-out LAN block and QR code, own log lines (time, changed files, duration, css injected/reload) instead of esbuild's `[watch]` lines, "Production build" label on exit (replaces the `^C` echo)

## 0.1.1

### Patch Changes

- 2af2dbb: `bundler` (dev mode): Ctrl+C runs the production build again instead of exiting 1. The build now runs in a fresh process, since Ctrl+C also kills esbuild's service
- 96f565f: `watch()`: on Linux, styles changed while loading are reloaded again (file times lag the system clock there)
- 54e4db1: `lanAccess()`: don't forward connection headers (`Connection`, `Keep-Alive`, …) between browser and site. `watch()`: a failed start stops the servers already running

## 0.1.0

### Minor Changes

- 9a580b7: Initial release
