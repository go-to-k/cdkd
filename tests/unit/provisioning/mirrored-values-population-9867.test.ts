/**
 * go-to-k/cdkd#9060, #9700, #9867: AWS may read what one property declares back inside another, and
 * a baseline kept at the other then reports cdkd's own write as drift. From the registry schemas,
 * every pair of settable properties of a type that could be such a pair:
 *
 * - `attaches`: each lists the other's entries (a policy names its listeners, a listener its
 *   policies);
 * - `same entries`: two lists whose entries carry the same identifying member;
 * - `same member`: a top-level property and a member of another one share a name.
 *
 * A pair is handled, or a line of `scripts/mirrored-values-unmeasured-baseline.txt`: nobody measured
 * whether AWS mirrors it. An `attaches` pair must be handled. A new pair fails until it is measured,
 * or added there. A mirror under two different names, as in a Cognito user pool, is not found here.
 */
import { describe, expect, it } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CLASSIC_ELB_MIRROR_KEYS } from '../../../src/provisioning/cloud-control/elb-classic-mirrors.js';
import { MIRRORED_TOP_LEVEL_VALUES } from '../../../src/provisioning/mirrored-values.js';

type Tree = { [key: string]: Tree | string };
const root = resolve(__dirname, '../../..');
const fixture = (name: string): { types: Record<string, unknown> } =>
  JSON.parse(readFileSync(resolve(root, 'tests/fixtures', name), 'utf8')) as never;

const TREES = fixture('cfn-registry-scalar-types.json').types as Record<string, Tree>;
const READ_ONLY = fixture('cfn-registry-read-only-paths.json').types as Record<string, string[][]>;

/** Too common to say that two members hold one value. */
const GENERIC = new Set(['Arn', 'Description', 'Enabled', 'Id', 'Key', 'Name', 'Status', 'Tags', 'Type', 'Value', 'Version']);

const singular = (name: string): string => name.replace(/ies$/, 'y').replace(/([^s])s$/, '$1');
const isTree = (node: unknown): node is Tree => typeof node === 'object' && node !== null;

function membersBelow(node: Tree | string): Set<string> {
  const out = new Set<string>();
  const walk = (at: Tree | string): void => {
    if (!isTree(at)) return;
    for (const [name, child] of Object.entries(at)) {
      if (name !== '[]' && name !== '{}') out.add(name);
      walk(child);
    }
  };
  walk(node);
  return out;
}

function mirrorCandidates(tree: Tree, readOnly: readonly string[][]): Map<string, 'attaches' | 'same entries' | 'same member'> {
  const out = new Map<string, 'attaches' | 'same entries' | 'same member'>();
  const isReadOnly = (name: string): boolean => readOnly.some((path) => path.length === 1 && path[0] === name);
  const own = Object.entries(tree).filter(([name]) => !isReadOnly(name));
  const lists = own.flatMap(([name, node]) => {
    const entry = isTree(node) ? node['[]'] : undefined;
    if (!isTree(entry)) return [];
    const scalars = Object.keys(entry).filter((key) => !isTree(entry[key]));
    const names = Object.keys(entry).filter((key) => isTree(entry[key]) && typeof (entry[key] as Tree)['[]'] === 'string');
    return [{ name, scalars, names }];
  });
  for (const [i, a] of lists.entries()) {
    for (const b of lists.slice(i + 1)) {
      const lists1 = a.names.some((key) => b.scalars.includes(singular(key)));
      const lists2 = b.names.some((key) => a.scalars.includes(singular(key)));
      const shared = a.scalars.filter((key) => b.scalars.includes(key) && /(?:Name|Id|Arn)$/.test(key) && !GENERIC.has(key));
      if (lists1 && lists2) out.set(`${a.name} ~ ${b.name}`, 'attaches');
      else if (shared.length > 0) out.set(`${a.name} ~ ${b.name}`, 'same entries');
    }
  }
  for (const [name] of own) {
    if (GENERIC.has(name)) continue;
    for (const [parent, node] of own) {
      if (parent !== name && membersBelow(node).has(name)) out.set(`${name} ~ ${parent}.${name}`, 'same member');
    }
  }
  return out;
}

const CANDIDATES = new Map<string, string>(
  Object.entries(TREES).flatMap(([type, tree]) =>
    [...mirrorCandidates(tree, READ_ONLY[type] ?? [])].map(([pair, kind]) => [`${type} ${pair}`, kind] as const)
  )
);

/** Settled by `dynamodb-globaltable/mirrored-reads.ts`. */
const GLOBAL_TABLE = ['ReadOnDemandThroughputSettings', 'ReadProvisionedThroughputSettings'].map(
  (key) => `AWS::DynamoDB::GlobalTable ${key} ~ Replicas.${key}`
);
const ELB = 'AWS::ElasticLoadBalancing::LoadBalancer';
const HANDLED = new Set<string>([
  ...Object.entries(MIRRORED_TOP_LEVEL_VALUES).flatMap(([type, parents]) =>
    Object.entries(parents).flatMap(([parent, members]) =>
      Object.entries(members).map(([member, source]) => `${type} ${source} ~ ${parent}.${member}`)
    )
  ),
  ...GLOBAL_TABLE,
  ...CLASSIC_ELB_MIRROR_KEYS.flatMap((a) => CLASSIC_ELB_MIRROR_KEYS.map((b) => `${ELB} ${a} ~ ${b}`)),
]);
/** Measured: AWS does not move the one when the other is written. */
const MEASURED_APART: ReadonlySet<string> = new Set();
const unmeasured = readFileSync(resolve(root, 'scripts/mirrored-values-unmeasured-baseline.txt'), 'utf8')
  .split('\n')
  .filter((line) => line !== '' && !line.startsWith('#'));

describe('one value read back under two properties: every candidate of the registry is decided', () => {
  it('finds the mirrors measured so far', () => {
    const found = [...HANDLED].filter((row) => CANDIDATES.has(row));
    expect(found).toEqual(expect.arrayContaining([
      `${ELB} Listeners ~ Policies`,
      `${ELB} LBCookieStickinessPolicy ~ Policies`,
      `${ELB} AppCookieStickinessPolicy ~ Policies`,
      'AWS::DMS::Endpoint ServerName ~ MongoDbSettings.ServerName',
      ...GLOBAL_TABLE,
    ]));
    expect(CANDIDATES.size).toBeGreaterThan(300);
  });

  it('handles each pair where the two list each other', () => {
    const pairs = [...CANDIDATES].filter(([, kind]) => kind === 'attaches').map(([row]) => row);
    expect(pairs).toEqual([`${ELB} Listeners ~ Policies`]);
    expect(pairs.filter((row) => !HANDLED.has(row))).toEqual([]);
  });

  it('lists every other pair as handled or unmeasured', () => {
    const open = [...CANDIDATES.keys()]
      .filter((row) => !HANDLED.has(row) && !MEASURED_APART.has(row))
      .sort();
    expect(
      open.filter((row) => !unmeasured.includes(row)),
      'new pairs: measure whether AWS reads the value back at both, or add them to scripts/mirrored-values-unmeasured-baseline.txt'
    ).toEqual([]);
    expect(unmeasured.filter((row) => !open.includes(row)), 'stale lines').toEqual([]);
  });
});
