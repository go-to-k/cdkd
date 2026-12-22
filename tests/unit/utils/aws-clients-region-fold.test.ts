import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';
import { AwsClients } from '../../../src/utils/aws-clients.js';
import { canonicalizeRegion } from '../../../src/utils/aws-partition.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const AWS_CLIENTS_PATH = join(REPO_ROOT, 'src', 'utils', 'aws-clients.ts');

describe('AwsClients folds its configured region', () => {
  it('folds an upper-cased region handed to the constructor', () => {
    expect(new AwsClients({ region: 'US-EAST-1' }).configuredRegion).toBe('us-east-1');
  });

  it('folds a mixed-case NON-commercial region, where the partition also turns on it', () => {
    expect(new AwsClients({ region: 'CN-North-1' }).configuredRegion).toBe('cn-north-1');
  });

  it('leaves an already-canonical region byte-identical', () => {
    expect(new AwsClients({ region: 'ap-northeast-1' }).configuredRegion).toBe('ap-northeast-1');
  });

  it('keeps an ABSENT region absent — undefined is a distinct answer from any region', () => {
    expect(new AwsClients({}).configuredRegion).toBeUndefined();
    expect(new AwsClients({ profile: 'p' }).configuredRegion).toBeUndefined();
  });

  it('reaches the CONSTRUCTED client, not just the reported config', async () => {
    const clients = new AwsClients({ region: 'US-WEST-2' });
    try {
      await expect(clients.s3.config.region()).resolves.toBe('us-west-2');
    } finally {
      clients.destroy();
    }
  });

  it('agrees with canonicalizeRegion, which it may not import (see foldRegion)', () => {
    for (const spelling of [
      'US-EAST-1',
      'us-east-1',
      'CN-North-1',
      'eu-west-3',
      'US-GOV-WEST-1',
      'eusc-de-east-1',
      'AP-Southeast-4',
    ]) {
      expect(new AwsClients({ region: spelling }).configuredRegion).toBe(
        canonicalizeRegion(spelling)
      );
    }
  });
});

/**
 * Scripts load aws-clients.ts under node type stripping, so all transitive relative imports must
 * resolve literally.
 */
describe('aws-clients.ts stays resolvable under node type stripping', () => {
  function relativeSpecifiers(source: string): string[] {
    const found = [
      ...source.matchAll(/^\s*(?:import|export)[^\n]*?from\s+'(\.[^']*)'/gm),
      ...source.matchAll(/^\s*import\s+'(\.[^']*)'/gm),
      ...source.matchAll(/\bimport\s*\(\s*'(\.[^']*)'/g),
    ].map((m) => m[1]!);
    return [...new Set(found)];
  }

  function walkClosure(entry: string): { files: string[]; unresolved: string[] } {
    const files: string[] = [];
    const unresolved: string[] = [];
    const seen = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
      const file = queue.shift()!;
      if (seen.has(file)) continue;
      seen.add(file);
      files.push(file);
      for (const spec of relativeSpecifiers(readFileSync(file, 'utf8'))) {
        const target = join(dirname(file), spec);
        if (!existsSync(target)) {
          unresolved.push(`${relative(REPO_ROOT, file)} -> ${spec}`);
          continue;
        }
        queue.push(target);
      }
    }
    return { files, unresolved };
  }

  const closure = walkClosure(AWS_CLIENTS_PATH);

  it('resolves every relative import in the closure, not just this file\'s own', () => {
    expect(closure.unresolved).toEqual([]);
  });

  it('walks past the entry file — the transitive half is what a spelling check missed', () => {
    expect(closure.files.length).toBeGreaterThanOrEqual(3);
  });

  it('still reads the entry file rather than matching nothing', () => {
    const source = readFileSync(AWS_CLIENTS_PATH, 'utf8');
    const packageImports = [...source.matchAll(/^\s*import[^\n]*?from\s+'([^.'][^']*)'/gm)];
    expect(packageImports.length).toBeGreaterThan(10);
  });

  it('reports a `.js`-spelled relative import — the failure it exists to catch', () => {
    expect(relativeSpecifiers("import { x } from './aws-client-defaults.js';")).toEqual([
      './aws-client-defaults.js',
    ]);
    expect(existsSync(join(dirname(AWS_CLIENTS_PATH), './aws-client-defaults.js'))).toBe(false);
    expect(existsSync(join(dirname(AWS_CLIENTS_PATH), './aws-client-defaults.ts'))).toBe(true);
  });

  it('sees a side-effect import and a dynamic import, not only `from`', () => {
    expect(relativeSpecifiers("import './side.js';")).toEqual(['./side.js']);
    expect(relativeSpecifiers("const m = await import('./dyn.js');")).toEqual(['./dyn.js']);
    expect(relativeSpecifiers(' * `./aws-partition.js` import here is fine')).toEqual([]);
  });
});
