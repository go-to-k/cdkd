import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

/** vitest is only a transitive dependency: importing it works locally but fails CI's typecheck. */

const TESTS_ROOT = join(import.meta.dirname, '..', '..');

const VITEST_IMPORT_RE = /from\s+['"]vitest(?:\/[^'"]*)?['"]|import\s*\(\s*['"]vitest(?:\/[^'"]*)?['"]\s*\)/;

function walkTestFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'cdk.out') continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkTestFiles(full, out);
    } else if (
      (entry.endsWith('.test.ts') || entry.endsWith('.test-d.ts')) &&
      // Skip this file: its own text spells out the banned import and would self-match.
      entry !== 'test-import-convention.test.ts'
    ) {
      out.push(full);
    }
  }
}

describe('test-file import convention (vite-plus/test, not vitest)', () => {
  const files: string[] = [];
  walkTestFiles(TESTS_ROOT, files);

  it('scans a plausible number of test files (walker coverage floor)', () => {
    expect(files.length).toBeGreaterThan(400);
  });

  it("no test file imports from 'vitest' (use 'vite-plus/test')", () => {
    const violations = files.filter((f) => VITEST_IMPORT_RE.test(readFileSync(f, 'utf8')));
    expect(
      violations.map((f) => f.replace(`${TESTS_ROOT}/`, 'tests/')),
      "import test APIs from 'vite-plus/test' — 'vitest' is a transitive dep that resolves locally via pnpm hoisting but fails CI typecheck (TS2307)"
    ).toEqual([]);
  });
});
