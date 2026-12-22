import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { enableCompileCache } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { cdkdCacheHome } from '../utils/cache-home.js';
import { getCdkdVersion } from '../version.js';

/**
 * Never use Node's default cache under tmpdir: another local user could plant code there. No home
 * directory means no cache.
 */
export function compileCacheDirectory(
  env: NodeJS.ProcessEnv,
  home: () => string = homedir
): string | undefined {
  const root = cdkdCacheHome(env, home);
  return root === undefined ? undefined : join(root, 'compile-cache');
}

const VERSION_SEGMENT = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/;

export function compileCacheVersionDirectory(root: string, version: string): string | undefined {
  return VERSION_SEGMENT.test(version) && !version.includes('..') ? join(root, version) : undefined;
}

/**
 * Delete nothing if root is a symlink or another user's: readdirSync follows a symlinked
 * XDG_CACHE_HOME. Sync, since --help exits early.
 */
export function pruneOtherVersions(root: string, keep: string): void {
  let entries: string[];
  try {
    const stat = lstatSync(root);
    if (!stat.isDirectory()) return;
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid) return;
    entries = readdirSync(root);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === keep) continue;
    try {
      rmSync(join(root, name), { recursive: true, force: true });
    } catch {
      // A leftover entry only costs disk.
    }
  }
}

/** Call before importing the command tree: only modules loaded afterwards are cached. */
export function enableUserCompileCache(): void {
  const root = compileCacheDirectory(process.env);
  if (root === undefined) return;
  const version = getCdkdVersion();
  const dir = compileCacheVersionDirectory(root, version);
  if (dir === undefined) return;
  pruneOtherVersions(root, version);
  enableCompileCache(dir);
}
