import { describe, it, expect } from 'vite-plus/test';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * macOS `/bin/bash` is 3.2, and `bash -n` accepts bash-4 expansions that then fail only at
 * runtime.
 */

const INTEG_ROOT = join(import.meta.dirname, '../../../tests/integration');

interface Bash4ism {
  readonly pattern: RegExp;
  readonly what: string;
  readonly instead: string;
}

const BASH4_ISMS: readonly Bash4ism[] = [
  {
    pattern: /\$\{[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?(\^\^?|,,?)\}/,
    what: 'case-modifying parameter expansion (${VAR,,} / ${VAR^^})',
    instead: `\$(printf '%s' "\$VAR" | tr '[:upper:]' '[:lower:]')`,
  },
  {
    pattern: /\bdeclare\s+-A\b|\blocal\s+-A\b/,
    what: 'associative array (declare -A)',
    instead: 'an indexed array, or a `case` statement',
  },
  {
    pattern: /\b(mapfile|readarray)\b/,
    what: 'mapfile / readarray',
    instead: 'a `while IFS= read -r` loop',
  },
];

function readVerifyScripts(): { name: string; lines: string[] }[] {
  const entries = readdirSync(INTEG_ROOT, { withFileTypes: true });
  const fixtures = entries
    .filter((e) => e.isDirectory())
    .map((e) => ({ name: `${e.name}/verify.sh`, path: join(INTEG_ROOT, e.name, 'verify.sh') }));
  const shared = entries
    .filter((e) => e.isFile() && e.name.endsWith('.sh'))
    .map((e) => ({ name: e.name, path: join(INTEG_ROOT, e.name) }));
  return [...fixtures, ...shared]
    .filter((f) => existsSync(f.path))
    .map((f) => ({ name: f.name, lines: readFileSync(f.path, 'utf8').split('\n') }));
}

function findIsms(lines: string[]): string[] {
  const hits: string[] = [];
  lines.forEach((line, i) => {
    const code = line.replace(/(^|\s)#.*$/, '');
    for (const ism of BASH4_ISMS) {
      if (ism.pattern.test(code)) hits.push(`line ${i + 1}: ${ism.what} -- use ${ism.instead}`);
    }
  });
  return hits;
}

describe('integ verify.sh scripts stay bash 3.2 compatible', () => {
  const scripts = readVerifyScripts();

  it('finds the fixture tree', () => {
    expect(scripts.length).toBeGreaterThan(50);
  });

  it('also scans the shared helpers (per-SHAPE floor, not just a total)', () => {
    const shared = scripts.filter((s) => !s.name.includes('/'));
    expect(shared.length).toBeGreaterThanOrEqual(1);
    const helper = shared.find((s) => s.name === 's3-versions.sh');
    expect(helper).toBeDefined();
    expect(helper?.lines.length ?? 0).toBeGreaterThan(50);
    expect(helper?.lines.join('\n')).toContain('s3_assert_versions_swept()');
  });

  it('detects each bash-4-ism it claims to (positive control)', () => {
    expect(findIsms(['S=Foo', 'echo "${S,,}"'])).toHaveLength(1);
    expect(findIsms(['echo "${S^^}"'])).toHaveLength(1);
    expect(findIsms(['declare -A map'])).toHaveLength(1);
    expect(findIsms(['mapfile -t arr < f'])).toHaveLength(1);
  });

  it('does not flag a bash-4-ism quoted inside a comment', () => {
    expect(findIsms(['  # `tr`, not `${STACK,,}`: needs bash >= 4'])).toEqual([]);
  });

  it('does not flag the portable replacements', () => {
    expect(
      findIsms([`  x=$(printf '%s' "\${STACK}" | tr '[:upper:]' '[:lower:]')`])
    ).toEqual([]);
    expect(findIsms(['  while IFS= read -r l; do :; done < f'])).toEqual([]);
  });

  it('no fixture or shared helper uses a bash-4-only construct', () => {
    const offenders = scripts.flatMap((s) => findIsms(s.lines).map((h) => `${s.name} ${h}`)).sort();
    expect(offenders).toEqual([]);
  });
});
