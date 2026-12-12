/**
 * The population of Cloud Control write-only top-level removals
 * (go-to-k/cdkd#8081): every write-only top-level key of every Cloud Control
 * type, each decided.
 *
 * - The population is derived from committed snapshots, never from the
 *   ledger: the tier-2 (Cloud Control) types of
 *   `docs/_generated/provider-coverage.json`, and per type the first segment
 *   of every write-only path of `WRITE_ONLY_PATHS_SNAPSHOT` (the keys
 *   `CloudControlProvider.update` strips, a key holding a nested write-only
 *   member included), minus the top-level create-only and read-only ones.
 * - Every row is a write-only delete parameter, a measured row of
 *   `CC_WRITE_ONLY_REMOVALS` or of #8040's `CC_TOP_LEVEL_REMOVALS` (which then
 *   decides it), a removal the top-level required pre-flight decides
 *   (go-to-k/cdkd#8100), or named in {@link BASELINE_FILE} (refused,
 *   unmeasured), and nothing else is named there. A write-only property a
 *   snapshot refresh adds fails, naming the exact `<Type>.<Property>`, until
 *   it is decided.
 * - Every row is driven through the deploy's finder, which refuses exactly
 *   the refused ones, and only on a Cloud Control route.
 * - One ledger per (type, property): no `CC_TOP_LEVEL_REMOVALS` row (#8040)
 *   is a key this ledger owns.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  CC_WRITE_ONLY_REMOVALS,
  ccWriteOnlyRemovalBlockingReason,
  ccWriteOnlyRemovalLedgerOwns,
  decideCcWriteOnlyRemoval,
  findCcWriteOnlyRemovalRefusals,
  renderCcWriteOnlyRemovalRefusal,
  swapKeyDeclared,
} from '../../../src/provisioning/cc-write-only-removals.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  topLevelRequiredDecides,
} from '../../../src/provisioning/cc-top-level-removals.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

const ROOT = resolve(__dirname, '../../..');
const BASELINE_FILE = 'scripts/cc-write-only-removal-refused-baseline.txt';

const readJson = (path: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(ROOT, path), 'utf8')) as Record<string, unknown>;
type Paths = Record<string, ReadonlyArray<readonly string[]>>;
const tier2 = (readJson('docs/_generated/provider-coverage.json')['tier2'] as unknown[]).map((t) =>
  typeof t === 'string' ? t : (t as { type: string }).type
);
const pathSets = (file: string): Paths => readJson(`tests/fixtures/${file}`)['types'] as Paths;
const createOnly = pathSets('cfn-registry-create-only-paths.json');
const readOnly = pathSets('cfn-registry-read-only-paths.json');
const topLevelOnly = (paths: ReadonlyArray<readonly string[]> | undefined): Set<string> =>
  new Set((paths ?? []).filter((p) => p.length === 1).map((p) => p[0]!));

/** `Type.Property` keys of the population. */
const population: string[] = [];
for (const type of tier2) {
  const fixed = new Set([...topLevelOnly(createOnly[type]), ...topLevelOnly(readOnly[type])]);
  const keys = new Set((WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).map((p) => p[0]!));
  for (const key of [...keys].sort()) if (!fixed.has(key)) population.push(`${type}.${key}`);
}
const split = (key: string): [string, string] => {
  const dot = key.lastIndexOf('.');
  return [key.slice(0, dot), key.slice(dot + 1)];
};

function parseBaseline(text: string): { keys: Set<string>; body: string[] } {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const body = lines.filter((line) => !line.startsWith('#'));
  const keys = new Set<string>();
  for (const line of body) {
    const [type, ...props] = line.split(' ');
    if (!/^[A-Za-z0-9]+(?:::[A-Za-z0-9]+)+$/.test(type ?? '') || props.length === 0) {
      throw new Error(`${BASELINE_FILE} is malformed: ${line}`);
    }
    for (const prop of props) keys.add(`${type}.${prop}`);
  }
  return { keys, body };
}
const baseline = parseBaseline(readFileSync(join(ROOT, BASELINE_FILE), 'utf8'));

