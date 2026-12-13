/**
 * Every entry of the measured template pre-flights carries a verdict
 * (go-to-k/cdkd#8241): CloudFormation was measured to refuse it (gated),
 * measured to accept it (not gated), or it is a line of the shrink-only
 * baseline `scripts/preflight-unmeasured-baseline.txt`.
 *
 * The per-check population tests already hold every registry type to a
 * measured row of the CURRENT capture (`top-level-required-population.test.ts`,
 * `undeclared-and-nested-required-population.test.ts`). Two kinds of entry
 * passed them with no verdict, and are held here:
 *
 * - A row the measurement could not take: the region did not recognise the
 *   type (`unrecognized`, mostly types us-east-1 does not offer), or the
 *   schema walk refuses a conditional schema (`unmodelled`, a `null` capture).
 *   Such a row satisfied "measured" while gating nothing.
 * - A nested `required` list the schema reaches only through a combinator arm
 *   or under an unreferenced definition (#7953). Its population came from the
 *   154 schema fixtures, so the rest of the registry had no row at all; it is
 *   now `tests/fixtures/cfn-registry-unreached-nested-required.json`.
 *
 * A capture refresh that adds such an entry fails here until it is measured
 * (a region-only type in its `homeRegions` region) — never by adding a line.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import {
  CFN_ENFORCED_COMBINATOR_PATHS,
  CFN_ENFORCED_ORPHAN_PATHS,
} from '../../../src/provisioning/nested-required.js';
import {
  NESTED_REQUIRED_IN_COMBINATORS,
  NESTED_REQUIRED_IN_ORPHANS,
} from '../../../src/provisioning/nested-required.generated.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';

const ROOT = resolve(__dirname, '../../..');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');
const readTypes = <T>(path: string): Record<string, T> => (JSON.parse(read(path)) as { types: Record<string, T> }).types;

type Lists = Record<string, string[]>;
type Unreached = { combinator: Lists; orphan: Lists } | null;
type Row = { unrecognized?: true; unmodelled?: true };

const BASELINE = 'scripts/preflight-unmeasured-baseline.txt';
/** Literal, so raising it shows in review: the baseline only shrinks. */
const CEILING = 984;

const unreachedCapture = readTypes<Unreached>('tests/fixtures/cfn-registry-unreached-nested-required.json');

/**
 * Orphan ROOT definitions (the first segment of an orphan key) that are NOT
 * template properties, so none of their paths can be declared or measured
 * (reviewed, #7953). WAFv2's dead `Rules` definition, named like the declared
 * property, repeats that property's rows; the capture drops them.
 */
const ORPHAN_ROOTS_NOT_TEMPLATE_PATHS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['AWS::ApiGatewayV2::Integration', new Set(['Tag'])],
  ['AWS::DynamoDB::Table', new Set(['DeprecatedKeySchema'])],
  ['AWS::GameLift::GameServerGroup', new Set(['GameServerGroup'])],
  ['AWS::WAFv2::WebACL', new Set(['ExcludedRules'])],
]);

/**
 * `<type> <path>` of a combinator or orphan list a CREATE change set was
 * measured to ACCEPT empty: a verdict that gates nothing. Empty today.
 */
const CFN_ACCEPTED_UNREACHED_PATHS: ReadonlySet<string> = new Set<string>([]);

const isMeasured = (table: ReadonlyMap<string, ReadonlySet<string>>, type: string, path: string): boolean =>
  (table.get(type)?.has(path) ?? false) || CFN_ACCEPTED_UNREACHED_PATHS.has(`${type} ${path}`);

/**
 * The baseline lines `capture` needs, and the findings no line may excuse:
 * a path both measured and under a listed root, or a listed root that is a
 * declared property or holds no path.
 */
function unreachedEntries(capture: Record<string, Unreached>): { lines: string[]; findings: string[] } {
  const lines: string[] = [];
  const findings: string[] = [];
  for (const [type, row] of Object.entries(capture)) {
    if (row === null) {
      lines.push(`nested-required-unreached ${type}`);
      continue;
    }
    for (const path of Object.keys(row.combinator)) {
      if (!isMeasured(CFN_ENFORCED_COMBINATOR_PATHS, type, path)) {
        lines.push(`nested-required-combinator ${type} ${path}`);
      }
    }
    const listed = ORPHAN_ROOTS_NOT_TEMPLATE_PATHS.get(type);
    for (const path of Object.keys(row.orphan)) {
      const measured = isMeasured(CFN_ENFORCED_ORPHAN_PATHS, type, path);
      const isListed = listed?.has(path.split('.')[0]!) ?? false;
      if (measured && isListed) findings.push(`${type} ${path}: measured and its root listed`);
      else if (!measured && !isListed) lines.push(`nested-required-orphan ${type} ${path}`);
    }
  }
  for (const [type, roots] of ORPHAN_ROOTS_NOT_TEMPLATE_PATHS) {
    for (const root of roots) {
      if (TOP_LEVEL_PROPERTIES.get(type)?.includes(root)) findings.push(`${type} ${root}: a declared property`);
      if (!Object.keys(capture[type]?.orphan ?? {}).some((p) => p.split('.')[0] === root)) {
        findings.push(`${type} ${root}: stale`);
      }
    }
  }
  return { lines, findings };
}

