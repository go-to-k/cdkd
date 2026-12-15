/**
 * Every entry of the measured template pre-flights carries a verdict
 * (go-to-k/cdkd#8241): CloudFormation was measured to refuse it (gated),
 * did not report it at early validation (not gated), or it is a line of the shrink-only
 * baseline `scripts/preflight-unmeasured-baseline.txt`.
 *
 * The per-check population tests already hold every registry type to a
 * measured row of the CURRENT capture (`top-level-required-population.test.ts`,
 * `undeclared-and-nested-required-population.test.ts`). Some entries
 * passed them with no verdict, and are held here:
 *
 * - A row the measurement could not take: us-east-1 (where every measure
 *   script runs) did not recognise the type (`unrecognized`), or the schema
 *   walk refuses a conditional schema (`unmodelled`, a `null` capture). Such a
 *   row satisfied "measured" while gating nothing. Its baseline line carries a
 *   digest of the capture rows it stands for, so a refresh changing them fails.
 * - A nested `required` list the schema reaches only through a combinator arm
 *   or under an unreferenced definition (#7953). Its population came from the
 *   154 schema fixtures, so the rest of the registry had no row at all; it is
 *   now `tests/fixtures/cfn-registry-unreached-nested-required.json`. Its
 *   baseline line carries the members, so a changed list fails.
 * - A site of a `notValidated` type that no change set carried (its first
 *   change set named nothing, so the rest were recorded unrefused unsent).
 * - The array / object paths a property-shape verdict covers without probing:
 *   one line per type, so a path a refresh adds changes it.
 *
 * A capture refresh that adds or changes such an entry fails here. A
 * measurable one is measured. A line is added only for an entry no
 * measurement reaches today, raising CEILING in the same reviewed PR.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import {
  CFN_ENFORCED_COMBINATOR_PATHS,
  CFN_ENFORCED_ORPHAN_PATHS,
  findNestedRequiredViolations,
} from '../../../src/provisioning/nested-required.js';
import {
  NESTED_REQUIRED,
  NESTED_REQUIRED_IN_COMBINATORS,
  NESTED_REQUIRED_IN_ORPHANS,
} from '../../../src/provisioning/nested-required.generated.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import { CLOSED_OBJECT_MEMBERS } from '../../../src/provisioning/closed-object-members.generated.js';
import { PROPERTY_SHAPES } from '../../../src/provisioning/property-shape.generated.js';
import { findPropertyShapeViolations } from '../../../src/provisioning/property-shape.js';
import { wrongKindProperties } from '../../../scripts/measure-property-shape.ts';
import { planChunks } from '../../../scripts/measure-undeclared-and-nested-required.ts';
import { fingerprint } from '../../../scripts/measure-preflight-paths.ts';

const ROOT = resolve(__dirname, '../../..');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');
const readTypes = <T>(path: string): Record<string, T> => (JSON.parse(read(path)) as { types: Record<string, T> }).types;

type Lists = Record<string, string[]>;
type Unreached = { combinator: Lists; orphan: Lists } | { unmodelled: string };
type Row = { unrecognized?: unknown; unmodelled?: unknown; notValidated?: unknown; refused?: unknown };
const lists = (row: Unreached | undefined): { combinator: Lists; orphan: Lists } =>
  row && 'combinator' in row ? row : { combinator: {}, orphan: {} };

const BASELINE = 'scripts/preflight-unmeasured-baseline.txt';
/** Literal, so raising it shows in review: the baseline only shrinks. */
const CEILING = 5119;

type Fingerprint = { count: number; digest: string };
type Supplemental = {
  shapes?: Fingerprint & { refused: boolean };
  sites?: Fingerprint & { errors: 0 };
  combinators?: Record<string, { required: string[]; refused: boolean }>;
};
const supplemental = readTypes<Supplemental>('tests/fixtures/cfn-preflight-paths-measured.json');
const combinators = Object.entries(supplemental).flatMap(([type, row]) =>
  Object.entries(row.combinators ?? {}).map(([path, cell]) => [`${type} ${path}`, cell] as const)
);

