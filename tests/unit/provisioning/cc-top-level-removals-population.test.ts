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
 * - Every population row is decided exactly once: a measured row, a removal
 *   the top-level required pre-flight refuses ({@link gateDecided},
 *   go-to-k/cdkd#8100), or a property named in {@link BASELINE_FILE}; every
 *   name there is an unmeasured population row. No measured row duplicates a
 *   gate-decided one. A measurement drops its name; a row the snapshots stop
 *   yielding fails until its name is removed; a row a snapshot refresh adds
 *   fails, naming the exact `<Type>.<Property>` to add, until it is added (or
 *   measured). The
 *   file is sorted and is re-rendered byte for byte, so it stays deterministic.
 * - Every `refuse-cfn-fails` row is refused through the deploy's finder, on
 *   every row, and only on a removal.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import {
  CC_TOP_LEVEL_REMOVALS,
  findCcTopLevelRemovalRefusals,
  measuredTable,
  topLevelRequiredDecides,
} from '../../../src/provisioning/cc-top-level-removals.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_2 } from '../../../src/provisioning/cc-top-level-removals-batch-2.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_3 } from '../../../src/provisioning/cc-top-level-removals-batch-3.js';
import { CFN_VERDICTS } from '../../../scripts/cfn-verdicts.js';
import { findTopLevelRequiredViolation } from '../../../src/provisioning/top-level-required.js';
import {
  TOP_LEVEL_PROPERTIES,
  TOP_LEVEL_REQUIRED,
} from '../../../src/provisioning/top-level-required.generated.js';
import { validateTopLevelRequiredProperties } from '../../../src/provisioning/provider-registry/validate.js';
import { topLevelRequiredBlockingReasons } from '../../../src/cli/commands/diff-recursive/refusals.js';
import { ccWriteOnlyRemovalLedgerOwns } from '../../../src/provisioning/cc-write-only-removals.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

const ROOT = resolve(__dirname, '../../..');
/** The unmeasured rows by name: `<Type> <Property> <Property> ...` per line. */
const BASELINE_FILE = 'scripts/cc-top-level-removal-unmeasured-baseline.txt';

/** The baseline's fixed header: exactly these leading `#` lines. */
const BASELINE_HEADER = [
  '# Cloud Control top-level removals no one has measured (go-to-k/cdkd#8037), one line per',
  '# resource type: `<Type> <Property> <Property> ...`, types and properties sorted.',
  '# Checked by tests/unit/provisioning/cc-top-level-removals-population.test.ts: every',
  '# population row is a measured row of CC_TOP_LEVEL_REMOVALS',
  '# (src/provisioning/cc-top-level-removals.ts), a removal the top-level required pre-flight',
  '# refuses (#8100), or a property here. A measurement drops its property here; a row the',
  '# snapshots stop yielding is removed; a row a refresh adds is named until it is measured.',
];

/** Parse the baseline into `Type.Property` keys, refusing any shape it would not render. */
function parseBaseline(text: string): { keys: Set<string>; header: string[]; body: string[] } {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const headerLength = lines.findIndex((line) => !line.startsWith('#'));
  const header = lines.slice(0, headerLength === -1 ? lines.length : headerLength);
  const body = lines.slice(header.length);
  const keys = new Set<string>();
  body.forEach((line, i) => {
    const where = `${BASELINE_FILE}:${header.length + i + 1}`;
    const [type, ...props] = line.split(' ');
    if (!/^[A-Za-z0-9]+(?:::[A-Za-z0-9]+)+$/.test(type ?? '') || props.length === 0) {
      throw new Error(`${where} is malformed: ${line}`);
    }
    for (const prop of props) {
      if (!/^[A-Za-z0-9_]+$/.test(prop)) throw new Error(`${where}: bad property ${type}.${prop}`);
      keys.add(`${type}.${prop}`);
    }
  });
  return { keys, header, body };
}

