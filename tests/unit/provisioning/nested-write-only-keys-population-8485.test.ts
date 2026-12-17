import { describe, it, expect } from 'vite-plus/test';
import { keysCarryingNoWriteOnlyValue } from '../../../src/provisioning/cloud-control/nested-write-only-keys.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { writeOnlyKeysKeptWhenOmittedTable } from '../../../src/provisioning/write-only-properties.js';

/**
 * go-to-k/cdkd#8485 over the whole committed snapshot: every type/key pair
 * write-only only through a nested member is left out exactly when its value
 * holds none of the key's write-only paths and the snapshot proves the read
 * model returns it; a top-level write-only key never is.
 */

type Bag = Record<string, unknown>;

/** A value holding a leaf at `path` (`*` an array element). */
function valueAt(path: readonly string[]): unknown {
  if (path.length === 0) return 'v';
  const [segment, ...rest] = path;
  return segment === '*' ? [valueAt(rest)] : { [segment!]: valueAt(rest) };
}

/** A value of the same shape as `path`'s first step, holding no write-only path. */
function readableValue(paths: ReadonlyArray<readonly string[]>): unknown {
  return paths[0]![1] === '*' ? [{ CdkdReadable: 'v' }] : { CdkdReadable: 'v' };
}

const nestedOnly: Array<{ type: string; key: string; paths: ReadonlyArray<readonly string[]> }> = [];
const topLevel: Array<{ type: string; key: string }> = [];
for (const [type, paths] of WRITE_ONLY_PATHS_SNAPSHOT) {
  for (const key of new Set(paths.map((p) => p[0]!))) {
    const under = paths.filter((p) => p[0] === key);
    if (under.some((p) => p.length === 1)) topLevel.push({ type, key });
    else nestedOnly.push({ type, key, paths: under });
  }
}

describe('keysCarryingNoWriteOnlyValue over the write-only snapshot (go-to-k/cdkd#8485)', () => {
  it('sees the population the issue counted', () => {
    expect(nestedOnly.length).toBe(124);
    expect(new Set(nestedOnly.map((p) => p.type)).size).toBe(95);
    expect(topLevel.length).toBeGreaterThan(500);
  });

  it('re-adds a key the kept-when-omitted table names, as #6788 / #8085 measured it', () => {
    const named = nestedOnly.filter(({ type, key }) => {
      const t = writeOnlyKeysKeptWhenOmittedTable().get(type);
      return t?.row.has(key) === true || t?.measuredBeside.has(key) === true;
    });
    expect(named.map(({ type, key }) => `${type} ${key}`).sort()).toEqual([
      'AWS::DMS::Endpoint MicrosoftSqlServerSettings',
      'AWS::DMS::Endpoint OracleSettings',
      'AWS::EC2::VPNConnection VpnTunnelOptionsSpecifications',
      'AWS::KinesisAnalyticsV2::Application ApplicationConfiguration',
      'AWS::Lambda::Function Code',
      'AWS::Synthetics::Canary Code',
      'AWS::Synthetics::Canary RunConfig',
    ]);
    for (const { type, key, paths } of named) {
      const properties: Bag = { [key]: readableValue(paths) };
      expect(keysCarryingNoWriteOnlyValue(type, properties, { observedBeforeUpdate: properties }).has(key)).toBe(false);
    }
  });

  it('leaves out each other nested-only key whose value holds no write-only member', () => {
    const missed = nestedOnly.filter(({ type, key, paths }) => {
      const t = writeOnlyKeysKeptWhenOmittedTable().get(type);
      if (t?.row.has(key) === true || t?.measuredBeside.has(key) === true) return false;
      const value = readableValue(paths);
      const properties: Bag = { [key]: value };
      return !keysCarryingNoWriteOnlyValue(type, properties, { observedBeforeUpdate: { [key]: value } }).has(key);
    });
    expect(missed).toEqual([]);
  });

  it('re-adds each nested-only key holding any one of its write-only paths', () => {
    const leftOut = nestedOnly.flatMap(({ type, key, paths }) =>
      paths
        .filter((path) => {
          const properties: Bag = { [key]: valueAt(path.slice(1)) };
          const context = { observedBeforeUpdate: { [key]: properties[key] } };
          return keysCarryingNoWriteOnlyValue(type, properties, context).has(key);
        })
        .map((path) => `${type} ${path.join('.')}`)
    );
    expect(leftOut).toEqual([]);
  });

  it('re-adds every key without the snapshot, or with the read model proven to omit it', () => {
    for (const { type, key, paths } of nestedOnly) {
      const properties: Bag = { [key]: readableValue(paths) };
      expect(keysCarryingNoWriteOnlyValue(type, properties, undefined).size).toBe(0);
      expect(keysCarryingNoWriteOnlyValue(type, properties, { observedBeforeUpdate: {} }).size).toBe(0);
      const omitted = { observedBeforeUpdate: properties, readModelOmittedKeys: [key] };
      expect(keysCarryingNoWriteOnlyValue(type, properties, omitted).has(key)).toBe(false);
    }
  });

  it('never leaves out a top-level write-only key', () => {
    const leftOut = topLevel.filter(({ type, key }) => {
      const properties: Bag = { [key]: { CdkdReadable: 'v' } };
      return keysCarryingNoWriteOnlyValue(type, properties, { observedBeforeUpdate: properties }).has(key);
    });
    expect(leftOut).toEqual([]);
  });
});