const capture = (name: string): Record<string, unknown> =>
  readTypes<unknown>(`tests/fixtures/cfn-registry-${name}.json`);
const unreachedCapture = readTypes<Unreached>(
  'tests/fixtures/cfn-registry-unreached-nested-required.json'
);

/**
 * The members each measured combinator / orphan path was measured with
 * (#7950: every one refused at early validation). Held apart from the
 * runtime table and the capture, which one refresh rewrites together.
 */
const MEASURED_UNREACHED_MEMBERS: ReadonlyMap<string, readonly string[]> = new Map([
  ...combinators
    .filter(([, cell]) => cell.refused)
    .map(([entry, cell]) => [entry, cell.required] as const),
  [
    'AWS::BedrockAgentCore::Runtime AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint.ManagedVpcResource',
    ['EndpointIpAddressType', 'SubnetIds', 'VpcIdentifier'],
  ],
  [
    'AWS::BedrockAgentCore::Runtime AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpoint.SelfManagedLatticeResource',
    ['ResourceConfigurationIdentifier'],
  ],
  [
    'AWS::BedrockAgentCore::Runtime AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpointOverrides.PrivateEndpoint.ManagedVpcResource',
    ['EndpointIpAddressType', 'SubnetIds', 'VpcIdentifier'],
  ],
  [
    'AWS::BedrockAgentCore::Runtime AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpointOverrides.PrivateEndpoint.SelfManagedLatticeResource',
    ['ResourceConfigurationIdentifier'],
  ],
  ['AWS::Route53::RecordSet GeoProximityLocation.Coordinates', ['Latitude', 'Longitude']],
]);

/**
 * Orphan ROOT definitions (the first segment of an orphan key) that are NOT
 * template properties, so none of their paths can be declared or measured
 * (reviewed, #7953). WAFv2's dead `Rules` definition, named like the declared
 * property, repeats that property's rows; the capture drops them.
 */
const ORPHAN_ROOTS_NOT_TEMPLATE_PATHS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['AWS::ApiGatewayV2::Integration', new Set(['Tag'])],
  ['AWS::BedrockAgentCore::BrowserCustom', new Set(['BrowserSummaries'])],
  ['AWS::BedrockAgentCore::CodeInterpreterCustom', new Set(['CodeInterpreterSummaries'])],
  ['AWS::DynamoDB::Table', new Set(['DeprecatedKeySchema'])],
  ['AWS::GameLift::GameServerGroup', new Set(['GameServerGroup'])],
  ['AWS::ServiceCatalog::CloudFormationProduct', new Set(['ConnectionParameters'])],
  ['AWS::WAFv2::WebACL', new Set(['ExcludedRules'])],
]);

/**
 * A CREATE change set reported no missing member at this path. The type
 * may lack early validation entirely. No deployment succeeded or was attempted.
 */
const CFN_UNREFUSED_UNREACHED_PATHS = new Set(
  combinators.filter(([, cell]) => !cell.refused).map(([key]) => key)
);

const isMeasured = (
  table: ReadonlyMap<string, ReadonlySet<string>>,
  type: string,
  path: string
): boolean =>
  (table.get(type)?.has(path) ?? false) || CFN_UNREFUSED_UNREACHED_PATHS.has(`${type} ${path}`);

/**
 * The baseline lines `capture` needs, and the findings no line may excuse:
 * a path both measured and under a listed root, or a listed root that is a
 * declared property or holds no path.
 */
