import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { companionFiles } from '../../../scripts/provider-companion-files.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, '..', '..', '..');

const PATTERN_B_PROVIDER_FILES = [
  'src/provisioning/providers/iam-role-provider.ts',
  'src/provisioning/providers/iam-user-group-provider.ts',
  'src/provisioning/providers/iam-instance-profile-provider.ts',
  'src/provisioning/providers/elbv2-provider.ts',
] as const;

describe('Pattern B providers import generateResourceNameWithFallback (issue #301)', () => {
  for (const relPath of PATTERN_B_PROVIDER_FILES) {
    it(`${relPath} references generateResourceNameWithFallback`, () => {
      const absPath = join(repoRoot, relPath);
      const source = [absPath, ...companionFiles(absPath)]
        .map((p) => readFileSync(p, 'utf-8'))
        .join('\n');
      expect(
        source.includes('generateResourceNameWithFallback'),
        `${relPath} must use generateResourceNameWithFallback for user-supplied physical names. ` +
          `See issue #301 / PR #297 — reverting to raw generateResourceName would re-introduce ` +
          `the stack-name prefix on user-declared names regardless of --no-prefix-user-supplied-names.`,
      ).toBe(true);
    });
  }
});
