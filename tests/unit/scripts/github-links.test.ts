import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { githubTree, githubBlob } from '../../../scripts/github-links.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const GENERATORS = [
  'scripts/build-cli-flag-coverage-matrix.ts',
  'scripts/build-integ-coverage-matrix.ts',
  'scripts/build-scenario-coverage-matrix.ts',
];

describe('github-links', () => {
  it('builds a tree URL for a directory and a blob URL for a file', () => {
    expect(githubTree('tests/integration/lambda/')).toBe(
      'https://github.com/go-to-k/cdkd/tree/main/tests/integration/lambda/'
    );
    expect(githubBlob('src/provisioning/register-providers.ts')).toBe(
      'https://github.com/go-to-k/cdkd/blob/main/src/provisioning/register-providers.ts'
    );
  });

  it('no matrix generator hardcodes the GitHub host', () => {
    const offenders = GENERATORS.filter((f) =>
      readFileSync(join(repoRoot, f), 'utf8').includes('https://github.com/')
    );
    expect(
      offenders,
      'these generators hardcode the GitHub host; call githubTree / githubBlob so a rename moves one line, not eight'
    ).toEqual([]);

    expect(GENERATORS.length).toBe(3);
    for (const f of GENERATORS) {
      expect(
        readFileSync(join(repoRoot, f), 'utf8'),
        `${f} no longer calls the link helpers — has it stopped emitting links?`
      ).toMatch(/github(Tree|Blob)\(/);
    }
  });
});