function unreachedEntries(capture: Record<string, Unreached>): { lines: string[]; findings: string[] } {
  const lines: string[] = [];
  const findings: string[] = [];
  for (const [type, row] of Object.entries(capture)) {
    if ('unmodelled' in row) {
      lines.push(`nested-required-unreached ${type} ${row.unmodelled}`);
      continue;
    }
    for (const [path, members] of Object.entries(row.combinator)) {
      if (!isMeasured(CFN_ENFORCED_COMBINATOR_PATHS, type, path)) {
        lines.push(`nested-required-combinator ${type} ${path} ${[...members].sort().join(',')}`);
      }
    }
    const listed = ORPHAN_ROOTS_NOT_TEMPLATE_PATHS.get(type);
    for (const [path, members] of Object.entries(row.orphan)) {
      const measured = isMeasured(CFN_ENFORCED_ORPHAN_PATHS, type, path);
      const isListed = listed?.has(path.split('.')[0]!) ?? false;
      if (measured && isListed) findings.push(`${type} ${path}: measured and its root listed`);
      else if (!measured && !isListed) {
        lines.push(`nested-required-orphan ${type} ${path} ${[...members].sort().join(',')}`);
      }
    }
  }
  for (const [type, roots] of ORPHAN_ROOTS_NOT_TEMPLATE_PATHS) {
    for (const root of roots) {
      if (TOP_LEVEL_PROPERTIES.get(type)?.includes(root)) findings.push(`${type} ${root}: a declared property`);
      if (!Object.keys(lists(capture[type]).orphan).some((p) => p.split('.')[0] === root)) {
        findings.push(`${type} ${root}: stale`);
      }
    }
  }
  return { lines, findings };
}

/** Each measured check, its measurement, and the captures it was taken over. */
const MEASUREMENTS: ReadonlyArray<readonly [check: string, measured: string, captures: readonly string[]]> = [
  ['top-level-required', 'cfn-top-level-required-measured', ['top-level-required']],
  ['undeclared', 'cfn-undeclared-measured', ['top-level-properties', 'closed-objects']],
  // A `null` nested capture row is a schema the walk refuses; the unreached
  // capture carries that schema's digest.
  ['nested-required', 'cfn-nested-required-measured', ['nested-required', 'unreached-nested-required']],
  ['property-shape', 'cfn-property-shape-measured', ['property-shapes']],
];

/**
 * One line per measured row the measurement could not take, with a digest of
 * the capture rows it stands for: a changed row is a changed line.
 */
function unmeasuredRows(): string[] {
  return MEASUREMENTS.flatMap(([check, measured, names]) => {
    const captures = names.map(capture);
    return Object.entries(readTypes<Row>(`tests/fixtures/${measured}.json`))
      .filter(([, row]) => row.unrecognized === true || row.unmodelled === true)
      .map(([type]) => {
        const digest = createHash('sha256')
          .update(JSON.stringify(captures.map((c) => c[type] ?? null)))
          .digest('hex')
          .slice(0, 12);
        return `${check} ${type} ${digest}`;
      });
  });
}

/**
 * One line per site of a `notValidated` type that no change set carried: its
 * first change set named nothing, so the measurement recorded the rest
 * unrefused without sending them (`measure-undeclared-and-nested-required.ts`).
 * Not a verdict: AmplifyUIBuilder Form is `notValidated` yet refused a wrong
 * property shape. The sites are replayed with the script's own `planChunks`
 * over the captures the population test holds equal to the measurement. Each
 * line carries what the site predicts (its required members, `closed` for a
 * closed object), so a member added to an unsent site changes it.
 */
function unsentSites(): string[] {
  const nested = capture('nested-required') as Record<string, Lists | null>;
  const closed = capture('closed-objects') as Record<string, Lists>;
  const top = capture('top-level-required') as Record<string, string[][]>;
  const measured = new Set(Object.keys(supplemental).filter((type) => supplemental[type]?.sites));
  const lines = Object.entries(readTypes<Row>('tests/fixtures/cfn-undeclared-measured.json'))
    .filter(([, row]) => row.notValidated === true)
    .flatMap(([type]) => {
      const [, ...rest] = planChunks({
        required: nested[type] ?? {},
        closed: new Set(Object.keys(closed[type] ?? {})),
        topRequired: (top[type] ?? []).map((p) => p[0]!),
      });
      if (measured.delete(type)) {
        const rows = rest
          .flat()
          .sort()
          .map((path) => [
            path,
            [...(nested[type]?.[path] ?? [])].sort(),
            Object.hasOwn(closed[type] ?? {}, path),
          ]);
        expect(supplemental[type]?.sites, `${type}: re-measure these sites`).toEqual({
          ...fingerprint(rows),
          errors: 0,
        });
        return [];
      }
      return rest.flat().map((site) => {
        const required = [...((nested[type] ?? {})[site] ?? [])].sort().join(',') || '-';
        const kind = Object.hasOwn(closed[type] ?? {}, site) ? 'closed' : 'open';
        return `not-validated-unsent ${type} ${site} ${required} ${kind}`;
      });
    });
  expect([...measured], 'stale supplemental sites').toEqual([]);
  return lines;
}

