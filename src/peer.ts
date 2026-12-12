import { existsSync, readFileSync } from 'node:fs';

/**
 * Get the install command for dev dependencies, for the project's package manager
 */
function getInstallCommand(packages: string[]) {
  let manager: string | undefined;
  try {
    manager = JSON.parse(readFileSync('package.json', 'utf8')).packageManager?.split('@')[0];
  } catch {
    /** no package.json */
  }
  manager ??= [
    ['pnpm', 'pnpm-lock.yaml'],
    ['yarn', 'yarn.lock'],
    ['bun', 'bun.lock'],
    ['bun', 'bun.lockb'],
  ].find(([, lockfile]) => existsSync(lockfile))?.[0];
  const commands: Record<string, string> = { pnpm: 'pnpm add -D', yarn: 'yarn add -D', bun: 'bun add -d' };
  const add = commands[manager ?? ''] ?? 'npm install -D';
  /** else pnpm stops on build scripts: sass' unused optional @parcel/watcher, favilib's sharp */
  const builds = { sass: "'!@parcel/watcher'", favilib: 'sharp' };
  const flags =
    manager === 'pnpm'
      ? Object.entries(builds)
          .filter(([name]) => packages.includes(name))
          .map(([, build]) => ` --allow-build=${build}`)
          .join('')
      : '';
  return `${add} ${packages.join(' ')}${flags}`;
}

/**
 * Import an optional peer dependency, with an install hint if it's missing
 * @param feature what needs it, e.g. `tailwindcss()`
 * @param packages what to install (default: `name`)
 */
export async function importPeer<T = any>(name: string, feature: string, packages = [name]): Promise<T> {
  try {
    return await import(name);
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code !== 'ERR_MODULE_NOT_FOUND' || !message.includes(`'${name}'`)) throw error;
    throw new Error(`${feature} needs ${packages.join(' + ')}. Install: ${getInstallCommand(packages)}`, {
      cause: error,
    });
  }
}
