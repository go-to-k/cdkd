/**
 * go-to-k/cdkd#8834 class closure: a spelling fold inside the drift comparator
 * (#8711's zone pair) keeps the TEMPLATE's spelling, so every typed caller of
 * `calculateResourceDrift` — one passing `resourceType`, which arms the
 * per-type folds — must also pass `declaredProperties`. A caller comparing two
 * reads without it keeps the zone NAME on both sides, and an `--accept`ed
 * id-only baseline reads as moved.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';

const SRC = join(__dirname, '../../../src');
const DEFINING = join(SRC, 'analyzer/drift-calculator.ts');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}

/** Each `calculateResourceDrift(...)` call's argument text, parens balanced. */
function calls(text: string): string[] {
  const out: string[] = [];
  const needle = 'calculateResourceDrift(';
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + 1)) {
    let depth = 0;
    let j = i + needle.length - 1;
    for (; j < text.length; j++) {
      if (text[j] === '(') depth++;
      else if (text[j] === ')' && --depth === 0) break;
    }
    out.push(text.slice(i, j + 1));
  }
  return out;
}

describe('every typed calculateResourceDrift caller passes the template (#8834)', () => {
  const sites = walk(SRC)
    .filter((f) => f !== DEFINING)
    .flatMap((f) => calls(readFileSync(f, 'utf8')).map((call) => ({ file: f.slice(SRC.length + 1), call })));

  it('finds the callers (the scan is live)', () => {
    expect(sites.filter((s) => /\bresourceType\b/.test(s.call)).length).toBeGreaterThanOrEqual(5);
  });

  it.each(sites.filter((s) => /\bresourceType\b/.test(s.call)).map((s) => [s.file, s.call] as const))(
    '%s',
    (_file, call) => {
      expect(call).toMatch(/\bdeclaredProperties\b/);
    }
  );
});
