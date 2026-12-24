import { describe, expect, it } from 'vite-plus/test';
import { redactDriftChanges } from '../../../src/cli/commands/drift/redaction.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';

const SECRET = 'cdkd-9174-plaintext';
const EXPR = '{{resolve:secretsmanager:cdkd-9174:SecretString:password}}';

function dropsAbsentLeaf(keys: readonly string[], writeOnlyPaths: ReadonlyArray<readonly string[]>) {
  const path = keys.join('.');
  const { changes, maskedPaths } = redactDriftChanges(
    [{ path, stateValue: SECRET, awsValue: undefined }],
    new Map([[SECRET, EXPR]]),
    new Set([path]),
    new Set(),
    {},
    writeOnlyPaths
  );
  return { dropped: changes.length === 0, masked: maskedPaths.has(path), changes };
}

// Every object-chain write-only path in the registry snapshot: `*` paths never reach an exact
// secret leaf, since the comparator compares arrays whole.
const cases = [...WRITE_ONLY_PATHS_SNAPSHOT].flatMap(([type, paths]) =>
  paths
    .filter((path) => path.length > 0 && !path.includes('*'))
    .map((path) => ({ type, path, paths }))
);

describe('an absent secret-reference leaf is dropped only at or under a write-only path (#9174)', () => {
  it('walks a non-trivial population', () => {
    expect(cases.length).toBeGreaterThan(500);
    expect(cases.some((c) => c.path.length > 1)).toBe(true);
  });

  it('drops the leaf at every write-only path, and at a member under one', () => {
    const wrong = cases.filter(
      ({ path, paths }) =>
        !dropsAbsentLeaf(path, paths).dropped || !dropsAbsentLeaf([...path, 'Member'], paths).dropped
    );
    expect(wrong.map((c) => `${c.type} ${c.path.join('.')}`)).toEqual([]);
  });

  it('reports a readable sibling leaf of each write-only path, masked and refused by --accept', () => {
    const wrong = cases.filter(({ path, paths }) => {
      const sibling = [...path.slice(0, -1), `${path.at(-1)}Readable`];
      if (paths.some((p) => p.every((segment, i) => segment === sibling[i]))) return false;
      const { dropped, masked, changes } = dropsAbsentLeaf(sibling, paths);
      return dropped || !masked || JSON.stringify(changes).includes(SECRET);
    });
    expect(wrong.map((c) => `${c.type} ${c.path.join('.')}`)).toEqual([]);
  });

  it('reports the leaf of a type with no write-only paths, or one the snapshot does not know', () => {
    expect(dropsAbsentLeaf(['Environment', 'Variables', 'WHOLE'], []).dropped).toBe(false);
    expect(dropsAbsentLeaf(['Environment', 'Variables', 'WHOLE'], []).masked).toBe(true);
  });

  it('does not treat a write-only path as covering its ancestor or a prefix-named key', () => {
    expect(dropsAbsentLeaf(['Code'], [['Code', 'ZipFile']]).dropped).toBe(false);
    expect(dropsAbsentLeaf(['MasterUserPasswordX'], [['MasterUserPassword']]).dropped).toBe(false);
  });

  it('matches a dotted key by its keys, not by the joined path', () => {
    const { changes } = redactDriftChanges(
      [{ path: 'P.a.b', keys: ['P', 'a.b'], stateValue: SECRET, awsValue: undefined }],
      new Map([[SECRET, EXPR]]),
      new Set(['P.a.b']),
      new Set(),
      {},
      [['P', 'a.b']]
    );
    expect(changes).toEqual([]);
  });
});