/**
 * One line per measured type whose array / object paths other than the probed
 * one (`probePath`) inherit its property-shape verdict unprobed, with their
 * count and a digest of the paths and kinds: a path a refresh adds, removes or
 * re-kinds changes the line. The measurement probes one path per type; the
 * inheritance is the reviewed assumption the test below cross-checks.
 */
function unprobedShapes(): string[] {
  const shapes = capture('property-shapes') as Record<string, Record<string, string>>;
  const measured = new Set(Object.keys(supplemental).filter((type) => supplemental[type]?.shapes));
  const lines = Object.entries(
    readTypes<Row & { path?: string }>('tests/fixtures/cfn-property-shape-measured.json')
  )
    .filter(([, row]) => row.unrecognized !== true)
    .flatMap(([type, row]) => {
      const rows = Object.entries(shapes[type] ?? {})
        .filter(([path, kind]) => (kind === 'array' || kind === 'object') && path !== row.path)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      if (measured.delete(type)) {
        expect(supplemental[type]?.shapes, `${type}: re-measure these paths`).toEqual({
          ...fingerprint(rows),
          refused: row.refused,
        });
        // Individual schema fixtures have precedence even on types without
        // early validation. The supplemental measurements must not weaken them.
        const fixture = PROPERTY_SHAPES.get(type);
        const explicit = fixture && (JSON.parse(fixture) as Record<string, string>);
        for (const [path, kind] of rows) {
          const properties = wrongKindProperties(path, kind as 'array' | 'object');
          const violations = findPropertyShapeViolations(type, properties);
          const expected = explicit ? explicit[path] === kind : row.refused;
          // ApiGatewayV2::Route captures RequestParameters as an object
          // and RequestParameters[] too. The parent fails before the item.
          const parent = path.slice(0, -2);
          const refusedAt =
            path.endsWith('[]') && shapes[type]?.[parent] === 'object' ? parent : path;
          expect(
            violations.map((v) => v.path),
            `${type} ${path}`
          ).toEqual(expected ? [refusedAt.replaceAll('[]', '[0]')] : []);
        }
        return [];
      }
      if (rows.length === 0) return [];
      const digest = createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 12);
      return [`property-shape-unprobed ${type} ${rows.length} ${digest}`];
    });
  expect([...measured], 'stale supplemental shapes').toEqual([]);
  return lines;
}

const baseline = read(BASELINE).split('\n');
const baselineLines = baseline.filter((l) => l.trim() !== '' && !l.startsWith('#'));

