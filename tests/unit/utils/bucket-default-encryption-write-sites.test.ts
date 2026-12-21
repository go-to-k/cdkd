/**
 * Fence for go-to-k/cdkd#8828: every write of a cdkd-owned bucket's default
 * encryption goes through `applyBucketDefaultEncryption`
 * (src/utils/bucket-default-encryption.ts), which keeps a KMS default the
 * bucket already has. Three hand-written `PutBucketEncryption` calls (the
 * state bucket under `bootstrap --force`, the asset bucket under
 * `bootstrap --force`, the `state migrate` destination) each wrote SSE-S3
 * over the user's KMS key.
 *
 * The population is every `src/**` file naming the S3 operation. Exempt:
 * the helper itself, and `src/provisioning/providers/**`, whose S3 bucket
 * providers write the encryption a CDK app's TEMPLATE declares for the user's
 * own bucket, not a cdkd-owned one.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vite-plus/test';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const HELPER = 'src/utils/bucket-default-encryption.ts';
const PROVIDERS = 'src/provisioning/providers/';
/** The write sites routed through the helper; each must keep calling it. */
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
    // Floors: the scan sees the helper and at least one provider, so an empty
    // result cannot pass as "no violations".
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
