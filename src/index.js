// @ts-check

import * as esbuild from 'esbuild';
import postcss from 'postcss';
import postcssPresetEnv from 'postcss-preset-env';
import browserslist from 'browserslist';
import { resolveToEsbuildTarget } from 'esbuild-plugin-browserslist';
import http from 'node:http';
import { styleText } from 'node:util';
import { basename, dirname, isAbsolute, matchesGlob, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { existsSync, globSync, readFileSync, rmSync, watch as watchFs } from 'node:fs';
import { importPeer } from './peer.js';

import { reloadPath } from './lan.js';

export { lanAccess } from './lan.js';

/**
 * @typedef {'development' | 'production'} Mode
 * @typedef {import('./lan.js').LanAccessOptions} LanAccessOptions
 */

/**
 * A server started in watch mode, besides the live reload server
 * @typedef {object} DevServer
 * @property {() => void} stop
 */

/**
 * @typedef {object} DevServerEnv
 * @property {string} [url]
 * @property {(req: http.IncomingMessage, res: http.ServerResponse) => void} addReloadClient serve the live reload stream (pages it serves connect to `/__bundler/reload`)
 */

/**
 * An esbuild plugin (`setup` runs once per run), optionally with bundler hooks
 * @typedef {object} BundlerPlugin
 * @property {string} name
 * @property {(build: esbuild.PluginBuild) => void | Promise<void>} [setup]
 * @property {() => import('postcss').AcceptedPlugin[] | Promise<import('postcss').AcceptedPlugin[]>} [postcss] run before postcss-preset-env
 * @property {(env: DevServerEnv) => Promise<DevServer>} [devServer] a proxy for `url`
 */

/**
 * @typedef {object} UserConfig
 * @property {string | string[]} entries entry files or glob patterns, e.g. `resources/js/*.{js,ts}`
 * @property {string} outDir
 * @property {boolean} [emptyOutDir] wipe `outDir` before building (default true, only inside the project)
 * @property {'esm' | 'iife'} [format] default `esm`, `iife` for classic scripts
 * @property {boolean} [splitting] shared + dynamic-import chunks, default: on for `esm`
 * @property {string | string[]} [refresh] globs whose changes reload the browser, e.g. `**\/*.php`
 * @property {string} [url] site URL: printed on start, proxied by `lanAccess()`
 * @property {number} [reloadPort] live reload server port (default: random free one). With `url`: reached at `<url host>:<reloadPort>`
 * @property {BundlerPlugin[]} [plugins] `tailwind()`, `lanAccess()`, esbuild plugins (e.g. project build steps)
 * @property {esbuild.BuildOptions} [esbuild] extra esbuild options, merged last
 */

/**
 * @typedef {{ mode: Mode }} ConfigEnv
 * @typedef {UserConfig | ((env: ConfigEnv) => UserConfig | Promise<UserConfig>)} UserConfigExport
 */

/**
 * Type helper for `build.config.{mjs,ts}`
 * @template {UserConfigExport} T
 * @param {T} config
 * @returns {T}
 */
export function defineConfig(config) {
  return config;
}

export const configFiles = ['build.config.ts', 'build.config.mjs', 'build.config.js'];

/**
 * Load the config file (default: first of `configFiles` in the cwd) and resolve it for `mode`
 * @param {Mode} mode
 * @param {string} [file]
 * @returns {Promise<UserConfig>}
 */
export async function loadConfig(mode, file) {
  const path = file ? resolve(file) : configFiles.map((name) => resolve(name)).find((path) => existsSync(path));
  if (!path || !existsSync(path)) throw new Error(`No config file found (${file ?? configFiles.join(', ')})`);
  /** @type {{ default: UserConfigExport }} */
  const { default: config } = await import(pathToFileURL(path).href);
  return typeof config === 'function' ? config({ mode }) : config;
}

/**
 * Tailwind v4 via `@tailwindcss/postcss`. `@source` templates are watched: new classes rebuild the CSS
 * @returns {BundlerPlugin}
 */
export function tailwind() {
  return {
    name: 'bundler:tailwind',
    async postcss() {
      const packages = ['@tailwindcss/postcss', 'tailwindcss'];
      return [(await importPeer('@tailwindcss/postcss', 'tailwind()', packages)).default()];
    },
  };
}

/**
 * Compile .scss files with dart-sass (loaded on the first one), run the plugins' postcss plugins
 * and postcss-preset-env on them and on plain .css. url() is resolved relative to the entry file
 * @param {{ isProduction: boolean, plugins: BundlerPlugin[] }} options
 * @returns {esbuild.Plugin}
 */
function stylesPlugin({ isProduction, plugins }) {
  return {
    name: 'bundler:styles',
    async setup(build) {
      const processor = postcss([
        ...(await Promise.all(plugins.map((plugin) => plugin.postcss?.() ?? []))).flat(),
        postcssPresetEnv(),
      ]);

      /**
       * @param {string} css
       * @param {string} path
       * @param {import('postcss').ProcessOptions['map']} map
       * @param {string[]} [watchFiles]
       * @returns {Promise<esbuild.OnLoadResult>}
       */
      const process = async (css, path, map, watchFiles = []) => {
        const result = await processor.process(css, { from: path, to: path, map });
        /** Tailwind's `@source` files: esbuild then rebuilds on template changes, new files included */
        const watchDirs = [];
        for (const message of result.messages) {
          if (message.type === 'dependency') watchFiles.push(message.file);
          if (message.type === 'dir-dependency') watchDirs.push(message.dir);
        }
        return { contents: result.css, loader: 'css', resolveDir: dirname(path), watchFiles, watchDirs };
      };

      build.onLoad({ filter: /\.css$/ }, async (args) => {
        try {
          const map = isProduction ? false : { inline: true, sourcesContent: true };
          return await process(readFileSync(args.path, 'utf8'), args.path, map);
        } catch (error) {
          return { errors: [{ text: error instanceof Error ? error.message : String(error) }] };
        }
      });

      build.onLoad({ filter: /\.scss$/ }, async (args) => {
        try {
          /** @type {typeof import('sass')} */
          const sass = await importPeer('sass', '`.scss` files');
          const result = sass.compile(args.path, {
            loadPaths: ['node_modules'],
            sourceMap: !isProduction,
            sourceMapIncludeSources: true,
          });
          return await process(
            result.css,
            args.path,
            result.sourceMap ? { prev: result.sourceMap, inline: true } : false,
            result.loadedUrls.filter((url) => url.protocol === 'file:').map((url) => fileURLToPath(url)),
          );
        } catch (error) {
          return { errors: [{ text: error instanceof Error ? error.message : String(error) }] };
        }
      });
    },
  };
}

/**
 * Runs in the browser (injected as a banner in dev builds)
 * With `splitting` the banner lands in every chunk: one client per page only
 * @param {string} url
 * @param {string | undefined} siteHost set if a proxy serves the site: there, connect same-origin
 * @param {string} proxyPath
 */
function liveReloadClient(url, siteHost, proxyPath) {
  /** @type {Window & { __bundlerLiveReload?: boolean }} */
  const w = window;
  if (w.__bundlerLiveReload) return;
  w.__bundlerLiveReload = true;
  const events = new EventSource(siteHost && location.host !== siteHost ? proxyPath : url);
  events.addEventListener('reload', () => location.reload());
  events.addEventListener('css', (event) => {
    /** @type {string[]} */
    const files = JSON.parse(event.data);
    /** @type {NodeListOf<HTMLLinkElement>} */
    const links = document.querySelectorAll('link[rel="stylesheet"]');
    for (const link of links) {
      const url = new URL(link.href);
      if (!files.some((file) => url.pathname.endsWith(`/${file}`))) continue;
      url.searchParams.set('v', String(Date.now()));
      // swap after the new stylesheet has loaded to avoid a flash of unstyled content
      const clone = /** @type {HTMLLinkElement} */ (link.cloneNode());
      clone.href = url.href;
      clone.onload = () => link.remove();
      link.after(clone);
    }
  });
}

/**
 * Get the esbuild options for a config
 * @param {UserConfig} config
 * @param {Mode} mode
 * @param {esbuild.Plugin[]} [internalPlugins] appended after the user's plugins
 * @returns {esbuild.BuildOptions}
 */
export function getBuildOptions(config, mode, internalPlugins = []) {
  const isProduction = mode === 'production';
  const { format = 'esm', splitting = format === 'esm', esbuild: extra = {} } = config;
  if (splitting && format !== 'esm') throw new Error('`splitting` needs `format: "esm"`');
  const plugins = config.plugins ?? [];

  const entryPoints = [config.entries].flat().flatMap((pattern) => globSync(pattern));
  if (!entryPoints.length) throw new Error(`No entry files found for ${JSON.stringify(config.entries)}`);

  /** @type {esbuild.BuildOptions} */
  const options = {
    entryPoints,
    absWorkingDir: process.cwd(),
    outdir: config.outDir,
    bundle: true,
    format,
    splitting,
    chunkNames: '[name]-[hash]',
    target: ['es2020', ...resolveToEsbuildTarget(browserslist(), { printUnknownTargets: false })],
    minify: isProduction,
    sourcemap: !isProduction,
    resolveExtensions: ['.ts', '.js', '.mjs', '.json', '.scss', '.css'],
    loader: Object.fromEntries(
      ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.eot', '.ttf', '.woff', '.woff2'].map((ext) => [
        ext,
        /** @type {esbuild.Loader} */ ('file'),
      ]),
    ),
    assetNames: '[name].[hash]',
    define: { 'process.env.NODE_ENV': JSON.stringify(mode) },
    plugins: [
      stylesPlugin({ isProduction, plugins }),
      .../** @type {esbuild.Plugin[]} */ (plugins.filter((plugin) => plugin.setup)),
      ...internalPlugins,
    ],
    logLevel: 'info',
  };
  return {
    ...options,
    ...extra,
    loader: { ...options.loader, ...extra.loader },
    define: { ...options.define, ...extra.define },
    plugins: [...(options.plugins ?? []), ...(extra.plugins ?? [])],
  };
}

