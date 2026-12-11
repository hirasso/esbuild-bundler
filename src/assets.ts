import { copyFileSync, globSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { FaviconOptions } from 'favilib';
import type { BundlerPlugin } from './index.ts';
import { importPeer } from './peer.ts';

export type CopyTarget = {
  /** file, folder (copies its contents) or glob, e.g. `node_modules/lazysizes/**\/*.js` */
  src: string;
  /** folder in `outDir` */
  dest: string;
};

/**
 * Get the folder that copied paths are relative to: the folder itself, a file's folder or a glob's static part
 */
export function getBase(src: string) {
  if (statSync(src, { throwIfNoEntry: false })?.isDirectory()) return src;
  const segments = src.split('/');
  const index = segments.findIndex((segment) => /[*?[\]{}]/.test(segment));
  return index === -1 ? dirname(src) : segments.slice(0, index).join('/');
}

/**
 * Copy files to `outDir`, once per run. Paths below the glob's base are kept
 */
export function copy(targets: CopyTarget[]): BundlerPlugin {
  return {
    name: 'bundler:copy',
    setup(build) {
      const outDir = build.initialOptions.outdir ?? '.';
      for (const { src, dest } of targets) {
        const base = getBase(src);
        const files = globSync(base === src ? `${src}/**` : src);
        if (!files.length) throw new Error(`copy(): nothing found for ${src}`);
        for (const file of files) {
          if (!statSync(file).isFile()) continue;
          const target = join(outDir, dest, relative(base, file));
          mkdirSync(dirname(target), { recursive: true });
          copyFileSync(file, target);
        }
      }
    },
  };
}

export type FaviconsOptions = {
  /** source image, e.g. an svg */
  src: string;
  name: string;
  /** default: `name` */
  shortName?: string;
  /** folder in `outDir` (default `favicons`) */
  dest?: string;
  /** another folder for `favicon.ico`, e.g. the web root */
  ico?: string;
  /** passed to favilib */
  favilib?: Partial<Omit<FaviconOptions, 'name' | 'short_name'>>;
};

/**
 * Favicons and a webmanifest via favilib, once per run, in parallel with the first build
 */
export function favicons(options: FaviconsOptions): BundlerPlugin {
  return {
    name: 'bundler:favicons',
    setup(build) {
      const outDir = build.initialOptions.outdir ?? '.';
      /** settled right away: a rejection before onEnd would crash the process */
      let done: Promise<unknown> | undefined = writeFavicons(options, outDir).then(
        () => undefined,
        (error: unknown) => error,
      );
      build.onEnd(async () => {
        const error = await done;
        done = undefined;
        if (error) throw error;
      });
    },
  };
}

async function writeFavicons({ src, name, shortName, dest = 'favicons', ico, favilib = {} }: FaviconsOptions, outDir: string) {
  const { default: generate } = await importPeer<typeof import('favilib')>('favilib', 'favicons()');
  const { images, files } = await generate(src, {
    name_localized: undefined,
    short_name_localized: undefined,
    manifestRelativePaths: true,
    ...favilib,
    name,
    short_name: shortName ?? name,
  });
  const dir = join(outDir, dest);
  mkdirSync(dir, { recursive: true });
  for (const file of [...images, ...files]) {
    writeFileSync(join(dir, file.name), file.contents);
    if (ico && file.name === 'favicon.ico') {
      mkdirSync(ico, { recursive: true });
      writeFileSync(join(ico, file.name), file.contents);
    }
  }
}
