# From build script to configurable bundler

Status: in-progress
Priority: normal

`build.mjs` is a copy of the build script of the `migrate-to-esbuild` skill (`~/Repos/global-agents-config/skills/migrate-to-esbuild/build.mjs`). There it's copied into every project and never edited, options come as CLI args. Goal: an npm package (`@hirasso/esbuild-bundler`) configured via a config file, for any site whose HTML comes from a server (WordPress, Laravel, Kirby, Craft, …): fixed-name bundles, live reload with CSS injection, no dev server.

Reference project: architektur-fhnw.ch (Vite today, switch planned: `docs/issues/switch-to-esbuild/issue.md` there; gap list + spike: `docs/issues/closed/esbuild-vs-vite/issue.md`). Once it works there, it's the blueprint for `migrate-to-esbuild`. Other users of the script: textezurkunst.de (current), objektkleina.com (one version behind).

## Config

- `build.config.mjs` (maybe `.ts`), shape familiar to Vite users: `export default defineConfig({ … })`
- Every project need is an option; no decision has to carry through every project
- Option candidates:
  - entries, `outDir`
  - `format`: `iife` (default) or `esm` (+ `splitting`, chunk names `[name]-[hash]`)
  - Tailwind v4
  - `refresh`: paths to watch → full browser reload (name from laravel-vite-plugin), e.g. `['**/*.php']`
  - `url`: site URL (printed at start, proxied by Browsersync)
  - Browsersync: proxy target, port, LAN IP, public port (today's CLI args)
  - reload server port
  - `plugins`: project build steps (in the reference project: favicons via favilib, static copies, env validation). No separate prebuild script

## Remove

- `module.hot` define: Parcel migration shim (`module is not defined` otherwise). The skill should delete `module.hot` code in themes instead
- WordPress/DDEV specifics, replaced by options:
  - PHP watch in `dirname(dirname(outDir))` (assumes `<theme>/assets/dist`) → `refresh`
  - `getWordPressHomeUrl()` (`wp eval`, only for printing) → `url`
  - `DDEV_PRIMARY_URL` → fixed reload port 35729 + https reload URL → `url` + reload port (config can read the env var itself)
- Guessing in general: wiping `outDir` on start must not delete other files (reference project: `assets/` also holds `favicons/`, `static/`)
- `sass` imported unconditionally, even without SCSS → lazy import

## Fix

- Live reload `banner` + `splitting`: esbuild writes the banner into every output file incl. shared chunks → several reload clients per page (double reloads). Guard it

## Tailwind v4 (spike-verified in the reference project)

- `@tailwindcss/postcss` in the styles plugin, before postcss-preset-env
- `@source` scans templates (PHP) that esbuild doesn't know: return Tailwind's postcss `dependency` messages as `watchFiles` and `dir-dependency` as `watchDirs`, then esbuild's watcher rebuilds on template changes, new files included
- Reload from esbuild's `onEnd` then, else a separate `refresh` watcher races the CSS rebuild
- No onLoad cache: every rebuild reprocesses all CSS, 85–130ms at that size, fine

## Decided

- Implemented: `src/index.ts`, CLI `src/cli.ts` (`bundler` = watch, `bundler build`), options in `README.md`, tests `test/bundler.test.ts`
- `emptyOutDir` like Vite (default true, never outside the project)
- `pnpm add -D @hirasso/esbuild-bundler` installs only what every project needs. `sass`, `tailwindcss` + `@tailwindcss/postcss`, optional peer deps, loaded on first use; missing → stop with the install command for the project's package manager. No auto-install (edits lockfiles mid-build, breaks frozen installs in CI)
- Tailwind and LAN access are built-in plugins (`tailwind()`, `lanAccess()`); sass kicks in on the first `.scss` file
- `lanAccess()` is our own `node:http` proxy instead of Browsersync (only needed for phones; Browsersync pulled ~100 packages and needed workarounds). Additive: the desktop keeps live reload on the real URL, proxied pages connect same-origin to `/__bundler/reload`. Not proxied: websockets
- Node >= 24
- `format: 'esm'` + `splitting` by default, `iife` for older sites
- No presets: example configs in `README.md`, configs read env vars themselves
- `plugins` are esbuild plugins (`setup` runs once → one-off steps like favicons) plus optional bundler hooks: `postcss()`, `devServer({ url, addReloadClient })`
- `refresh` change → rebuild (Tailwind may scan the file), then reload; no race with the CSS rebuild
- Watch stop → production build in-process (config re-resolved with `mode: 'production'`)

## Open

- Releases: changesets (`.changeset/`, `.github/workflows/version-or-publish.yml`), npm trusted publishing. 0.0.0 published by hand (`--access public`, plain `pnpm publish` ignores `.changeset/config.json`) for testing in architektur-fhnw.ch, repo private. Then add the trusted publisher on npmjs.com. 0.1.0 = merge the "[CI] Release" PR once it works there
- Before 0.1.0: make the repo public (else no provenance, repo link and issues 404 for others), move still-open points to GitHub issues, delete `docs/issues/` and its link at the end of the README's `## Development`
- Try it in architektur-fhnw.ch (`pnpm add -D link:~/Repos/esbuild-bundler` or `file:`), then update `migrate-to-esbuild`