/**
 * Wipe `outDir` if `emptyOutDir` allows it (never the project root or anything outside it)
 * @param {UserConfig} config
 */
function emptyOutDir(config) {
  if (config.emptyOutDir === false) return;
  const path = relative(process.cwd(), resolve(config.outDir));
  if (!path || path.startsWith('..') || isAbsolute(path)) {
    console.warn(`Not emptying ${config.outDir}: outside of the project. Set \`emptyOutDir: false\` to silence this`);
    return;
  }
  rmSync(config.outDir, { recursive: true, force: true });
}

/**
 * Build once, minified
 * @param {UserConfig} config
 */
export async function build(config) {
  emptyOutDir(config);
  return esbuild.build(getBuildOptions(config, 'production'));
}

/**
 * Start the live reload server
 * @param {number} port 0: random free one
 * @param {DevServerEnv['addReloadClient']} addReloadClient
 * @returns {Promise<http.Server>}
 */
async function startReloadServer(port, addReloadClient) {
  const server = http.createServer(addReloadClient);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => resolve(undefined));
  });
  return server;
}

/**
 * Watch mode: dev builds, live reload (CSS injection if only stylesheets changed), dev servers from plugins
 * @param {UserConfig} config
 */
export async function watch(config) {
  /** @type {Set<http.ServerResponse>} */
  const clients = new Set();
  /** @type {DevServerEnv['addReloadClient']} */
  const addReloadClient = (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
    });
    res.flushHeaders();
    clients.add(res);
    req.on('close', () => clients.delete(res));
  };

  /**
   * Reload all browsers, or inject the given stylesheets
   * @param {string[]} [cssFiles]
   */
  const notifyBrowsers = (cssFiles) => {
    const [event, data] = cssFiles ? ['css', JSON.stringify(cssFiles)] : ['reload', ''];
    for (const res of clients) res.write(`event: ${event}\ndata: ${data}\n\n`);
  };

  /** @type {Map<string, string>} content hashes of the last build's output files */
  const outputHashes = new Map();
  /** a `refresh` rebuild is running: it reloads when done */
  let refreshing = false;
  const { promise: firstBuild, resolve: onFirstBuild } = Promise.withResolvers();

  /** @type {esbuild.Plugin} */
  const reloadPlugin = {
    name: 'bundler:reload',
    setup(build) {
      build.initialOptions.metafile = true;
      build.onEnd((result) => {
        onFirstBuild(undefined);
        if (result.errors.length || !result.metafile) return;
        const changed = Object.keys(result.metafile.outputs)
          .filter((file) => !file.endsWith('.map'))
          .filter((file) => {
            const hash = createHash('md5').update(readFileSync(file)).digest('hex');
            const isChanged = outputHashes.get(file) !== hash;
            outputHashes.set(file, hash);
            return isChanged;
          });
        if (refreshing || !changed.length) return;
        if (changed.every((file) => file.endsWith('.css'))) {
          notifyBrowsers(changed.map((file) => basename(file)));
        } else {
          notifyBrowsers();
        }
      });
    },
  };

  const options = getBuildOptions(config, 'development', [reloadPlugin]);

  const reloadServer = await startReloadServer(config.reloadPort ?? 0, addReloadClient);
  const port = /** @type {import('node:net').AddressInfo} */ (reloadServer.address()).port;
  const siteUrl = config.url ? new URL(config.url) : undefined;
  const reloadUrl =
    siteUrl && config.reloadPort ? `${siteUrl.protocol}//${siteUrl.hostname}:${port}` : `http://localhost:${port}`;
  if (config.url) console.log(`\n  ⚡ Watching ${styleText('green', config.url)}`);

  /** @type {DevServer[]} */
  const devServers = [];
  for (const plugin of config.plugins ?? []) {
    if (plugin.devServer) devServers.push(await plugin.devServer({ url: config.url, addReloadClient }));
  }
  const clientArgs = [reloadUrl, devServers.length ? siteUrl?.host : undefined, reloadPath];
  options.banner = { ...options.banner, js: `(${liveReloadClient})(...${JSON.stringify(clientArgs)});` };

  emptyOutDir(config);
  const ctx = await esbuild.context(options);
  await ctx.watch();
  await firstBuild;

  /**
   * `refresh` globs: rebuild first (Tailwind may scan the changed file), then reload
   * @type {import('node:fs').FSWatcher | undefined}
   */
  let refreshWatcher;
  const refresh = [config.refresh ?? []].flat();
  if (refresh.length) {
    const outDir = relative(process.cwd(), resolve(config.outDir));
    /** @type {NodeJS.Timeout | undefined} */
    let timeout;
    refreshWatcher = watchFs('.', { recursive: true }, (_event, file) => {
      if (!file || /(^|\/)(node_modules|vendor|\.git)\//.test(file) || file.startsWith(`${outDir}/`)) return;
      if (!refresh.some((pattern) => matchesGlob(file, pattern))) return;
      clearTimeout(timeout);
      timeout = setTimeout(async () => {
        refreshing = true;
        try {
          await ctx.rebuild();
        } catch {
          /** errors are logged by esbuild */
        } finally {
          refreshing = false;
        }
        notifyBrowsers();
      }, 100);
    });
  }

  return {
    reloadUrl,
    /** Stop watching, close all servers */
    async stop() {
      refreshWatcher?.close();
      await ctx.dispose();
      for (const devServer of devServers) devServer.stop();
      for (const res of clients) res.end();
      reloadServer.close();
    },
  };
}