/** Render `Type.Property` keys as baseline body lines: types and properties sorted. */
function renderBaselineBody(keys: Iterable<string>): string[] {
  const byType = new Map<string, string[]>();
  for (const key of [...new Set(keys)].sort()) {
    const dot = key.lastIndexOf('.');
    const type = key.slice(0, dot);
    byType.set(type, [...(byType.get(type) ?? []), key.slice(dot + 1)]);
  }
  return [...byType.keys()].sort().map((type) => `${type} ${byType.get(type)!.sort().join(' ')}`);
}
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
  // A write-only key the #8081 ledger owns is decided there, never here.
  const updatable = new Set(
    [...keys].filter((k) => !fixed.has(k) && !ccWriteOnlyRemovalLedgerOwns(type, k))
  );
  if (updatable.size > 0) population.set(type, updatable);
}

/**
 * The properties of `type` whose removal the top-level required pre-flight
 * refuses (go-to-k/cdkd#8082): the deploy refuses it before this table is
 * read, so such a removal is decided there, never by a row (go-to-k/cdkd#8100).
 * Read through the pre-flight's own finder, so a generated name or an
 * unchecked type stays out.
 */
function gateDecided(type: string): ReadonlySet<string> {
  return new Set(findTopLevelRequiredViolation(type, {}, undefined)?.missing ?? []);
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

  it('names only real top-level properties of the type as a row condition (#8040)', () => {
    // Every schema key a template can declare: a free-form JSON one such as
    // Cognito ManagedLoginBranding `Settings` (#8040 batch 3) included, a
    // read-only one never (a condition on it would never, or always, hold).
    const known = (type: string): Set<string> => {
      const declarable = new Set([
        ...Object.keys(scalarTypes[type] ?? {}),
        ...firstSegments(unordered[type]),
        ...firstSegments(secret[type]?.writeOnly),
        ...topLevelOnly(createOnly[type]),
        ...(TOP_LEVEL_PROPERTIES.get(type) ?? []),
      ]);
      for (const key of topLevelOnly(readOnly[type])) declarable.delete(key);
      return declarable;
    };
    const conditioned = rows.filter(
      ({ measurement }) =>
        measurement.onlyWhileDeclared !== undefined || measurement.onlyWhileUndeclared !== undefined
    );
    // Batch 1's four sibling-conditioned rows, the Lattice row (#8037),
    // batch 2's and batch 3's (#8040): a floor, so a batch whose conditions
    // all vanish fails.
    expect(conditioned.length).toBeGreaterThanOrEqual(43);
    const unknown = conditioned.flatMap(({ type, property, measurement }) =>
      [...(measurement.onlyWhileDeclared ?? []), ...(measurement.onlyWhileUndeclared ?? [])]
        .filter((sibling) => sibling === property || !known(type).has(sibling))
        .map((sibling) => `${type} ${property}: ${sibling}`)
    );
    expect(unknown, 'a condition naming no property of the type never holds').toEqual([]);
    for (const { measurement } of conditioned) {
      expect(measurement.verdict).toBe('refuse-cfn-fails');
    }
  });

  it('decides each (type, property) in exactly one ledger (#8081)', () => {
    // A write-only key is #8040's only when measured kept or refused here; a
    // `reset` row would rest on a \`remove\` cdkd never sends for it.
    const both = rows
      .filter(({ type, property }) => ccWriteOnlyRemovalLedgerOwns(type, property))
      .map(({ type, property, measurement }) => `${type} ${property} ${measurement.verdict}`);
    expect(both).toEqual([]);
    const writeOnlyHere = rows.filter(
      ({ type, property }) =>
        (secret[type]?.writeOnly ?? []).some((path) => path[0] === property)
    );
    expect(writeOnlyHere.length).toBeGreaterThanOrEqual(17);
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

  it('names every unmeasured row in the baseline, and nothing else', () => {
    const measured = new Set(rows.map(({ type, property }) => `${type}.${property}`));
    const unmeasured = new Set<string>();
    for (const [type, props] of population) {
      const decided = gateDecided(type);
      for (const property of props) {
        if (measured.has(`${type}.${property}`) || decided.has(property)) continue;
        unmeasured.add(`${type}.${property}`);
      }
    }
    const { keys } = parseBaseline(readFileSync(join(ROOT, BASELINE_FILE), 'utf8'));
    const missing = [...unmeasured].filter((key) => !keys.has(key)).sort();
    const stale = [...keys].filter((key) => !unmeasured.has(key)).sort();
    expect(
      missing,
      `Unmeasured Cloud Control removals the baseline does not name. Measure each and add a row to ` +
        `CC_TOP_LEVEL_REMOVALS (src/provisioning/cc-top-level-removals.ts), or add it by name to ` +
        `${BASELINE_FILE} (on its type's line):`
    ).toEqual([]);
    expect(
      stale,
      `${BASELINE_FILE} names rows that are measured or that the snapshots no longer yield; ` +
        `remove them:`
    ).toEqual([]);
  });

  it('lists no row the top-level required pre-flight already refuses (#8100)', () => {
    const duplicates = rows
      .filter(({ type, property }) => gateDecided(type).has(property))
      .map(({ type, property }) => `${type} ${property}`);
    expect(
      duplicates,
      'the top-level required pre-flight (src/provisioning/top-level-required.ts) refuses these ' +
        'removals before CC_TOP_LEVEL_REMOVALS is read; drop the row'
    ).toEqual([]);
  });

  it('decides each gate-decided removal in exactly one place: the pre-flight, never a ledger (#8100)', () => {
    // Over every registry type, write-only keys included (the population above
    // leaves the write-only ledger's rows out).
    const wrong: string[] = [];
    let seen = 0;
    for (const type of tier2) {
      for (const property of gateDecided(type)) {
        seen++;
        if (!topLevelRequiredDecides(type, property)) wrong.push(`${type} ${property}: predicate`);
        if (CC_TOP_LEVEL_REMOVALS.get(type)?.[property] !== undefined) {
          wrong.push(`${type} ${property}: #8040 row`);
        }
        if (ccWriteOnlyRemovalLedgerOwns(type, property)) wrong.push(`${type} ${property}: #8081`);
      }
    }
    // 3,277 on 2026-12-12 (a literal, not read from the gate).
    expect(seen).toBeGreaterThanOrEqual(3277);
    expect(wrong).toEqual([]);
  });

  it('refuses every gate-decided population row through the deploy pre-flight and the diff preview (#8100)', () => {
    const decided = [...population].flatMap(([type, props]) =>
      [...props].filter((p) => gateDecided(type).has(p)).map((property) => ({ type, property }))
    );
    // A literal floor, not read from the gate: #8100 folded 92 ledger rows
    // into this set, and the Cloud Control population held 1,261 such
    // removals on 2026-12-12.
    expect(decided.length).toBeGreaterThanOrEqual(1261);
    const wrong: string[] = [];
    for (const { type, property } of decided) {
      // Every other required property declared, this one removed.
      const others = Object.fromEntries(
        [...gateDecided(type)].filter((p) => p !== property).map((p) => [p, 'x'])
      );
      let message = '';
      try {
        validateTopLevelRequiredProperties([{ logicalId: 'R', resourceType: type, properties: others }]);
      } catch (error) {
        message = (error as Error).message;
      }
      if (!message.includes(`R (${type}): missing required property ${property}`)) {
        wrong.push(`${type} ${property}: deploy`);
      }
      // `cdkd diff` previews the same removal as a blocking reason.
      const previewed = topLevelRequiredBlockingReasons(
        new Map([
          [
            'R',
            {
              logicalId: 'R',
              changeType: 'UPDATE',
              resourceType: type,
              desiredProperties: others,
              propertyChanges: [
                { path: property, oldValue: 'x', newValue: undefined, requiresReplacement: false },
              ],
            },
          ],
        ])
      );
      if (
        previewed.length !== 1 ||
        !previewed[0]!.startsWith(`R (${type}): missing required property ${property}.`)
      ) {
        wrong.push(`${type} ${property}: diff preview`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('flags schemaRequired on exactly the kept-cfn-parity rows of a schema-required property, each omitted from the patch (#8169)', () => {
    // Cloud Control's model validation rejects a `remove` of a schema-required
    // key, so a KEPT row on one is only reachable when the update leaves the
    // key out of its patch (`omitRemoval`), and a RESET row on one cannot
    // exist: a measured reset would contradict the rejection.
    const omitted: string[] = [];
    for (const { type, property, measurement } of rows) {
      const label = `${type} ${property}`;
      const required = TOP_LEVEL_REQUIRED.get(type)?.includes(property) === true;
      if (measurement.omitRemoval !== undefined) omitted.push(label);
      if (measurement.verdict === 'kept-cfn-parity') {
        expect(measurement.schemaRequired === true, label).toBe(required);
        if (required) expect(measurement.omitRemoval, label).toBeTruthy();
      } else {
        expect(measurement.schemaRequired, label).toBeUndefined();
        expect(measurement.omitRemoval, label).toBeUndefined();
        expect(measurement.verdict === 'reset' && required, label).toBe(false);
      }
      if (measurement.refusedWhenEmptied === true) {
        expect(['refuse-cfn-fails', 'refuse-cc-cannot'], label).toContain(measurement.verdict);
      }
    }
    expect(omitted).toEqual(
      expect.arrayContaining([
        'AWS::SSM::Association Name',
        'AWS::EKS::Cluster KubernetesNetworkConfig',
        'AWS::EKS::Nodegroup ReleaseVersion',
        'AWS::EKS::Nodegroup ScalingConfig',
        'AWS::EKS::Nodegroup UpdateConfig',
        'AWS::EKS::Nodegroup WarmPoolConfig',
      ])
    );
  });

  it('keeps the baseline sorted and rendered byte for byte', () => {
    const text = readFileSync(join(ROOT, BASELINE_FILE), 'utf8');
    const { keys, header, body } = parseBaseline(text);
    expect(header).toEqual(BASELINE_HEADER);
    // Write-only removals left the baseline in #8089 and gate-decided ones in
    // #8100 (4,247 names remained); #8040's third batch measured 425 more,
    // and #8169 recorded its EKS rows and three handed-over rows (3,791 left).
    expect(keys.size).toBeGreaterThanOrEqual(3750);
    expect(body).toEqual(renderBaselineBody(keys));
    expect(text.endsWith('\n')).toBe(true);
  });

  it('dates each row and gives a refused row its cause and next step', () => {
    for (const { type, property, measurement } of rows) {
      const label = `${type} ${property}`;
      expect(measurement.measuredOn, label).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(measurement.evidence, label).toMatch(/^#\d+$/);
      if (measurement.verdict === 'refuse-cfn-fails' || measurement.verdict === 'refuse-cc-cannot') {
        expect(measurement.cause, label).toBeTruthy();
        expect(measurement.nextStep, label).toBeTruthy();
      }
    }
  });

  it('dates the cfn-verdicts row by its oldest refused measurement', () => {
    // Batch 2's and batch 3's rows are dated by their own rows below.
    const laterTypes = new Set(
      [...CC_TOP_LEVEL_REMOVALS_BATCH_2, ...CC_TOP_LEVEL_REMOVALS_BATCH_3].map(([type]) => type)
    );
    const refused = rows.filter(
      (r) => r.measurement.verdict === 'refuse-cfn-fails' && !laterTypes.has(r.type)
    );
    const oldest = refused.map((r) => r.measurement.measuredOn).sort()[0];
    const row = CFN_VERDICTS.find((v) => v.id === 'cc-top-level-removal-refusals');
    expect(row?.file).toBe('src/provisioning/cc-top-level-removals.ts');
    expect(row?.measuredOn).toBe(oldest);
  });

  it("dates the batch-2 cfn-verdicts row by that batch's oldest refused measurement", () => {
    const refused = CC_TOP_LEVEL_REMOVALS_BATCH_2.flatMap(([, props]) =>
      Object.values(props).filter((m) => m.verdict === 'refuse-cfn-fails')
    );
    expect(refused.length).toBeGreaterThanOrEqual(20);
    const oldest = refused.map((m) => m.measuredOn).sort()[0];
    const row = CFN_VERDICTS.find((v) => v.id === 'cc-top-level-removal-refusals-batch-2');
    expect(row?.file).toBe('src/provisioning/cc-top-level-removals-batch-2.ts');
    expect(row?.measuredOn).toBe(oldest);
  });

  it("dates the batch-3 cfn-verdicts row by that batch's oldest refused measurement", () => {
    const refused = CC_TOP_LEVEL_REMOVALS_BATCH_3.flatMap(([, props]) =>
      Object.values(props).filter((m) => m.verdict === 'refuse-cfn-fails')
    );
    expect(refused.length).toBeGreaterThanOrEqual(40);
    const oldest = refused.map((m) => m.measuredOn).sort()[0];
    const row = CFN_VERDICTS.find((v) => v.id === 'cc-top-level-removal-refusals-batch-3');
    expect(row?.file).toBe('src/provisioning/cc-top-level-removals-batch-3.ts');
    expect(row?.measuredOn).toBe(oldest);
  });

  it('serves every batch-2 and batch-3 row from the merged table (#8040)', () => {
    expect(CC_TOP_LEVEL_REMOVALS_BATCH_2.length).toBeGreaterThanOrEqual(70);
    expect(CC_TOP_LEVEL_REMOVALS_BATCH_3.length).toBeGreaterThanOrEqual(100);
    for (const [type, props] of [...CC_TOP_LEVEL_REMOVALS_BATCH_2, ...CC_TOP_LEVEL_REMOVALS_BATCH_3]) {
      expect(CC_TOP_LEVEL_REMOVALS.get(type), type).toBe(props);
    }
  });
});

describe('measuredTable (#8040)', () => {
  const reset = { verdict: 'reset', measuredOn: '2026-12-11', evidence: '#8040' } as const;

  it('merges batches that measure disjoint types', () => {
    const table = measuredTable([['AWS::A::A', { P: reset }]], [['AWS::B::B', { Q: reset }]]);
    expect([...table.keys()]).toEqual(['AWS::A::A', 'AWS::B::B']);
  });

  it('throws on a type two batches both list, rather than letting one replace the other', () => {
    expect(() =>
      measuredTable([['AWS::A::A', { P: reset }]], [['AWS::A::A', { Q: reset }]])
    ).toThrow(/AWS::A::A is listed in two batches/);
  });
});

describe('every refuse-cfn-fails row is refused, and only on a removal (#8037)', () => {
  const refusedRows = rows.filter((r) => r.measurement.verdict === 'refuse-cfn-fails');

  // A row refused only beside a declared sibling is judged with that sibling recorded.
  const siblingsOf = (type: string, property: string): Record<string, unknown> =>
    Object.fromEntries(
      (CC_TOP_LEVEL_REMOVALS.get(type)?.[property]?.onlyWhileDeclared ?? []).map((s) => [s, 's'])
    );

  const record = (type: string, property: string, value: unknown): Record<string, ResourceState> => ({
    R: {
      physicalId: 'p',
      resourceType: type,
      properties: { Kept: 'k', ...siblingsOf(type, property), [property]: value },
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
      // A sibling-conditioned row is not refused once its condition fails.
      const measurement = CC_TOP_LEVEL_REMOVALS.get(type)![property]!;
      for (const sibling of measurement.onlyWhileDeclared ?? []) {
        const gone = findCcTopLevelRemovalRefusals({
          changes: change(type, property, undefined, {
            propertyChanges: [
              { path: property, oldValue: ['x'], newValue: undefined, requiresReplacement: false },
              ...(measurement.onlyWhileDeclared ?? []).map((s) => ({
                path: s,
                oldValue: 's',
                newValue: undefined,
                requiresReplacement: false,
              })),
            ],
          }),
          stateResources: record(type, property, ['x']),
        });
        if (gone.length !== 0) wrong.push(`${type} ${property}: refused without ${sibling}`);
      }
      for (const sibling of measurement.onlyWhileUndeclared ?? []) {
        const beside = findCcTopLevelRemovalRefusals({
          changes: change(type, property, undefined),
          stateResources: {
            R: { ...record(type, property, ['x'])['R']!, properties: { [property]: ['x'], [sibling]: true } },
          },
        });
        if (beside.length !== 0) wrong.push(`${type} ${property}: refused beside ${sibling}`);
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

  describe('a row refused only beside, or only without, a sibling (#8040)', () => {
    const table = new Map([
      [
        'AWS::Test::Type',
        {
          WhileDeclared: {
            verdict: 'refuse-cfn-fails' as const,
            measuredOn: '2026-12-11',
            evidence: '#1',
            cause: 'c',
            nextStep: 'n',
            onlyWhileDeclared: ['A', 'B'],
          },
          WhileUndeclared: {
            verdict: 'refuse-cfn-fails' as const,
            measuredOn: '2026-12-11',
            evidence: '#1',
            cause: 'c',
            nextStep: 'n',
            onlyWhileUndeclared: ['A'],
          },
        },
      ],
    ]);
    const find = (
      property: string,
      recorded: Record<string, unknown>,
      siblingChanges: Array<{ path: string; newValue: unknown }> = []
    ) =>
      findCcTopLevelRemovalRefusals({
        table,
        changes: new Map([
          [
            'R',
            {
              logicalId: 'R',
              changeType: 'UPDATE',
              resourceType: 'AWS::Test::Type',
              propertyChanges: [
                { path: property, oldValue: 'x', newValue: undefined, requiresReplacement: false },
                ...siblingChanges.map(({ path, newValue }) => ({
                  path,
                  oldValue: recorded[path],
                  newValue,
                  requiresReplacement: false,
                })),
              ],
            },
          ],
        ]),
        stateResources: {
          R: {
            physicalId: 'p',
            resourceType: 'AWS::Test::Type',
            properties: { [property]: 'x', ...recorded },
            attributes: {},
            dependencies: [],
          } as ResourceState,
        },
      }).map((f) => f.property);

    it('refuses an onlyWhileDeclared row while any listed sibling stays declared', () => {
      expect(find('WhileDeclared', { A: 'a' })).toEqual(['WhileDeclared']);
      expect(find('WhileDeclared', { B: 'b' })).toEqual(['WhileDeclared']);
      expect(find('WhileDeclared', {}, [{ path: 'B', newValue: 'new' }])).toEqual(['WhileDeclared']);
    });

    it('does not refuse an onlyWhileDeclared row once every listed sibling goes too', () => {
      expect(find('WhileDeclared', {})).toEqual([]);
      expect(find('WhileDeclared', { Other: 'o' })).toEqual([]);
      expect(
        find('WhileDeclared', { A: 'a', B: 'b' }, [
          { path: 'A', newValue: undefined },
          { path: 'B', newValue: undefined },
        ])
      ).toEqual([]);
      expect(find('WhileDeclared', { A: 'a' }, [{ path: 'A', newValue: undefined }])).toEqual([]);
    });

    it('refuses an onlyWhileUndeclared row only while the listed sibling is absent', () => {
      expect(find('WhileUndeclared', {})).toEqual(['WhileUndeclared']);
      expect(find('WhileUndeclared', { A: 'a' }, [{ path: 'A', newValue: undefined }])).toEqual([
        'WhileUndeclared',
      ]);
      expect(find('WhileUndeclared', { A: true })).toEqual([]);
      expect(find('WhileUndeclared', { A: false })).toEqual([]);
      expect(find('WhileUndeclared', { A: null })).toEqual(['WhileUndeclared']);
      expect(find('WhileUndeclared', {}, [{ path: 'A', newValue: true }])).toEqual([]);
    });

    it('keeps the Lattice association row (#8037) refused only without PrivateDnsEnabled', () => {
      const lattice = (properties: Record<string, unknown>) =>
        findCcTopLevelRemovalRefusals({
          changes: change('AWS::VpcLattice::ServiceNetworkVpcAssociation', 'SecurityGroupIds', undefined),
          stateResources: {
            R: {
              physicalId: 'p',
              resourceType: 'AWS::VpcLattice::ServiceNetworkVpcAssociation',
              properties: { SecurityGroupIds: ['sg'], ...properties },
              attributes: {},
              dependencies: [],
            } as ResourceState,
          },
        });
      expect(lattice({})).toHaveLength(1);
      expect(lattice({ PrivateDnsEnabled: true })).toEqual([]);
    });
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