/** The finder's view of one row: an in-place update removing a recorded value. */
function refusedByFinder(type: string, property: string, viaCloudControl: boolean): boolean {
  const change: ResourceChange = {
    logicalId: 'R',
    resourceType: type,
    changeType: 'UPDATE',
    propertyChanges: [
      { path: property, oldValue: 'v', newValue: undefined, requiresReplacement: false },
    ],
  } as ResourceChange;
  const record = { resourceType: type, physicalId: 'p', properties: { [property]: 'v' } };
  return (
    findCcWriteOnlyRemovalRefusals({
      changes: new Map([['R', change]]),
      stateResources: { R: record as unknown as ResourceState },
      routesToCloudControl: () => viaCloudControl,
    }).length === 1
  );
}

describe('Cloud Control write-only removal population (#8081)', () => {
  it('reads a population of the size the snapshots carry (a floor, so a dead parser fails)', () => {
    expect(tier2.length).toBeGreaterThanOrEqual(1500);
    expect(population.length).toBeGreaterThanOrEqual(550);
    // The measured instance, and a key holding only a nested write-only member.
    expect(population).toContain('AWS::Cassandra::Table.ReplicaSpecifications');
    expect(population).toContain('AWS::Backup::BackupVault.LockConfiguration');
  });

  it('decides every row: a delete parameter, a measured row, or a refused baseline name', () => {
    const undecided: string[] = [];
    const refusedUnmeasured = new Set<string>();
    for (const key of population) {
      const [type, property] = split(key);
      const decision = decideCcWriteOnlyRemoval(type, property);
      const row = CC_TOP_LEVEL_REMOVALS.get(type)?.[property];
      const byOtherLedger =
        (row !== undefined && row.verdict !== 'reset') || topLevelRequiredDecides(type, property);
      expect(ccWriteOnlyRemovalLedgerOwns(type, property)).toBe(!byOtherLedger);
      const measured = CC_WRITE_ONLY_REMOVALS.get(type)?.[property] !== undefined;
      if (decision.refused && !measured) refusedUnmeasured.add(key);
      else if (!decision.refused && decision.why === 'not-owned' && !byOtherLedger) {
        undecided.push(key);
      }
    }
    expect(undecided).toEqual([]);
    const missing = [...refusedUnmeasured].filter((key) => !baseline.keys.has(key)).sort();
    const stale = [...baseline.keys].filter((key) => !refusedUnmeasured.has(key)).sort();
    expect(
      missing,
      `Write-only removals cdkd refuses that ${BASELINE_FILE} does not name. Measure each against ` +
        `CloudFormation and add a row to CC_WRITE_ONLY_REMOVALS ` +
        `(src/provisioning/cc-write-only-removals.ts), or add it by name to the baseline:`
    ).toEqual([]);
    expect(stale, `${BASELINE_FILE} names rows that are decided otherwise or gone:`).toEqual([]);
    // Most rows are refused; a few are delete parameters or measured.
    // 499 on 2026-12-12, after the top-level required pre-flight took 31 (#8100).
    expect(refusedUnmeasured.size).toBeGreaterThanOrEqual(450);
    expect(population.length - refusedUnmeasured.size).toBeGreaterThanOrEqual(15);
  });

  it('refuses exactly the refused rows through the finder, only on a Cloud Control route', () => {
    const wrong: string[] = [];
    for (const key of population) {
      const [type, property] = split(key);
      const refused = decideCcWriteOnlyRemoval(type, property).refused;
      if (refusedByFinder(type, property, true) !== refused) wrong.push(`${key} (cc)`);
      if (refusedByFinder(type, property, false)) wrong.push(`${key} (sdk)`);
    }
    expect(wrong).toEqual([]);
  });

  it('holds every measured row to a key this ledger owns (a tier-1 type on a cc-api record included)', () => {
    const rows = [...CC_WRITE_ONLY_REMOVALS].flatMap(([type, props]) =>
      Object.keys(props).map((property) => [type, property] as const)
    );
    expect(rows.length).toBeGreaterThanOrEqual(11);
    expect(
      rows.filter(([type, property]) => !ccWriteOnlyRemovalLedgerOwns(type, property))
    ).toEqual([]);
  });

  it('leaves a write-only row #8040 measured as kept or refused to #8040 (one ledger per row)', () => {
    const writeOnlyRows = [...CC_TOP_LEVEL_REMOVALS].flatMap(([type, props]) =>
      Object.entries(props)
        .filter(([property]) => population.includes(`${type}.${property}`))
        .map(([property, m]) => [type, property, m.verdict] as const)
    );
    // #8040's batches measured these (EC2 LaunchTemplate and Synthetics rows among them).
    expect(writeOnlyRows.length).toBeGreaterThanOrEqual(17);
    for (const [type, property, verdict] of writeOnlyRows) {
      // A `reset` row rests on a `remove` cdkd never sends for a write-only key: moved here.
      expect(verdict).not.toBe('reset');
      expect(ccWriteOnlyRemovalLedgerOwns(type, property)).toBe(false);
    }
  });

  it('leaves a required row the top-level pre-flight decides to it, never to a ledger (#8100)', () => {
    const decided = population.filter((key) => topLevelRequiredDecides(...split(key)));
    // The two write-only rows #8040 had recorded as required, now folded.
    expect(decided).toEqual(
      expect.arrayContaining([
        'AWS::EC2::LaunchTemplate.LaunchTemplateData',
        'AWS::ElasticLoadBalancingV2::ListenerRule.Actions',
      ])
    );
    for (const key of decided) {
      const [type, property] = split(key);
      expect(ccWriteOnlyRemovalLedgerOwns(type, property), key).toBe(false);
      expect(CC_TOP_LEVEL_REMOVALS.get(type)?.[property], key).toBeUndefined();
      expect(refusedByFinder(type, property, true), key).toBe(false);
    }
  });

  it.each([
    ['AWS::EC2::LaunchTemplate', 'VersionDescription'],
    ['AWS::Synthetics::Canary', 'StartCanaryAfterCreation'],
  ])('the moved #8040 reset row %s.%s keeps the deploy\'s verdict: not refused', (type, property) => {
    const row = CC_WRITE_ONLY_REMOVALS.get(type)?.[property];
    expect(row).toMatchObject({ verdict: 'no-op-cfn-parity', evidence: '#8040' });
    expect(ccWriteOnlyRemovalLedgerOwns(type, property)).toBe(true);
    expect(refusedByFinder(type, property, true)).toBe(false);
    // #8040's finder never refuses a removal it does not hold as refuse-cfn-fails.
    expect(CC_TOP_LEVEL_REMOVALS.get(type)?.[property]).toBeUndefined();
  });

  it('keeps the baseline sorted and one line per type', () => {
    const byType = new Map<string, string[]>();
    for (const key of [...baseline.keys].sort()) {
      const [type, property] = split(key);
      byType.set(type, [...(byType.get(type) ?? []), property]);
    }
    const rendered = [...byType.keys()]
      .sort()
      .map((type) => `${type} ${byType.get(type)!.sort().join(' ')}`);
    expect(baseline.body).toEqual(rendered);
  });
});

