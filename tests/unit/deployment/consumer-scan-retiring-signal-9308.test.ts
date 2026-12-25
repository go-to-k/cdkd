/**
 * go-to-k/cdkd#9203 / #9308: a consumer deploy checks its producer after its save by reading the
 * producer's lock, then its record. That check is sound only if every process that scans consumer
 * records and then retires an export publishes it first: a destroy through its `destroy` lock, a
 * deploy through the names its lock lists. Every `scanActiveConsumers` call site in `src/` is
 * classified here; a new one fails until it is.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = process.cwd();

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

/** How the scanning process publishes what it retires before its scan. */
const SITES: Record<string, 'lock-field' | 'destroy-lock' | 'before-lock'> = {
  // refuseInUseExports: every deploy-time scan (plan, after provisioning, late replacement).
  'src/deployment/deploy-engine/deploy-flow/plan-checks.ts': 'lock-field',
  // Under the lock run.ts takes with operation 'destroy'.
  'src/cli/commands/destroy-runner/under-lock-steps.ts': 'destroy-lock',
  // Read before the lock; the scan under the lock decides.
  'src/cli/commands/destroy-runner/run.ts': 'before-lock',
  'src/cli/commands/destroy-runner/preflight.ts': 'before-lock',
};

const callSites = (): Map<string, string> => {
  const found = new Map<string, string>();
  for (const path of sources(join(ROOT, 'src'))) {
    const text = readFileSync(path, 'utf8');
    if (/\bscanActiveConsumers\(/.test(text.replace(/export async function scanActiveConsumers\(/, ''))) {
      found.set(relative(ROOT, path), text);
    }
  }
  return found;
};

describe('every consumer scan is preceded by its process publishing what it retires (#9308)', () => {
  const sites = callSites();

  it('finds the scans it classifies, and no other', () => {
    expect(sites.size).toBeGreaterThanOrEqual(4);
    expect([...sites.keys()].sort()).toEqual(Object.keys(SITES).sort());
  });

  it('a deploy lists the names in its lock before it scans', () => {
    for (const [path, kind] of Object.entries(SITES)) {
      if (kind !== 'lock-field') continue;
      const text = sites.get(path)!;
      for (const match of text.matchAll(/\bscanActiveConsumers\(/g)) {
        const fnStart = text.lastIndexOf('\nexport async function ', match.index);
        const body = text.slice(fnStart, match.index);
        expect(body, path).toMatch(/\.listRetiringExports\(/);
      }
    }
  });

  it('a destroy scans under a lock taken with operation destroy', () => {
    const run = readFileSync(join(ROOT, 'src/cli/commands/destroy-runner/run.ts'), 'utf8');
    expect(run).toMatch(/operation: 'destroy'/);
  });
});
