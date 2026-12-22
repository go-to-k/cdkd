import { describe, it, expect } from 'vite-plus/test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CUSTOM_RESOURCE_RESPONSE_PREFIX } from '../../../src/state/state-prefix.js';
import { CUSTOM_RESOURCE_RESPONSE_PREFIX as VIA_STATE_FILE_KEYS } from '../../../src/cli/commands/state-file-keys.js';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');

const DEFINITION_SITE = 'src/state/state-prefix.ts';

const LITERAL = /['"`]custom-resource-responses\/?['"`]/g;

/** In a git pathspec `*` crosses `/`, while `src/***.ts` alone skips top-level files. */
function sourceFiles(): string[] {
  return execFileSync('git', ['ls-files', 'src/*.ts', 'src/**/*.ts'], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
  })
    .split('\n')
    .filter(Boolean);
}

describe('custom-resource response prefix (issue #2052)', () => {
  it('is one binding, re-exported rather than re-spelled', () => {
    expect(VIA_STATE_FILE_KEYS).toBe(CUSTOM_RESOURCE_RESPONSE_PREFIX);
    expect(CUSTOM_RESOURCE_RESPONSE_PREFIX).toBe('custom-resource-responses');
  });

  it('appears as a bare literal ONLY where it is defined', () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThan(200);
    expect(files).toContain(DEFINITION_SITE);
    expect(files).toContain('src/index.ts');
    expect(files).toContain('src/version.ts');

    const offenders: string[] = [];
    let seenAtDefinition = 0;
    for (const rel of files) {
      const hits = (readFileSync(join(REPO_ROOT, rel), 'utf-8').match(LITERAL) ?? []).length;
      if (hits === 0) continue;
      if (rel === DEFINITION_SITE) {
        seenAtDefinition += hits;
        continue;
      }
      offenders.push(`${rel} (${hits})`);
    }
    expect(seenAtDefinition).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });

  it('matches the literal in every quoting a copy could use', () => {
    for (const spelling of [
      `'custom-resource-responses'`,
      `"custom-resource-responses"`,
      '`custom-resource-responses`',
      `'custom-resource-responses/'`,
      `"custom-resource-responses/"`,
      '`custom-resource-responses/`',
    ]) {
      expect(spelling).toMatch(new RegExp(LITERAL.source));
    }
  });

  it('is the prefix the provider actually defaults to', () => {
    const provider = readFileSync(
      join(REPO_ROOT, 'src/provisioning/providers/custom-resource-provider.ts'),
      'utf-8'
    );
    expect(provider).toContain('config?.responsePrefix ?? CUSTOM_RESOURCE_RESPONSE_PREFIX');
  });
});
