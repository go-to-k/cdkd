/**
 * The population of Cloud Control top-level removals (go-to-k/cdkd#8037):
 * every Cloud Control-routed type's updatable top-level property, each either
 * a measured row of `CC_TOP_LEVEL_REMOVALS` or UNMEASURED.
 *
 * - The population is derived from committed snapshots, never from the
 *   ledger: the tier-2 (Cloud Control) types of
 *   `docs/_generated/provider-coverage.json`, and per type the top-level keys
 *   of the registry snapshots under `tests/fixtures/`, minus the top-level
 *   create-only and read-only ones. Two holes, stated: a top-level property
 *   whose schema has no single-scalar leaf and no unordered or write-only
 *   path (a free-form JSON document such as `AWS::IoT::Policy`
 *   `PolicyDocument`) is missing, and so is a tier-1 type a record routes
 *   through Cloud Control (an SDK-unwired property, a sticky `cc-api` route).
 * - {@link MAX_CC_REMOVAL_UNMEASURED} is the EXACT number of unmeasured rows
 *   and {@link UNMEASURED_DIGEST} the sha256 of their sorted names, so a row
 *   added in the same change as a measurement cannot cancel it out. A
 *   measurement lowers the count; a snapshot refresh that adds a type or
 *   property changes both and fails here until the new rows are measured.
 * - Every `refuse-cfn-fails` row is refused through the deploy's finder, on
 *   every row, and only on a removal.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import {
  CC_TOP_LEVEL_REMOVALS,
  findCcTopLevelRemovalRefusals,
} from '../../../src/provisioning/cc-top-level-removals.js';
import { CFN_VERDICTS } from '../../../scripts/cfn-verdicts.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

/** The exact count of unmeasured (type, property) rows. Only a measurement may lower it. */
const MAX_CC_REMOVAL_UNMEASURED = 6487;
/** sha256 of the sorted `<type> <property>` lines of the unmeasured rows. */
const UNMEASURED_DIGEST = '7209697c03cfc508f7e2047feff420941dc49f02ffb7835c738047b8db7cd557';

const ROOT = resolve(__dirname, '../../..');
const readJson = (path: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(ROOT, path), 'utf8')) as Record<string, unknown>;

type Paths = Record<string, ReadonlyArray<readonly string[]>>;

const tier2 = (readJson('docs/_generated/provider-coverage.json')['tier2'] as unknown[]).map((t) =>
  typeof t === 'string' ? t : (t as { type: string }).type
);
const scalarTypes = readJson('tests/fixtures/cfn-registry-scalar-types.json')['types'] as Record<
  string,
  Record<string, unknown>
>;
const pathSets = (file: string): Paths => readJson(`tests/fixtures/${file}`)['types'] as Paths;
const createOnly = pathSets('cfn-registry-create-only-paths.json');
const readOnly = pathSets('cfn-registry-read-only-paths.json');
const unordered = pathSets('cfn-registry-unordered-paths.json');
const secret = readJson('tests/fixtures/cfn-registry-secret-paths.json')['types'] as Record<
  string,
  { writeOnly?: ReadonlyArray<readonly string[]> }
>;

const topLevelOnly = (paths: ReadonlyArray<readonly string[]> | undefined): Set<string> =>
  new Set((paths ?? []).filter((p) => p.length === 1).map((p) => p[0]!));
const firstSegments = (paths: ReadonlyArray<readonly string[]> | undefined): string[] =>
  (paths ?? []).map((p) => p[0]!);

/** Per Cloud Control type, its updatable top-level properties. */
const population = new Map<string, Set<string>>();
for (const type of tier2) {
  const keys = new Set([
    ...Object.keys(scalarTypes[type] ?? {}),
    ...firstSegments(unordered[type]),
    ...firstSegments(secret[type]?.writeOnly),
  ]);
  const fixed = new Set([...topLevelOnly(createOnly[type]), ...topLevelOnly(readOnly[type])]);
  const updatable = new Set([...keys].filter((k) => !fixed.has(k)));
  if (updatable.size > 0) population.set(type, updatable);
}

const rows = [...CC_TOP_LEVEL_REMOVALS].flatMap(([type, props]) =>
  Object.entries(props).map(([property, measurement]) => ({ type, property, measurement }))
);

