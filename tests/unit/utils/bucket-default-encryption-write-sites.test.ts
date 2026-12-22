/**
 * Providers are exempt: they write template-declared encryption on the user's own buckets, not
 * cdkd-owned ones.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vite-plus/test';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const HELPER = 'src/utils/bucket-default-encryption.ts';
const PROVIDERS = 'src/provisioning/providers/';
const ROUTED_CALLERS = [
  'src/cli/commands/bootstrap-state-bucket.ts',
  'src/assets/asset-storage/ensure.ts',
  'src/cli/commands/state-migrate.ts',
];

function srcFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...srcFiles(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

const files = srcFiles(join(repoRoot, 'src')).map((f) => ({
  path: relative(repoRoot, f).split('\\').join('/'),
  text: readFileSync(f, 'utf8'),
}));

describe('default-encryption write sites (go-to-k/cdkd#8828)', () => {
  it('names the S3 operation only in the helper and the template-driven providers', () => {
    const writers = files.filter((f) => /PutBucketEncryption/i.test(f.text)).map((f) => f.path);
    expect(writers).toContain(HELPER);
    expect(writers.some((p) => p.startsWith(PROVIDERS))).toBe(true);
    expect(writers.filter((p) => p !== HELPER && !p.startsWith(PROVIDERS))).toEqual([]);
  });

  it.each(ROUTED_CALLERS)('%s writes through applyBucketDefaultEncryption', (path) => {
    const file = files.find((f) => f.path === path);
    expect(file, `${path} is missing`).toBeDefined();
    expect(file!.text).toMatch(/\bapplyBucketDefaultEncryption\(/);
  });
});
