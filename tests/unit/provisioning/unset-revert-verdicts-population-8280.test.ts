import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { unsetRevertVerdictOf } from '../../../src/cli/commands/drift/revert-unset-keys.js';
import {
  UNSET_REVERT_VERDICTS,
  type UnsetRevertRoute,
} from '../../../src/provisioning/unset-revert-verdicts.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const ROOT = resolve(__dirname, '../../..');
const BASELINE_FILE = 'scripts/unset-revert-unmeasured-baseline.txt';
const BASELINE_PAIRS = 10844;
const BASELINE_DIGEST = '6e67e63396e3f2d1104d94d2b4562d9a0dfa870f0f3a3bd6f13cee596fc6b4d6';

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

function topLevel(snapshot: ReadonlyMap<string, ReadonlyArray<readonly string[]>>, type: string) {
  return new Set((snapshot.get(type) ?? []).filter((p) => p.length === 1).map((p) => p[0]!));
}

function population(): Map<string, { keys: string[]; provider?: ResourceProvider }> {
  const out = new Map<string, { keys: string[]; provider?: ResourceProvider }>();
  for (const [type, keys] of TOP_LEVEL_PROPERTIES) {
    const readOnly = topLevel(READ_ONLY_PATHS_SNAPSHOT, type);
    const writeOnly = topLevel(WRITE_ONLY_PATHS_SNAPSHOT, type);
    const settable = [...new Set(keys)].filter((k) => !readOnly.has(k) && !writeOnly.has(k));
    if (settable.length > 0) out.set(`cc-api ${type}`, { keys: settable.sort() });
  }
  for (const type of registry.getRegisteredTypes()) {
    if (registry.getProviderType(type) !== 'sdk') continue;
    const provider = registry.getProvider(type);
    if (typeof provider.readCurrentState !== 'function') continue;
    const keys = [...new Set(provider.getDriftReadbackKeys?.(type) ?? [])].sort();
    if (keys.length > 0) out.set(`sdk ${type}`, { keys, provider });
  }
  return out;
}

function baseline(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const line of readFileSync(join(ROOT, BASELINE_FILE), 'utf8').split('\n')) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    const [route, type, ...keys] = line.trim().split(/\s+/);
    out.set(`${route} ${type}`, keys);
  }
  return out;
}

const POPULATION = population();
const BASELINE = baseline();

function verdictOf(row: string, key: string, provider: ResourceProvider | undefined) {
  const [route, type] = row.split(' ') as [UnsetRevertRoute, string];
  return unsetRevertVerdictOf(route, type, key, provider, {});
}

describe('the unset-key revert population (#8280)', () => {
  it('uses a measured Cloud Control reset only on that route (#8040)', () => {
    const type = 'AWS::CloudWatch::Alarm';
    const key = 'ActionConfiguration';
    expect(verdictOf(`cc-api ${type}`, key, undefined)).toMatchObject({
      verdict: 'reset-by-operation',
      evidence: '#8040',
    });
    expect(verdictOf(`sdk ${type}`, key, registry.getProvider(type))).toBeUndefined();
    expect(verdictOf('cc-api AWS::ApiGateway::RestApi', 'Name', undefined)).toBeUndefined();
  });

  it('covers both routes (floors)', () => {
    const cc = [...POPULATION.keys()].filter((k) => k.startsWith('cc-api ')).length;
    const sdk = [...POPULATION.keys()].filter((k) => k.startsWith('sdk ')).length;
    expect(cc).toBeGreaterThanOrEqual(1400);
    expect(sdk).toBeGreaterThanOrEqual(140);
  });

  it('every pair has a verdict or a baseline entry, never both', () => {
    const missing: string[] = [];
    const stale: string[] = [];
    for (const [row, { keys, provider }] of POPULATION) {
      const listed = new Set(BASELINE.get(row) ?? []);
      for (const key of keys) {
        const verdict = verdictOf(row, key, provider);
        if (verdict === undefined && !listed.has(key)) missing.push(`${row} ${key}`);
        if (verdict !== undefined && listed.has(key)) stale.push(`${row} ${key}`);
      }
    }
    expect(missing, 'unmeasured pairs: measure them or add them to the baseline').toEqual([]);
    expect(stale, 'measured pairs: drop them from the baseline').toEqual([]);
  });

  it('the baseline only shrinks (an exact count a measurement lowers)', () => {
    const total = [...BASELINE.values()].reduce((n, keys) => n + keys.length, 0);
    // Shrink-only: lower with each measurement; never raise it without arguing the case in review.
    expect(total).toBe(BASELINE_PAIRS);
    const pairs = [...BASELINE]
      .flatMap(([row, keys]) => keys.map((key) => `${row} ${key}`))
      .sort()
      .join('\n');
    expect(createHash('sha256').update(pairs).digest('hex')).toBe(BASELINE_DIGEST);
  });

  it('the baseline names nothing outside the population', () => {
    const outside: string[] = [];
    for (const [row, keys] of BASELINE) {
      const inRow = new Set(POPULATION.get(row)?.keys ?? []);
      for (const key of keys) if (!inRow.has(key)) outside.push(`${row} ${key}`);
    }
    expect(outside).toEqual([]);
  });

  it('every measured row is a population pair with a well-formed verdict', () => {
    for (const route of ['cc-api', 'sdk'] as const) {
      for (const [type, rows] of UNSET_REVERT_VERDICTS[route]) {
        for (const [key, verdict] of Object.entries(rows)) {
          expect(POPULATION.get(`${route} ${type}`)?.keys, `${route} ${type} ${key}`).toContain(key);
          expect(verdict.measuredOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
          if (verdict.verdict === 'irreversible') expect(verdict.reason.length).toBeGreaterThan(20);
        }
      }
    }
  });
});
