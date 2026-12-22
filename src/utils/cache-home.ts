import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

/**
 * Never use the OS temp root: another local user could plant entries there that cdkd would load or
 * execute.
 */
export function cdkdCacheHome(
  env: NodeJS.ProcessEnv,
  home: () => string = homedir
): string | undefined {
  const xdg = env['XDG_CACHE_HOME'];
  // A relative path resolves against the cwd, where a cloned project could plant cache entries.
  if (xdg !== undefined && isAbsolute(xdg)) return join(xdg, 'cdkd');
  let dir: string;
  try {
    dir = home();
  } catch {
    return undefined;
  }
  return isAbsolute(dir) ? join(dir, '.cache', 'cdkd') : undefined;
}
