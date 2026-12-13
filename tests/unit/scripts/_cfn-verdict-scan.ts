/**
 * The files the CloudFormation verdict fences read (go-to-k/cdkd#8006,
 * #8241), shared so `cfn-verdicts.test.ts` and
 * `cfn-verdict-population-8241.test.ts` cannot disagree about where a marker
 * may sit: `src/` and `scripts/` sources (`.ts`, `.mjs`), generated tables
 * and the ledger itself left out.
 */
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

export const ROOT = join(import.meta.dirname, '../../..');

/** How far (lines) a verdict phrase or declaration may sit from its marker. */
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
