// @ts-check

import { existsSync, readFileSync } from 'node:fs';

/**
 * Get the install command for dev dependencies, for the project's package manager
 * @param {string[]} packages
 */
function getInstallCommand(packages) {
  /** @type {string | undefined} */
  let manager;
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
  const add = { pnpm: 'pnpm add -D', yarn: 'yarn add -D', bun: 'bun add -d' }[manager ?? ''] ?? 'npm install -D';
  return `${add} ${packages.join(' ')}`;
}

/**
 * Import an optional peer dependency, with an install hint if it's missing
 * @param {string} name
 * @param {string} feature what needs it, e.g. `tailwind()`
 * @param {string[]} [packages] what to install (default: `name`)
 * @returns {Promise<any>}
 */
export async function importPeer(name, feature, packages = [name]) {
  try {
    return await import(name);
  } catch (error) {
    const { code, message } = /** @type {NodeJS.ErrnoException} */ (error);
    if (code !== 'ERR_MODULE_NOT_FOUND' || !message.includes(`'${name}'`)) throw error;
    throw new Error(`${feature} needs ${packages.join(' + ')}. Install: ${getInstallCommand(packages)}`, {
      cause: error,
    });
  }
}