describe('every measured pre-flight entry carries a verdict (#8241)', () => {
  it('captures the combinator and orphan lists of the whole registry (floors, so a dead parser fails)', () => {
    const types = Object.keys(unreachedCapture).sort();
    for (const name of ['nested-required', 'top-level-required', 'top-level-properties', 'closed-objects', 'property-shapes']) {
      expect(Object.keys(capture(name)).sort(), `cfn-registry-${name}.json holds another type set`).toEqual(types);
    }
    const count = (key: 'combinator' | 'orphan'): number =>
      Object.values(unreachedCapture).reduce((n, row) => n + Object.keys(lists(row)[key]).length, 0);
    expect(count('combinator')).toBeGreaterThanOrEqual(700);
    expect(count('orphan')).toBeGreaterThanOrEqual(150);
  });

  it('spells every row flag strictly, and records a property-shape verdict on every row it does not baseline', () => {
    // The population tests skip a row on a truthy flag; this baseline keys on
    // `=== true`, so any other spelling would escape both.
    for (const [, measured] of MEASUREMENTS) {
      for (const [type, row] of Object.entries(readTypes<Row>(`tests/fixtures/${measured}.json`))) {
        for (const flag of ['unrecognized', 'unmodelled', 'notValidated'] as const) {
          if (flag in row) expect(row[flag], `${measured} ${type} ${flag}`).toBe(true);
        }
      }
    }
    // The other measurements' population tests already require theirs; a
    // shape row without `refused` read as "not refused".
    for (const [type, row] of Object.entries(readTypes<Row>('tests/fixtures/cfn-property-shape-measured.json'))) {
      if (row.unrecognized !== true) expect(typeof row.refused, type).toBe('boolean');
    }
  });

  it('extends a property-shape verdict to a whole type only where no other measurement saw early validation', () => {
    // The primary probe measures one path and extends that verdict to the type. That holds
    // because CloudFormation's early validation is per type: a type accepting
    // the wrong kind never refused anything else. A type that did is the
    // counterexample the extrapolation would hide.
    const measured = (name: string) => readTypes<Record<string, unknown>>(`tests/fixtures/${name}.json`);
    const top = measured('cfn-top-level-required-measured');
    const undeclared = measured('cfn-undeclared-measured');
    const nested = measured('cfn-nested-required-measured');
    const sawValidation = (type: string): boolean =>
      ((top[type]?.['refused'] as string[] | undefined)?.length ?? 0) > 0 ||
      undeclared[type]?.['refused'] === true ||
      ((undeclared[type]?.['nested'] as { refused: string[] } | undefined)?.refused.length ?? 0) > 0 ||
      Object.values((nested[type]?.['paths'] as Record<string, { refused: string[] }> | undefined) ?? {}).some(
        (cell) => cell.refused.length > 0
      );
    const accepting = Object.entries(readTypes<Row>('tests/fixtures/cfn-property-shape-measured.json'))
      .filter(([, row]) => row.refused === false)
      .map(([type]) => type);
    expect(accepting.length).toBeGreaterThanOrEqual(100);
    expect(accepting.filter(sawValidation)).toEqual([]);
  });

  it('holds the fixture-derived tables, which take precedence at runtime, to the registry captures', () => {
    const wrong: string[] = [];
    const nested = capture('nested-required') as Record<string, Lists | null>;
    for (const [type, rows] of NESTED_REQUIRED) {
      for (const [path, members] of rows) {
        const captured = nested[type]?.[path];
        if (JSON.stringify(captured && [...captured].sort()) !== JSON.stringify(members)) wrong.push(`NESTED_REQUIRED ${type} ${path}`);
      }
    }
    const closed = capture('closed-objects') as Record<string, Lists>;
    for (const [type, json] of CLOSED_OBJECT_MEMBERS) {
      for (const [path, members] of Object.entries(JSON.parse(json) as Lists)) {
        const captured = closed[type]?.[path];
        if (JSON.stringify(captured && [...captured].sort()) !== JSON.stringify([...members].sort())) {
          wrong.push(`CLOSED_OBJECT_MEMBERS ${type} ${path}`);
        }
      }
    }
    const shapes = capture('property-shapes') as Record<string, Record<string, string>>;
    for (const [type, json] of PROPERTY_SHAPES) {
      for (const [path, kind] of Object.entries(JSON.parse(json) as Record<string, string>)) {
        if (shapes[type]?.[path] !== kind) wrong.push(`PROPERTY_SHAPES ${type} ${path}`);
      }
    }
    expect(wrong, 'a schema fixture and the registry capture disagree; refresh both').toEqual([]);
  });

  it('holds every runtime combinator / orphan row to the registry capture, and each measured one to its measured members', () => {
    const wrong: string[] = [];
    for (const [table, key] of [
      [NESTED_REQUIRED_IN_COMBINATORS, 'combinator'],
      [NESTED_REQUIRED_IN_ORPHANS, 'orphan'],
    ] as const) {
      for (const [type, rows] of table) {
        for (const [path, members] of rows) {
          const captured = lists(unreachedCapture[type])[key][path];
          if (JSON.stringify(captured && [...captured].sort()) !== JSON.stringify(members)) {
            wrong.push(`${type} ${path}: the runtime table and the registry capture disagree`);
          }
        }
      }
    }
    const measured = [...CFN_ENFORCED_COMBINATOR_PATHS, ...CFN_ENFORCED_ORPHAN_PATHS].flatMap(([type, paths]) =>
      [...paths].map((path) => `${type} ${path}`)
    );
    expect(measured.sort()).toEqual([...MEASURED_UNREACHED_MEMBERS.keys()].sort());
    for (const [entry, members] of MEASURED_UNREACHED_MEMBERS) {
      const [type, path] = entry.split(' ') as [string, string];
      const row = lists(unreachedCapture[type]);
      const captured = row.combinator[path] ?? row.orphan[path];
      if (JSON.stringify(captured && [...captured].sort()) !== JSON.stringify(members)) {
        wrong.push(`${entry}: the list changed since it was measured; re-measure`);
      }
    }
    const shapes = capture('property-shapes') as Record<string, Record<string, string>>;
    for (const [entry, cell] of combinators) {
      const [type, path] = entry.split(' ') as [string, string];
      const captured = lists(unreachedCapture[type]).combinator[path];
      expect(typeof cell.refused, entry).toBe('boolean');
      expect(captured && [...captured].sort(), entry).toEqual(cell.required);
      expect(CFN_ENFORCED_COMBINATOR_PATHS.get(type)?.has(path) ?? false, entry).toBe(cell.refused);
      const matches = Object.entries(shapes[type] ?? {}).filter(
        ([key, kind]) => kind === 'object' && key.replaceAll('[]', '') === path
      );
      expect(matches, entry).toHaveLength(1);
      const indexed = matches[0]![0];
      // The shape probe for an expected array supplies {} at the target,
      // wrapping every ancestor and array item exactly as in the capture.
      const properties = wrongKindProperties(indexed, 'array');
      expect(
        findNestedRequiredViolations(type, properties).some((v) => v.path === indexed.replaceAll('[]', '[0]')),
        entry
      ).toBe(cell.refused);
    }
    expect(wrong).toEqual([]);
  });

  it('classifies every orphan root it lists, and no measured path under one', () => {
    expect(unreachedEntries(unreachedCapture).findings).toEqual([]);
  });

  it('flags a new path under a measured root, which the root alone does not cover', () => {
    const route53 = lists(unreachedCapture['AWS::Route53::RecordSet']);
    const capture = {
      ...unreachedCapture,
      'AWS::Route53::RecordSet': { ...route53, orphan: { ...route53.orphan, 'GeoProximityLocation.Other': ['X'] } },
    };
    const added = unreachedEntries(capture).lines.filter((l) => !baselineLines.includes(l));
    expect(added).toEqual(['nested-required-orphan AWS::Route53::RecordSet GeoProximityLocation.Other X']);
  });

  it('holds the baseline EQUAL to every entry with no verdict (a ratchet: it only shrinks)', () => {
    const computed = [
      ...unmeasuredRows(),
      ...unsentSites(),
      ...unprobedShapes(),
      ...unreachedEntries(unreachedCapture).lines,
    ].sort();
    expect(
      computed.filter((l) => !baselineLines.includes(l)),
      'entries with no verdict, or whose capture rows changed: measure them (the runbook, "A registry capture changed"); one no measurement reaches gets its line rewritten or added in a reviewed PR'
    ).toEqual([]);
    expect(
      baselineLines.filter((l) => !computed.includes(l)),
      `measured or gone: delete these lines from ${BASELINE} and lower its ceiling and CEILING here`
    ).toEqual([]);
    // Exact, so a duplicated line or an unsorted file fails too.
    expect(baselineLines).toEqual(computed);
    expect(baseline).toContain(`# Ceiling: ${baselineLines.length}`);
    expect(baselineLines.length).toBe(CEILING);
  });
});
