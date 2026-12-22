import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

export const ROOT = join(import.meta.dirname, '../../..');

/** Unit: lines between a verdict phrase or declaration and its marker. */
export const MARKER_REACH = 20;

export function verdictScanFiles(): string[] {
  return ['src', 'scripts']
    .flatMap((dir) =>
      readdirSync(join(ROOT, dir), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.(?:ts|mjs)$/.test(entry.name) && !entry.name.endsWith('.generated.ts'))
        .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)))
    )
    .filter((file) => file !== 'scripts/cfn-verdicts.ts');
}
