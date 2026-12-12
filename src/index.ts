/** node globals (`process`) in config files without installing @types/node; TS 6 defaults `types` to [] */
/// <reference types="node" preserve="true" />
import * as esbuild from 'esbuild';
import postcss, { type AcceptedPlugin, type ProcessOptions } from 'postcss';
import postcssPresetEnv from 'postcss-preset-env';
import browserslist from 'browserslist';
import { resolveToEsbuildTarget } from 'esbuild-plugin-browserslist';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseEnv, styleText } from 'node:util';
import { basename, dirname, extname, isAbsolute, join, matchesGlob, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import {
  existsSync,
  globSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  watch as watchFs,
  type FSWatcher,
} from 'node:fs';
import { importPeer } from './peer.ts';
import { getBase } from './assets.ts';

import { reloadPath } from './lan.ts';

export { lanAccess } from './lan.ts';
export type { LanAccessOptions } from './lan.ts';
export { copy, favicons } from './assets.ts';
export type { CopyTarget, FaviconsOptions } from './assets.ts';

export type Mode = 'development' | 'production';

/** A server started in watch mode, besides the live reload server */
export type DevServer = {
  stop: () => void;
};

export type DevServerEnv = {
  url?: string;
  /** serve the live reload stream (pages it serves connect to `/__bundler/reload`) */
  addReloadClient: (req: http.IncomingMessage, res: http.ServerResponse) => void;
};

/** An esbuild plugin (`setup` runs once per run), optionally with bundler hooks */
export type BundlerPlugin = {
  name: string;
  setup?: (build: esbuild.PluginBuild) => void | Promise<void>;
  /** run before postcss-preset-env */
  postcss?: () => AcceptedPlugin[] | Promise<AcceptedPlugin[]>;
  /** a proxy for `url` */
  devServer?: (env: DevServerEnv) => Promise<DevServer>;
};

/** Like Vite's: falsy values are skipped, arrays flattened */
export type PluginOption = BundlerPlugin | false | null | undefined | PluginOption[];

export type UserConfig = {
  /** entry files or glob patterns, e.g. `resources/js/*.{js,ts}` */
  input: string | string[];
  outDir: string;
  /** wipe `outDir` before building (default true, only inside the project) */
  emptyOutDir?: boolean;
  /** default `esm`, `iife` for classic scripts */
  format?: 'esm' | 'iife';
  /** shared + dynamic-import chunks, default: on for `esm` */
  splitting?: boolean;
  /** globs whose changes reload the browser, e.g. `**\/*.php` */
  refresh?: string | string[];
  /** site URL: printed on start, proxied by `lanAccess()` */
  url?: string;
  /** live reload server port (default: random free one). With `url`: reached at `<url host>:<reloadPort>` */
  reloadPort?: number;
  /** `tailwindcss()`, `lanAccess()`, `copy()`, `favicons()`, esbuild plugins (e.g. project build steps) */
  plugins?: PluginOption[];
  /** extra esbuild options, merged last */
  esbuild?: esbuild.BuildOptions;
};

/** `serve`: watch mode, `build`: production build */
export type ConfigEnv = { command: 'serve' | 'build'; mode: Mode };
export type UserConfigExport = UserConfig | ((env: ConfigEnv) => UserConfig | Promise<UserConfig>);

/**
 * Type helper for `bundler.config.{mjs,ts}`
 */
export function defineConfig<T extends UserConfigExport>(config: T): T {
  return config;
}

/** `.mts` is ESM even in packages without `"type": "module"` */
export const configFiles = ['bundler.config.ts', 'bundler.config.mts'];

/**
 * Load `.env`, `.env.local`, `.env.[mode]`, `.env.[mode].local` from the cwd into `process.env`, later files win.
 * Variables already set win, like in Vite
 */
function loadEnvFiles(mode: Mode) {
  const files = ['.env', '.env.local', `.env.${mode}`, `.env.${mode}.local`].filter((file) => existsSync(file));
  const env = Object.assign({}, ...files.map((file) => parseEnv(readFileSync(file, 'utf8'))));
  for (const [key, value] of Object.entries<string>(env)) {
    process.env[key] ??= value;
  }
}

/**
 * Get the plugins without falsy values and nested arrays
 */
function getPlugins({ plugins = [] }: { plugins?: PluginOption[] }): BundlerPlugin[] {
  return plugins.flatMap((plugin) => (Array.isArray(plugin) ? getPlugins({ plugins: plugin }) : plugin || []));
}

/**
 * Load the `.env` files and the config file (default: first of `configFiles` in the cwd), resolve it for `mode`
 */
export async function loadConfig(mode: Mode, file?: string): Promise<UserConfig> {
  loadEnvFiles(mode);
  if (file && !['.ts', '.mts'].includes(extname(file))) throw new Error(`Config file must be .ts or .mts: ${file}`);
  const path = file ? resolve(file) : configFiles.map((name) => resolve(name)).find((path) => existsSync(path));
  if (!path || !existsSync(path)) throw new Error(`No config file found (${file ?? configFiles.join(', ')})`);
  const { default: config }: { default: UserConfigExport } = await import(pathToFileURL(path).href).catch((error) => {
    if (error.code !== 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') throw error;
    throw new Error(`${error.message}\nNode only strips types: no enums, namespaces or parameter properties`, { cause: error });
  });
  const command = mode === 'production' ? 'build' : 'serve';
  return typeof config === 'function' ? config({ command, mode }) : config;
}

/**
 * Tailwind v4 via `@tailwindcss/postcss`. `@source` templates are watched: new classes rebuild the CSS
 */
export function tailwindcss(): BundlerPlugin {
  return {
    name: 'bundler:tailwindcss',
    async postcss() {
      const packages = ['@tailwindcss/postcss', 'tailwindcss'];
      return [(await importPeer('@tailwindcss/postcss', 'tailwindcss()', packages)).default()];
    },
  };
}

/**
 * Compile .scss files with dart-sass (loaded on the first one), run the plugins' postcss plugins
 * and postcss-preset-env on them and on plain .css. url() is resolved relative to the entry file
 */
function stylesPlugin({ isProduction, plugins }: { isProduction: boolean; plugins: BundlerPlugin[] }): esbuild.Plugin {
  return {
    name: 'bundler:styles',
    async setup(build) {
      const processor = postcss([
        ...(await Promise.all(plugins.map(async (plugin) => plugin.postcss?.() ?? []))).flat(),
        postcssPresetEnv(),
      ]);

      const outDir = resolve(build.initialOptions.outdir ?? '.');
      const isOutput = (path: string) => path === outDir || path.startsWith(`${outDir}${sep}`);

      const process = async (
        css: string,
        path: string,
        map: ProcessOptions['map'],
        watchFiles: string[] = [],
      ): Promise<esbuild.OnLoadResult & { watchFiles: string[] }> => {
        const result = await processor.process(css, { from: path, to: path, map });
        /**
         * Tailwind's `@source` files: esbuild then rebuilds on template changes, new files included.
         * Not the build output (Tailwind scans it unless gitignored): each rebuild would trigger the next
         */
        const watchDirs = [];
        for (const message of result.messages) {
          if (message.type === 'dependency' && !isOutput(message.file)) watchFiles.push(message.file);
          if (message.type === 'dir-dependency' && !isOutput(message.dir)) watchDirs.push(message.dir);
        }
        return { contents: result.css, loader: 'css', resolveDir: dirname(path), watchFiles, watchDirs };
      };

      /**
       * esbuild snapshots watched files only after onLoad returns: a change while loading would be lost.
       * Load again if one changed in the meantime
       */
      const load = async (path: string, getResult: () => ReturnType<typeof process>) => {
        for (let attempt = 1; ; attempt++) {
          /** Linux mtimes come from a coarse clock, up to one 10ms tick behind Date.now() */
          const start = Date.now() - 10;
          try {
            const result = await getResult();
            const files = [path, ...result.watchFiles];
            const isStale = files.some((file) => (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0) >= start);
            if (!isStale || attempt === 3) return result;
          } catch (error) {
            /** sass errors: watch the broken file, else fixing a partial wouldn't rebuild */
            const url: unknown = (error as { span?: { url?: unknown } }).span?.url;
            const watchFiles = url instanceof URL && url.protocol === 'file:' ? [fileURLToPath(url)] : [];
            return { errors: [{ text: error instanceof Error ? error.message : String(error) }], watchFiles };
          }
        }
      };

      build.onLoad({ filter: /\.css$/ }, (args) =>
        load(args.path, () => {
          const map = isProduction ? false : { inline: true, sourcesContent: true };
          return process(readFileSync(args.path, 'utf8'), args.path, map);
        }),
      );

      build.onLoad({ filter: /\.scss$/ }, (args) =>
        load(args.path, async () => {
          const sass = await importPeer<typeof import('sass')>('sass', '`.scss` files');
          const result = sass.compile(args.path, {
            loadPaths: ['node_modules'],
            sourceMap: !isProduction,
            sourceMapIncludeSources: true,
          });
          return process(
            result.css,
            args.path,
            result.sourceMap ? { prev: result.sourceMap, inline: true } : false,
            result.loadedUrls.filter((url) => url.protocol === 'file:').map((url) => fileURLToPath(url)),
          );
        }),
      );
    },
  };
}

/* node:coverage disable */
/**
 * Runs in the browser (injected as a banner in dev builds)
 * With `splitting` the banner lands in every chunk: one client per page only
 * @param siteHost set if a proxy serves the site: there, connect same-origin
 */
function liveReloadClient(url: string, siteHost: string | undefined, proxyPath: string) {
  const w: Window & { __bundlerLiveReload?: boolean } = window;
  if (w.__bundlerLiveReload) return;
  w.__bundlerLiveReload = true;
  const events = new EventSource(siteHost && location.host !== siteHost ? proxyPath : url);
  events.addEventListener('reload', () => location.reload());
  events.addEventListener('css', (event) => {
    const files: string[] = JSON.parse(event.data);
    const links = document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]');
    for (const link of links) {
      const url = new URL(link.href);
      if (!files.some((file) => url.pathname.endsWith(`/${file}`))) continue;
      url.searchParams.set('v', String(Date.now()));
      // swap after the new stylesheet has loaded to avoid a flash of unstyled content
      const clone = link.cloneNode() as HTMLLinkElement;
      clone.href = url.href;
      clone.onload = () => link.remove();
      link.after(clone);
    }
  });
}
/* node:coverage enable */

/**
 * Get the esbuild options for a config
 * @param internalPlugins appended after the user's plugins
 */
export function getBuildOptions(
  config: UserConfig,
  mode: Mode,
  internalPlugins: esbuild.Plugin[] = [],
): esbuild.BuildOptions {
  const isProduction = mode === 'production';
  const { format = 'esm', splitting = format === 'esm', esbuild: extra = {} } = config;
  if (splitting && format !== 'esm') throw new Error('`splitting` needs `format: "esm"`');
  const plugins = getPlugins(config);

  const entryPoints = [config.input].flat().flatMap((pattern) => globSync(pattern));
  if (!entryPoints.length) throw new Error(`No entry files found for ${JSON.stringify(config.input)}`);

  const options = {
    entryPoints,
    absWorkingDir: process.cwd(),
    outdir: config.outDir,
    bundle: true,
    format,
    splitting,
    /** flat output, also for entries from different folders */
    entryNames: '[name]',
    chunkNames: '[name]-[hash]',
    target: ['es2020', ...resolveToEsbuildTarget(browserslist(), { printUnknownTargets: false })],
    minify: isProduction,
    sourcemap: !isProduction,
    resolveExtensions: ['.ts', '.js', '.mjs', '.json', '.scss', '.css'],
    loader: Object.fromEntries(
      ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.eot', '.ttf', '.woff', '.woff2'].map(
        (ext) => [ext, 'file'] as const,
      ),
    ),
    assetNames: '[name].[hash]',
    define: {
      'process.env.NODE_ENV': JSON.stringify(mode),
      'import.meta.env.MODE': JSON.stringify(mode),
      'import.meta.env.DEV': String(!isProduction),
      'import.meta.env.PROD': String(isProduction),
    },
    plugins: [
      stylesPlugin({ isProduction, plugins }),
      ...plugins.filter((plugin): plugin is esbuild.Plugin => !!plugin.setup),
      ...internalPlugins,
    ],
    logLevel: 'info',
  } satisfies esbuild.BuildOptions;
  return {
    ...options,
    ...extra,
    loader: { ...options.loader, ...extra.loader },
    define: { ...options.define, ...extra.define },
    plugins: [...options.plugins, ...(extra.plugins ?? [])],
  };
}