describe('findCcWriteOnlyRemovalRefusals gates (#8081)', () => {
  const TYPE = 'AWS::Cassandra::Table';
  const change = (overrides: Partial<ResourceChange> = {}): ResourceChange =>
    ({
      logicalId: 'R',
      resourceType: TYPE,
      changeType: 'UPDATE',
      propertyChanges: [
        { path: 'ReplicaSpecifications', oldValue: 'v', newValue: undefined, requiresReplacement: false },
      ],
      ...overrides,
    }) as ResourceChange;
  const record = (overrides: Record<string, unknown> = {}): ResourceState =>
    ({
      resourceType: TYPE,
      physicalId: 'p',
      properties: { ReplicaSpecifications: [{ Region: 'us-west-2' }] },
      ...overrides,
    }) as unknown as ResourceState;
  const find = (c: ResourceChange, r: ResourceState | undefined, extra = {}) => {
    const route = vi.fn().mockReturnValue(true);
    const out = findCcWriteOnlyRemovalRefusals({
      changes: new Map([['R', c]]),
      stateResources: r === undefined ? {} : { R: r },
      routesToCloudControl: route,
      ...extra,
    });
    return { out, route };
  };

  it('refuses the removal, naming the measured row', () => {
    const { out, route } = find(change(), record());
    expect(out).toHaveLength(1);
    expect(out[0]!.measurement?.evidence).toBe('#8081');
    expect(route).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a CREATE', change({ changeType: 'CREATE' }), record()],
    ['no record', change(), undefined],
    ['a record of another type', change(), record({ resourceType: 'AWS::Other::Type' })],
    ['an empty recorded value', change(), record({ properties: { ReplicaSpecifications: [] } })],
    ['a null recorded value', change(), record({ properties: { ReplicaSpecifications: null } })],
    [
      'a declared value',
      change({
        propertyChanges: [
          { path: 'ReplicaSpecifications', oldValue: 'v', newValue: [], requiresReplacement: false },
        ],
      }),
      record(),
    ],
    [
      'a certain replacement',
      change({
        propertyChanges: [
          ...change().propertyChanges!,
          { path: 'TableName', oldValue: 'a', newValue: 'b', requiresReplacement: true },
        ],
      }),
      record(),
    ],
  ])('does not refuse %s, and asks no route', (_label, c, r) => {
    const { out, route } = find(c, r);
    expect(out).toEqual([]);
    expect(route).not.toHaveBeenCalled();
  });

  it('does not refuse a --recreate-via-* target', () => {
    expect(find(change(), record(), { recreateTargetIds: new Set(['R']) }).out).toEqual([]);
  });

  it('renders names, never values', () => {
    const { out } = find(change(), record());
    const text = renderCcWriteOnlyRemovalRefusal(out, 'S');
    expect(text).toContain('Refusing to deploy S: a write-only property removal cannot be applied.');
    expect(text).not.toContain('us-west-2');
    expect(ccWriteOnlyRemovalBlockingReason(out[0]!)).toContain('before any AWS call');
  });
});