describe('Cloud Control top-level removal population (#8037)', () => {
  it('reads a population of the size the snapshots carry (a floor, so a dead parser fails)', () => {
    expect(tier2.length).toBeGreaterThanOrEqual(1500);
    expect(population.size).toBeGreaterThanOrEqual(1200);
    const total = [...population.values()].reduce((n, s) => n + s.size, 0);
    expect(total).toBeGreaterThanOrEqual(5000);
    // The #8037 row is in it: an array property with no single-scalar root.
    expect(population.get('AWS::VpcLattice::ServiceNetworkVpcAssociation')).toContain(
      'SecurityGroupIds'
    );
  });

  it('holds every measured row inside the population', () => {
    const outside = rows
      .filter(({ type, property }) => population.get(type)?.has(property) !== true)
      .map(({ type, property }) => `${type} ${property}`);
    expect(
      outside,
      'a measured row must be a Cloud Control-routed type (provider-coverage tier2) and an updatable top-level property'
    ).toEqual([]);
  });

  it('pins the unmeasured rows exactly, by count and by name', () => {
    const measured = new Set(rows.map(({ type, property }) => `${type} ${property}`));
    const unmeasuredRows: string[] = [];
    for (const [type, props] of population) {
      for (const property of props) {
        if (!measured.has(`${type} ${property}`)) unmeasuredRows.push(`${type} ${property}`);
      }
    }
    const digest = createHash('sha256').update(unmeasuredRows.sort().join('\n')).digest('hex');
    expect(
      digest,
      'The set of unmeasured Cloud Control removals changed. Measure the new rows and add them to ' +
        'CC_TOP_LEVEL_REMOVALS; only then update UNMEASURED_DIGEST and MAX_CC_REMOVAL_UNMEASURED.'
    ).toBe(UNMEASURED_DIGEST);
    const unmeasured = unmeasuredRows.length;
    expect(
      unmeasured,
      'Measure the new (type, property) removals against CloudFormation and add rows to ' +
        'CC_TOP_LEVEL_REMOVALS (src/provisioning/cc-top-level-removals.ts); lower ' +
        'MAX_CC_REMOVAL_UNMEASURED to the new count when a measurement lands.'
    ).toBe(MAX_CC_REMOVAL_UNMEASURED);
  });

  it('dates each row and gives a refused row its cause and next step', () => {
    for (const { type, property, measurement } of rows) {
      const label = `${type} ${property}`;
      expect(measurement.measuredOn, label).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(measurement.evidence, label).toMatch(/^#\d+$/);
      if (measurement.verdict === 'refuse-cfn-fails') {
        expect(measurement.cause, label).toBeTruthy();
        expect(measurement.nextStep, label).toBeTruthy();
      }
    }
  });

  it('dates the cfn-verdicts row by its oldest refused measurement', () => {
    const refused = rows.filter((r) => r.measurement.verdict === 'refuse-cfn-fails');
    const oldest = refused.map((r) => r.measurement.measuredOn).sort()[0];
    const row = CFN_VERDICTS.find((v) => v.id === 'cc-top-level-removal-refusals');
    expect(row?.file).toBe('src/provisioning/cc-top-level-removals.ts');
    expect(row?.measuredOn).toBe(oldest);
  });
});

describe('every refuse-cfn-fails row is refused, and only on a removal (#8037)', () => {
  const refusedRows = rows.filter((r) => r.measurement.verdict === 'refuse-cfn-fails');

  const record = (type: string, property: string, value: unknown): Record<string, ResourceState> => ({
    R: {
      physicalId: 'p',
      resourceType: type,
      properties: { Kept: 'k', [property]: value },
      attributes: {},
      dependencies: [],
    } as ResourceState,
  });

  const change = (
    type: string,
    property: string,
    newValue: unknown,
    extra: Partial<ResourceChange> = {}
  ): ReadonlyMap<string, ResourceChange> =>
    new Map([
      [
        'R',
        {
          logicalId: 'R',
          changeType: 'UPDATE',
          resourceType: type,
          propertyChanges: [{ path: property, oldValue: ['x'], newValue, requiresReplacement: false }],
          ...extra,
        },
      ],
    ]);

  it('has at least the #8037 row', () => {
    expect(refusedRows.length).toBeGreaterThanOrEqual(1);
  });

  it('refuses each row on a removal, and not on a change, an empty record, a replacement or a recreate target', () => {
    const wrong: string[] = [];
    for (const { type, property } of refusedRows) {
      const find = (
        changes: ReadonlyMap<string, ResourceChange>,
        recorded: { value: unknown } = { value: ['x'] },
        recreate?: ReadonlySet<string>
      ) =>
        findCcTopLevelRemovalRefusals({
          changes,
          stateResources: record(type, property, recorded.value),
          recreateTargetIds: recreate,
        });
      const removal = find(change(type, property, undefined));
      if (removal.length !== 1 || removal[0]!.property !== property) {
        wrong.push(`${type} ${property}: removal not refused`);
      }
      if (find(change(type, property, ['y'])).length !== 0) wrong.push(`${type} ${property}: change refused`);
      for (const empty of [[], null, undefined]) {
        if (find(change(type, property, undefined), { value: empty }).length !== 0) {
          wrong.push(`${type} ${property}: empty record ${JSON.stringify(empty)} refused`);
        }
      }
      const replaced = change(type, property, undefined, {
        propertyChanges: [
          { path: property, oldValue: ['x'], newValue: undefined, requiresReplacement: false },
          { path: 'Other', oldValue: 'a', newValue: 'b', requiresReplacement: true },
        ],
      });
      if (find(replaced).length !== 0) wrong.push(`${type} ${property}: replacement refused`);
      if (find(change(type, property, undefined), { value: ['x'] }, new Set(['R'])).length !== 0) {
        wrong.push(`${type} ${property}: recreate target refused`);
      }
      if (find(change(type, property, undefined, { changeType: 'CREATE' })).length !== 0) {
        wrong.push(`${type} ${property}: CREATE refused`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('never refuses a type with no row, nor a record of another type', () => {
    const removal = (type: string, recordType: string) =>
      findCcTopLevelRemovalRefusals({
        changes: change(type, 'SecurityGroupIds', undefined),
        stateResources: {
          R: {
            physicalId: 'p',
            resourceType: recordType,
            properties: { SecurityGroupIds: ['x'] },
            attributes: {},
            dependencies: [],
          } as ResourceState,
        },
      });
    expect(removal('AWS::EC2::Instance', 'AWS::EC2::Instance')).toEqual([]);
    expect(
      removal('AWS::VpcLattice::ServiceNetworkVpcAssociation', 'AWS::EC2::Instance')
    ).toEqual([]);
    expect(
      removal('AWS::VpcLattice::ServiceNetworkVpcAssociation', 'AWS::VpcLattice::ServiceNetworkVpcAssociation')
    ).toHaveLength(1);
  });

  it('refuses under a replacement CEILING, which may still update in place', () => {
    for (const flag of ['inPlacePropagated', 'replacementPropagated', 'noEchoPromoted'] as const) {
      const refused = findCcTopLevelRemovalRefusals({
        changes: change('AWS::VpcLattice::ServiceNetworkVpcAssociation', 'SecurityGroupIds', undefined, {
          propertyChanges: [
            { path: 'SecurityGroupIds', oldValue: ['x'], newValue: undefined, requiresReplacement: false },
            { path: 'VpcIdentifier', oldValue: 'a', newValue: 'a', requiresReplacement: true, [flag]: true },
          ],
        }),
        stateResources: {
          R: {
            physicalId: 'p',
            resourceType: 'AWS::VpcLattice::ServiceNetworkVpcAssociation',
            properties: { SecurityGroupIds: ['x'] },
            attributes: {},
            dependencies: [],
          } as ResourceState,
        },
      });
      expect(refused, flag).toHaveLength(1);
    }
  });

  it('refuses only refuse-cfn-fails rows of a table', () => {
    const table = new Map([
      [
        'AWS::Test::Type',
        {
          Kept: { verdict: 'kept-cfn-parity' as const, measuredOn: '2026-12-11', evidence: '#1' },
          Reset: { verdict: 'reset' as const, measuredOn: '2026-12-11', evidence: '#1' },
          Refused: {
            verdict: 'refuse-cfn-fails' as const,
            measuredOn: '2026-12-11',
            evidence: '#1',
            cause: 'c',
            nextStep: 'n',
          },
        },
      ],
    ]);
    const found = findCcTopLevelRemovalRefusals({
      table,
      changes: new Map([
        [
          'R',
          {
            logicalId: 'R',
            changeType: 'UPDATE',
            resourceType: 'AWS::Test::Type',
            propertyChanges: ['Kept', 'Reset', 'Refused'].map((path) => ({
              path,
              oldValue: 'x',
              newValue: undefined,
              requiresReplacement: false,
            })),
          },
        ],
      ]),
      stateResources: {
        R: {
          physicalId: 'p',
          resourceType: 'AWS::Test::Type',
          properties: { Kept: 'x', Reset: 'x', Refused: 'x' },
          attributes: {},
          dependencies: [],
        } as ResourceState,
      },
    });
    expect(found.map((f) => f.property)).toEqual(['Refused']);
  });

  it('never refuses a property with no refused row', () => {
    expect(
      findCcTopLevelRemovalRefusals({
        changes: change('AWS::VpcLattice::ServiceNetworkVpcAssociation', 'PrivateDnsEnabled', undefined),
        stateResources: {
          R: {
            physicalId: 'p',
            resourceType: 'AWS::VpcLattice::ServiceNetworkVpcAssociation',
            properties: { PrivateDnsEnabled: true },
            attributes: {},
            dependencies: [],
          } as ResourceState,
        },
      })
    ).toEqual([]);
  });
});
