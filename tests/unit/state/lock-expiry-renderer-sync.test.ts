import { describe, expect, it } from 'vite-plus/test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..', '..', '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

const OWNER = 'src/state/lock-contention-message.ts';
const CONSUMERS = ['src/cli/commands/state/resources.ts', 'src/state/lock-manager/acquire.ts'];

const EXPIRY_PHRASE = /expires (in|at an unknown time)|expired\s*(\$\{|\+)|expired\s+['"`]\s*\+/;

/**
 * Strip line comments first, and only line-opening block comments: a `/*` inside `//` text opens a
 * phantom block.
 */
function code(text: string): string {
  return text.replace(/(^|[^:'"`])\/\/.*$/gm, '$1').replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, '');
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts') && !p.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

describe('lock-expiry renderer sync (issue #3085)', () => {
  it('the owner declares formatLockExpiry once', () => {
    expect(code(read(OWNER)).match(/export function formatLockExpiry\(/g)).toHaveLength(1);
  });

  it('no file under src/ but the owner spells an expiry phrase', () => {
    const files = walk(join(ROOT, 'src')).map((p) => relative(ROOT, p));
    for (const rel of [OWNER, ...CONSUMERS]) expect(files).toContain(rel);
    const offenders = files.filter((rel) => rel !== OWNER && EXPIRY_PHRASE.test(code(read(rel))));
    expect(offenders).toEqual([]);
  });

  it('every consumer CALLS formatLockExpiry with the RAW expiresAt', () => {
    const callers = walk(join(ROOT, 'src'))
      .map((p) => relative(ROOT, p).split('\\').join('/'))
      .filter((rel) => rel !== OWNER && /formatLockExpiry\(/.test(code(read(rel))));
    for (const rel of CONSUMERS) expect(callers, `${rel} must call formatLockExpiry`).toContain(rel);
    for (const rel of new Set([...CONSUMERS, ...callers])) {
      const body = code(read(rel));
      expect(body, `${rel} must call formatLockExpiry`).toMatch(/formatLockExpiry\(/);
      expect(body, `${rel} must not subtract before the call`).not.toMatch(
        /formatLockExpiry\([^)]*-\s*Date\.now\(\)/
      );
      for (const m of body.matchAll(/formatLockExpiry\(\s*([A-Za-z_$][\w$]*)\s*\)/g)) {
        const local = m[1]!;
        expect(body, `${rel} passes a local '${local}' that was computed as a difference`).not.toMatch(
          new RegExp(`(const|let)\\s+${local}\\s*=[^;]*-\\s*Date\\.now\\(\\)`)
        );
      }
    }
    expect(code(read(OWNER))).not.toMatch(/formatLockExpiry\([^)]*-\s*Date\.now\(\)/);
  });
});
