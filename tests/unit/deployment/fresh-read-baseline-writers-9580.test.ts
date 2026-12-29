import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

/**
 * A module that reads a resource back from AWS (`readCurrentState(`) and writes
 * `observedProperties` stores that read as the drift baseline. It must route it
 * through the expected-baseline seeder, or a declared property already changed
 * outside cdkd becomes the baseline and `cdkd drift` stops reporting it (#9580:
 * `cdkd state refresh-observed`). Providers are excluded: they answer the read
 * and store nothing.
 */

const REPO_ROOT = join(import.meta.dirname, '../../..');
const SEEDERS = /\b(baselineHoldingExpected|seedExpected|installExpectedBaseline)\(/;
const READ = /\breadCurrentState!?\(/;
const BASELINE_WRITE = /observedProperties\s*=(?!=)|observedProperties:\s*[\w{(]/;

/** Modules that store a read on purpose without the seeder, with the reason. */
const UNSEEDED: Readonly<Record<string, string>> = {
  'src/deployment/unsettled-convergence.ts':
    "its read answers what AWS holds of an unsettled update; the baseline it writes is the recorded one, with a restored snapshot's values",
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

function baselineWritersOfReads(): string[] {
  return sourceFiles(join(REPO_ROOT, 'src'))
    .map((path) => relative(REPO_ROOT, path))
    .filter((path) => !path.startsWith('src/provisioning/providers/') && !path.startsWith('src/types/'))
    .filter((path) => {
      const text = readFileSync(join(REPO_ROOT, path), 'utf-8');
      return READ.test(text) && BASELINE_WRITE.test(text);
    })
    .sort();
}

describe('a fresh AWS read stored as the drift baseline goes through the seeder (#9580)', () => {
  const writers = baselineWritersOfReads();

  it('finds the known writers, so the scan sees its input', () => {
    expect(writers).toEqual(
      expect.arrayContaining([
        'src/cli/commands/import/observed-capture.ts',
        'src/cli/commands/state/refresh-observed-stack.ts',
        'src/deployment/deploy-engine/observed-capture.ts',
        'src/deployment/rollback-executor/replay-observed-refresh.ts',
      ])
    );
  });

  it.each(writers)('%s calls the expected-baseline seeder or is listed', (path) => {
    if (Object.hasOwn(UNSEEDED, path)) return;
    expect(SEEDERS.test(readFileSync(join(REPO_ROOT, path), 'utf-8'))).toBe(true);
  });

  it('lists no module that no longer writes a read', () => {
    expect(Object.keys(UNSEEDED).filter((path) => !writers.includes(path))).toEqual([]);
  });
});
