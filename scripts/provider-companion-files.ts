/**
 * Scripts that judge a provider file must also read its companion directory, or moved code
 * silently drops out.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export function companionFiles(providerPath: string): string[] {
  const match = /^(.+)-provider\.ts$/.exec(basename(providerPath));
  if (!match) return [];
  const root = join(dirname(providerPath), match[1]!);
  if (!existsSync(root) || !statSync(root).isDirectory()) return [];
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
        out.push(path);
      }
    }
  };
  walk(root);
  return out.sort();
}