/**
 * Wipe `outDir` if `emptyOutDir` allows it (never the project root or anything outside it)
 */
function emptyOutDir(config: UserConfig) {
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
 */
export async function build(config: UserConfig) {
  emptyOutDir(config);
  return esbuild.build(getBuildOptions(config, 'production'));
}

/**
 * Start the live reload server
 * @param port 0: random free one
 */
async function startReloadServer(port: number, addReloadClient: DevServerEnv['addReloadClient']) {
  const server = http.createServer(addReloadClient);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => resolve(undefined));
  });
  return server;
}

/** never descended into by `refresh` watchers */
const ignoredDirs = ['node_modules', 'vendor', '.git'];

/**
 * Watch the files matching `patterns`, outside of `ignoredDirs` and `outDir`.
 * Only the glob bases, and ignored folders not even at start: on Linux, Node walks every subfolder
 */
function watchGlobs(patterns: string[], outDir: string, onChange: (file: string) => void) {
  const isInside = (path: string, dir: string) => !relative(dir, path).startsWith('..');
  const isSkipped = (path: string) =>
    path.split(sep).some((segment) => ignoredDirs.includes(segment)) || (outDir !== '' && isInside(path, outDir));
  /** folders: a file's base is its folder */
  const bases = [...new Set(patterns.map((pattern) => getBase(pattern) || '.'))]
    .filter((base) => existsSync(base))
    .filter((base, _i, all) => !all.some((other) => other !== base && isInside(base, other)));

  const watchers: FSWatcher[] = [];
  const add = (path: string, recursive: boolean) =>
    watchers.push(
      watchFs(path, { recursive }, (_event, file) => {
        const changed = file && join(path, file);
        if (changed && !isSkipped(changed) && patterns.some((pattern) => matchesGlob(changed, pattern))) onChange(changed);
      }),
    );
  /** subfolders one by one: else a recursive watcher would walk into the ignored ones */
  for (const base of bases) {
    add(base, false);
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      const path = join(base, entry.name);
      if (entry.isDirectory() && !isSkipped(path)) add(path, true);
    }
  }
  return watchers;
}