describe('a swap row is not refused only while its new key is declared (#8081)', () => {
  const TYPE = 'AWS::Redshift::Cluster';
  const table = new Map([
    [
      TYPE,
      {
        MasterUserPassword: {
          verdict: 'no-op-cfn-parity' as const,
          measuredOn: '2026-12-12',
          evidence: '#8081',
          onlyWhileDeclared: ['ManageMasterPassword'],
        },
      },
    ],
  ]);
  const run = (desired: Record<string, unknown>) =>
    findCcWriteOnlyRemovalRefusals({
      changes: new Map([
        [
          'R',
          {
            logicalId: 'R',
            resourceType: TYPE,
            changeType: 'UPDATE',
            desiredProperties: desired,
            propertyChanges: [
              { path: 'MasterUserPassword', oldValue: 'p', newValue: undefined, requiresReplacement: false },
            ],
          } as ResourceChange,
        ],
      ]),
      stateResources: {
        R: { resourceType: TYPE, physicalId: 'c', properties: { MasterUserPassword: 'p' } } as never,
      },
      routesToCloudControl: () => true,
      table,
    });

  it('passes beside the declared new key', () => {
    expect(run({ ManageMasterPassword: true })).toEqual([]);
  });

  it('is refused without it, as an unmeasured row', () => {
    expect(run({})).toHaveLength(1);
    expect(run({ ManageMasterPassword: null })).toHaveLength(1);
  });
});

describe('swapKeyDeclared (#8081)', () => {
  it.each([
    [{ ManageAdminPassword: true }, 'ManageAdminPassword', true],
    [{ ManageAdminPassword: false }, 'ManageAdminPassword', false],
    [{ ManageAdminPassword: 'false' }, 'ManageAdminPassword', false],
    [{ ManageAdminPassword: 'False' }, 'ManageAdminPassword', false],
    [{ ManageAdminPassword: null }, 'ManageAdminPassword', false],
    [{}, 'ManageAdminPassword', false],
    [{ PostgreSqlSettings: { SecretsManagerSecretId: 'arn' } }, 'PostgreSqlSettings.SecretsManagerSecretId', true],
    [{ PostgreSqlSettings: { DatabaseName: 'd' } }, 'PostgreSqlSettings.SecretsManagerSecretId', false],
    [{ PostgreSqlSettings: 'x' }, 'PostgreSqlSettings.SecretsManagerSecretId', false],
    [undefined, 'ManageAdminPassword', false],
  ])('%j at %s -> %s', (bag, path, expected) => {
    expect(swapKeyDeclared(bag as Record<string, unknown> | undefined, path)).toBe(expected);
  });

  it('names a real top-level property in every measured row condition', () => {
    const conditioned = [...CC_WRITE_ONLY_REMOVALS].flatMap(([type, props]) =>
      Object.values(props).flatMap((m) =>
        m.verdict === 'no-op-cfn-parity' ? (m.onlyWhileDeclared ?? []).map((p) => [type, p] as const) : []
      )
    );
    expect(conditioned.length).toBeGreaterThanOrEqual(3);
    const scalar = readJson('tests/fixtures/cfn-registry-scalar-types.json')['types'] as Record<
      string,
      Record<string, unknown>
    >;
    const unknown = conditioned.filter(([type, path]) => {
      const top = path.split('.')[0]!;
      return (
        scalar[type]?.[top] === undefined &&
        !(WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).some((p) => p[0] === top)
      );
    });
    expect(unknown).toEqual([]);
  });
});