/** One line per measured row the measurement could not take. */
function unmeasuredRows(): string[] {
  const sources: ReadonlyArray<readonly [string, string]> = [
    ['top-level-required', 'tests/fixtures/cfn-top-level-required-measured.json'],
    ['undeclared', 'tests/fixtures/cfn-undeclared-measured.json'],
    ['nested-required', 'tests/fixtures/cfn-nested-required-measured.json'],
    ['property-shape', 'tests/fixtures/cfn-property-shape-measured.json'],
  ];
  return sources.flatMap(([check, path]) =>
    Object.entries(readTypes<Row>(path))
      .filter(([, row]) => row.unrecognized === true || row.unmodelled === true)
      .map(([type]) => `${check} ${type}`)
  );
}

const baseline = read(BASELINE).split('\n');
const baselineLines = baseline.filter((l) => l.trim() !== '' && !l.startsWith('#'));

describe('every measured pre-flight entry carries a verdict (#8241)', () => {
  it('captures the combinator and orphan lists of the whole registry (floors, so a dead parser fails)', () => {
    const nestedTypes = Object.keys(readTypes<unknown>('tests/fixtures/cfn-registry-nested-required.json'));
    expect(Object.keys(unreachedCapture).sort()).toEqual(nestedTypes.sort());
    const count = (key: 'combinator' | 'orphan'): number =>
      Object.values(unreachedCapture).reduce((n, row) => n + Object.keys(row?.[key] ?? {}).length, 0);
    expect(count('combinator')).toBeGreaterThanOrEqual(700);
    expect(count('orphan')).toBeGreaterThanOrEqual(150);
  });

  it('enforces each measured path with the list the registry capture holds', () => {
    const wrong: string[] = [];
    for (const [measured, table, key] of [
      [CFN_ENFORCED_COMBINATOR_PATHS, NESTED_REQUIRED_IN_COMBINATORS, 'combinator'],
      [CFN_ENFORCED_ORPHAN_PATHS, NESTED_REQUIRED_IN_ORPHANS, 'orphan'],
    ] as const) {
      for (const [type, paths] of measured) {
        for (const path of paths) {
          const captured = unreachedCapture[type]?.[key][path];
          if (!captured) wrong.push(`${type} ${path}: not in the registry capture`);
          else if (JSON.stringify([...captured].sort()) !== JSON.stringify(table.get(type)?.get(path))) {
            wrong.push(`${type} ${path}: the runtime table and the registry capture disagree`);
          }
        }
      }
    }
    for (const entry of CFN_ACCEPTED_UNREACHED_PATHS) {
      const [type, path] = entry.split(' ') as [string, string];
      const row = unreachedCapture[type];
      if (!row || !(path in row.combinator || path in row.orphan)) wrong.push(`${entry}: stale`);
      if (CFN_ENFORCED_COMBINATOR_PATHS.get(type)?.has(path) || CFN_ENFORCED_ORPHAN_PATHS.get(type)?.has(path)) {
        wrong.push(`${entry}: also measured enforced`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('classifies every orphan root it lists, and no measured path under one', () => {
    expect(unreachedEntries(unreachedCapture).findings).toEqual([]);
  });

  it('flags a new path under a measured root, which the root alone does not cover', () => {
    const route53 = unreachedCapture['AWS::Route53::RecordSet']!;
    const capture = {
      ...unreachedCapture,
      'AWS::Route53::RecordSet': { ...route53, orphan: { ...route53.orphan, 'GeoProximityLocation.Other': ['X'] } },
    };
    const added = unreachedEntries(capture).lines.filter((l) => !baselineLines.includes(l));
    expect(added).toEqual(['nested-required-orphan AWS::Route53::RecordSet GeoProximityLocation.Other']);
  });

  it('holds every entry with no verdict in the baseline, exactly (a ratchet: it only shrinks)', () => {
    const computed = [...unmeasuredRows(), ...unreachedEntries(unreachedCapture).lines];
    expect(new Set(computed).size, 'one line per entry').toBe(computed.length);
    expect(
      computed.filter((l) => !baselineLines.includes(l)),
      'entries with no verdict: measure them (the runbook, "A registry capture changed"); never add a baseline line'
    ).toEqual([]);
    expect(
      baselineLines.filter((l) => !computed.includes(l)),
      `measured or gone: delete these lines from ${BASELINE} and lower its ceiling and CEILING here`
    ).toEqual([]);
    expect([...baselineLines].sort(), `${BASELINE} is sorted`).toEqual(baselineLines);
    expect(baseline).toContain(`# Ceiling: ${baselineLines.length}`);
    expect(baselineLines.length).toBe(CEILING);
  });
});