/**
 * Get the icon and message for a successful watch build
 */
function getBuildLog(changed: string[], duration: string, isFirstBuild: boolean, isCssOnly: boolean) {
  if (isFirstBuild) return [styleText('green', '✓'), `built in ${duration}, watching for changes…`] as const;
  if (!changed.length) return [styleText('dim', '✓'), `no changes ${duration}`] as const;
  const action = styleText('dim', `(${isCssOnly ? 'css injected' : 'reload'})`);
  return [styleText('green', '✓'), `${changed.join(', ')} ${duration} ${action}`] as const;
}

/**
 * Watch mode: dev builds, live reload (CSS injection if only stylesheets changed), dev servers from plugins
 */
export async function watch(config: UserConfig) {
  const clients = new Set<http.ServerResponse>();
  const addReloadClient: DevServerEnv['addReloadClient'] = (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*', // pi-lens-ignore: cors-wildcard -- pages on any origin connect; no credentials, no data
    });
    res.flushHeaders();
    clients.add(res);
    req.on('close', () => clients.delete(res));
  };

  /**
   * Reload all browsers, or inject the given stylesheets
   */
  const notifyBrowsers = (cssFiles?: string[]) => {
    const [event, data] = cssFiles ? ['css', JSON.stringify(cssFiles)] : ['reload', ''];
    for (const res of clients) res.write(`event: ${event}\ndata: ${data}\n\n`);
  };

  /** content hashes of the last build's output files */
  const outputHashes = new Map<string, string>();
  /** a `refresh` rebuild is running: it reloads when done */
  let refreshing = false;
  const { promise: firstBuild, resolve: onFirstBuild } = Promise.withResolvers();

  /** esbuild's `[watch]` lines are replaced by ours, at the default log level */
  let isLogging = false;
  let isFirstBuild = true;
  let startTime = 0;
  const log = (icon: string, message: string) => {
    if (!isLogging) return;
    const time = new Date().toLocaleTimeString('en-GB');
    console.log(`${styleText('dim', time)} ${icon} ${message}`);
  };

  /** non-map outputs whose content changed since the last build */
  const getChangedOutputs = (metafile: esbuild.Metafile) =>
    Object.keys(metafile.outputs)
      .filter((file) => !file.endsWith('.map'))
      .filter((file) => {
        const hash = createHash('md5').update(readFileSync(file)).digest('hex');
        const isChanged = outputHashes.get(file) !== hash;
        outputHashes.set(file, hash);
        return isChanged;
      });

  const reloadPlugin: esbuild.Plugin = {
    name: 'bundler:reload',
    setup(build) {
      build.initialOptions.metafile = true;
      build.onStart(() => {
        startTime = performance.now();
      });
      build.onEnd((result) => {
        onFirstBuild(undefined);
        const duration = styleText('dim', `${Math.round(performance.now() - startTime)}ms`);
        const wasFirstBuild = isFirstBuild;
        isFirstBuild = false;
        if (wasFirstBuild && isLogging) console.log();
        if (result.errors.length || !result.metafile) {
          log(styleText('red', '✘'), `build failed ${duration}`);
          return;
        }
        const changed = getChangedOutputs(result.metafile).map((file) => basename(file));
        const isCssOnly = changed.every((file) => file.endsWith('.css'));
        /** `refresh` rebuilds: the watcher logs and reloads */
        if (refreshing) return;
        log(...getBuildLog(changed, duration, wasFirstBuild, isCssOnly));
        if (changed.length) notifyBrowsers(isCssOnly ? changed : undefined);
      });
    },
  };

  const options = getBuildOptions(config, 'development', [reloadPlugin]);
  if (options.logLevel === 'info') {
    isLogging = true;
    options.logLevel = 'warning';
  }

  const reloadServer = await startReloadServer(config.reloadPort ?? 0, addReloadClient);
  const port = (reloadServer.address() as AddressInfo).port;
  const siteUrl = config.url ? new URL(config.url) : undefined;
  const reloadUrl =
    siteUrl && config.reloadPort ? `${siteUrl.protocol}//${siteUrl.hostname}:${port}` : `http://localhost:${port}`;
  if (config.url) console.log(`\n⚡ Watching     ${styleText('cyan', config.url)}`);

  const devServers: DevServer[] = [];
  const stopServers = () => {
    for (const devServer of devServers) devServer.stop();
    for (const res of clients) res.end();
    reloadServer.close();
  };

  let ctx: esbuild.BuildContext;
  try {
    for (const plugin of getPlugins(config)) {
      if (plugin.devServer) devServers.push(await plugin.devServer({ url: config.url, addReloadClient }));
    }
    const clientArgs = [reloadUrl, devServers.length ? siteUrl?.host : undefined, reloadPath];
    options.banner = { ...options.banner, js: `(${String(liveReloadClient)})(...${JSON.stringify(clientArgs)});` };

    emptyOutDir(config);
    ctx = await esbuild.context(options);
  } catch (error) {
    /** else the process keeps running */
    stopServers();
    throw error;
  }
  await ctx.watch();
  await firstBuild;

  /** `refresh` globs: rebuild first (Tailwind may scan the changed file), then reload */
  let timeout: NodeJS.Timeout | undefined;
  const refreshWatchers = watchGlobs(
    [config.refresh ?? []].flat(),
    relative(process.cwd(), resolve(config.outDir)),
    (file) => {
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
        log(styleText('cyan', '↻'), `${file} ${styleText('dim', '(reload)')}`);
        notifyBrowsers();
      }, 100);
    },
  );

  return {
    reloadUrl,
    /** Stop watching, close all servers */
    async stop() {
      for (const watcher of refreshWatchers) watcher.close();
      await ctx.dispose();
      stopServers();
    },
  };
}
