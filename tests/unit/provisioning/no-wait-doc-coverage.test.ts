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

describe('--no-wait doc coverage', () => {
  const files = readdirSync(providersDir).filter((f) => f.endsWith('-provider.ts'));
  const noWaitProviders = files
    .map((f) => ({
      file: f,
      source: [join(providersDir, f), ...companionFiles(join(providersDir, f))]
        .map((path) => readFileSync(path, 'utf8'))
        .join('\n'),
    }))
    .filter((p) => p.source.includes("process.env['CDKD_NO_WAIT']"));

  it('finds every CDKD_NO_WAIT-honoring provider (coverage floor)', () => {
    expect(noWaitProviders.length).toBeGreaterThanOrEqual(9);
  });

  it('documents each CDKD_NO_WAIT provider in the cli-deploy.md wait table', () => {
    const rowTypes = new Set(readWaitTable(deployDocPath).map((r) => r.type));
    const undocumented = noWaitProviders.filter((p) => {
      const types = handledTypes(p.source);
      // One documented type suffices: a provider may gate only one of its handled types on
      // `--no-wait`.
      return !types.some((t) => rowTypes.has(t));
    });
    expect(
      undocumented.map((p) => p.file),
      'these providers honor --no-wait but no handled type appears in the cli-deploy.md wait table; add a row'
    ).toEqual([]);
  });
});
