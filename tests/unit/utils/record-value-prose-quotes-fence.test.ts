/**
 * Sanitizers keep `'`, `$`, `(` and `;`, so a value can close a hand-written quote around it and
 * run as shell when pasted.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vite-plus/test';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const HAND_QUOTED =
  /['"]\$\{(?:(?:safeSegment|displaySafe|safe|safeId|safeStack|displayIdent|displayStackName|showId|(?:this\.)?displayMasked|(?:this\.)?displayLeaf)\(|(?:safe|logged)[A-Za-z]*\s*(?:\}|\|\|))/;

const ALLOWED: Readonly<Record<string, string>> = {
};

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (entry.name.endsWith('.ts')) out.push(path);
  }
  return out;
}

function hits(file: string, text: string): string[] {
  return text
    .split('\n')
    .flatMap((line, i) => (HAND_QUOTED.test(line) ? [`${file}:${i + 1}`] : []));
}

describe('no sanitized value inside a hand-written quote (go-to-k/cdkd#3950)', () => {
  it('finds none outside the files still listed as open', () => {
    const files = sourceFiles(join(repoRoot, 'src'));
    expect(files.length).toBeGreaterThan(200);
    expect(files.map((f) => relative(repoRoot, f))).toContain('src/cli/commands/rollback.ts');
    const found = files.flatMap((f) => {
      const rel = relative(repoRoot, f).split('\\').join('/');
      return rel in ALLOWED ? [] : hits(rel, readFileSync(f, 'utf8'));
    });
    expect(found).toEqual([]);
  });

  it('the pattern fires on the shape it fences, and not on the fixed one', () => {
    expect(hits('x.ts', "`Roll back '${safeStack(stackName)}' (${safe(region)})?`")).toEqual([
      'x.ts:1',
    ]);
    expect(hits('x.ts', "`for run '${displayIdent(run)}'`")).toEqual(['x.ts:1']);
    expect(hits('x.ts', '`value "${displayIdent(v)}": expected`')).toEqual(['x.ts:1']);
    expect(hits('x.ts', "`so '${showId(identifier)}' is looked up`")).toEqual(['x.ts:1']);
    expect(hits('x.ts', "`deleting '${safeId || UNRENDERABLE}' from`")).toEqual(['x.ts:1']);
    expect(hits('x.ts', "`deleting '${safeName}' from`")).toEqual(['x.ts:1']);
    expect(hits('x.ts', "`export '${loggedExportName}' not found`")).toEqual(['x.ts:1']);
    expect(hits('x.ts', "`mapping '${this.displayMasked(mapName, context)}' not found`")).toEqual([
      'x.ts:1',
    ]);
    expect(hits('x.ts', "`deleting ${quotedOrDescribed(id, 'name')} from`")).toEqual([]);
    expect(hits('x.ts', '`Roll back ${safeStack(stackName)} (${safe(region)})?`')).toEqual([]);
  });
});
