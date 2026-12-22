/**
 * A missing property is outside this reference; a null entry is in the unmeasured baseline. Keep
 * verdicts and qualifications intact.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  CC_TOP_LEVEL_REMOVALS,
  CcRemovalMeasurement,
} from '../src/provisioning/cc-top-level-removals.js';

export interface RemovalType {
  type: string;
  sdk: boolean;
  properties: Record<string, CcRemovalMeasurement | null>;
}

export function buildReference(
  measured: typeof CC_TOP_LEVEL_REMOVALS,
  baseline: string,
  sdkTypes: ReadonlySet<string>
): RemovalType[] {
  const types = new Map<string, Map<string, CcRemovalMeasurement | null>>();
  for (const [type, properties] of measured) {
    types.set(type, new Map(Object.entries(properties)));
  }
  for (const line of baseline.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const [type, ...keys] = line.split(' ');
    if (!type || !keys.length || keys.includes(''))
      throw new Error(`Invalid removal baseline: ${line}`);
    const entries = types.get(type) ?? new Map<string, CcRemovalMeasurement | null>();
    for (const key of keys) {
      if (entries.has(key)) throw new Error(`Duplicate removal: ${type}.${key}`);
      entries.set(key, null);
    }
    types.set(type, entries);
  }
  return [...types.keys()].sort().map((type) => {
    const entries = types.get(type)!;
    return {
      type,
      sdk: sdkTypes.has(type),
      properties: Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    };
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The ledger uses .js import specifiers, so load it with Vite's TypeScript resolver, without any
  // site or CLI config.
  const { runnerImport } = await import('vite-plus');
  const { module: ledger } = await runnerImport<
    typeof import('../src/provisioning/cc-top-level-removals.js')
  >('./src/provisioning/cc-top-level-removals.ts', { configFile: false });
  const coverage = JSON.parse(readFileSync('docs/_generated/provider-coverage.json', 'utf8')) as {
    tier1: string[];
  };
  const data = buildReference(
    ledger.CC_TOP_LEVEL_REMOVALS,
    readFileSync('scripts/cc-top-level-removal-unmeasured-baseline.txt', 'utf8'),
    new Set(coverage.tier1)
  );
  writeFileSync(
    'docs/_generated/property-removals.json',
    '[\n' + data.map((entry) => JSON.stringify(entry)).join(',\n') + '\n]\n'
  );
}
