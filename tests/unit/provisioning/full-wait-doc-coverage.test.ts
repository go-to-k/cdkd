import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readWaitTable } from '../../wait-table.js';
import { companionFiles } from '../../../scripts/provider-companion-files.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const providersDir = join(repoRoot, 'src', 'provisioning', 'providers');
const deployDocPath = join(repoRoot, 'docs', 'cli-deploy.md');

function handledTypes(source: string): string[] {
  const matches = source.match(/'AWS::[A-Za-z0-9]+::[A-Za-z0-9]+'/g) ?? [];
  return [...new Set(matches.map((m) => m.slice(1, -1)))];
}

describe('--full-wait doc coverage', () => {
  const files = readdirSync(providersDir).filter((f) => f.endsWith('-provider.ts'));
  const fullWaitProviders = files
    .map((f) => ({
      file: f,
      source: [join(providersDir, f), ...companionFiles(join(providersDir, f))]
        .map((path) => readFileSync(path, 'utf8'))
        .join('\n'),
    }))
    .filter((p) => p.source.includes("process.env['CDKD_FULL_WAIT']"));

  it('finds every CDKD_FULL_WAIT-honoring provider (coverage floor)', () => {
    expect(fullWaitProviders.map((p) => p.file)).toContain('cloudfront-distribution-provider.ts');
  });

  it('documents each CDKD_FULL_WAIT provider in the cli-deploy.md wait table', () => {
    const affected = new Set(
      readWaitTable(deployDocPath)
        .filter((r) => r.fullWait.toLowerCase() !== 'same as default')
        .map((r) => r.type)
    );
    const undocumented = fullWaitProviders.filter((p) => {
      const types = handledTypes(p.source);
      // One affected handled type suffices: a provider may gate only one type's wait on
      // --full-wait.
      return !types.some((t) => affected.has(t));
    });
    expect(
      undocumented.map((p) => p.file),
      "these providers honor --full-wait but no handled type has a wait-table row whose --full-wait column differs from the default; add or correct a row"
    ).toEqual([]);
  });
});
