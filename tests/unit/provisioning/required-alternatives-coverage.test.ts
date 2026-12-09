/**
 * Population check for the member-alternatives pre-flight (issue #7942).
 *
 * Every `oneOf` / `anyOf` of member alternatives in a registered type's schema
 * (the fixtures' `requiredAlternatives` section, plus `orphanRequiredAlternatives`
 * under definitions no property reaches (#7953), captured by
 * `scripts/refresh-cfn-schemas.mjs`) must be either a measured rule of
 * `REQUIRED_ALTERNATIVES` with the schema's exact arms, or listed below as
 * measured NOT enforced. A schema refresh that adds one fails here until it is
 * measured, so a new instance cannot slip through as a silently forwarded or
 * dropped block.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vite-plus/test';
import { REQUIRED_ALTERNATIVES } from '../../../src/provisioning/required-alternatives.js';

const FIXTURES = fileURLToPath(new URL('../../fixtures/cfn-schemas/', import.meta.url));

interface Fixture {
  resourceType?: string;
  nestedPropertyPaths?: Record<string, string[]>;
  requiredAlternatives?: Record<string, { kind: 'oneOf' | 'anyOf'; arms: string[][] }>;
  /** Keyed `<Definition>.<path>`: a template path only where a rule was measured there. */
  orphanRequiredAlternatives?: Record<string, { kind: 'oneOf' | 'anyOf'; arms: string[][] }>;
}

const fixtures: Fixture[] = readdirSync(FIXTURES)
  .filter((name) => name.startsWith('AWS-') && name.endsWith('.json'))
  .map((name) => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as Fixture);

const schemaRows = fixtures.flatMap((fixture) =>
  Object.entries({
    ...fixture.orphanRequiredAlternatives,
    ...fixture.requiredAlternatives,
  }).map(([key, value]) => ({
    resourceType: fixture.resourceType!,
    path: key === '#top' ? '' : key,
    ...value,
  }))
);

/**
 * Schema alternatives CloudFormation was measured NOT to enforce: the
 * none-case CREATE change set passed early validation (#7942, us-west-2).
 */
const NOT_ENFORCED: ReadonlyMap<string, string> = new Map([
  [
    'AWS::ElasticLoadBalancingV2::Listener DefaultActions.AuthenticateOidcConfig',
    'a CREATE change set with neither ClientSecret nor UseExistingClientSecret was CREATE_COMPLETE',
  ],
]);

/**
 * Measured rules with no schema combinator behind them: the schema states the
 * constraint only in prose. Each is fenced against the fixture's paths below.
 */
const NOT_IN_SCHEMA: ReadonlySet<string> = new Set([
  'AWS::AutoScaling::AutoScalingGroup LaunchTemplate',
  'AWS::AutoScaling::AutoScalingGroup MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification',
  'AWS::AutoScaling::AutoScalingGroup MixedInstancesPolicy.LaunchTemplate.Overrides.LaunchTemplateSpecification',
]);

const tableRows = [...REQUIRED_ALTERNATIVES].flatMap(([resourceType, rules]) =>
  rules.map((rule) => ({ resourceType, ...rule }))
);
const key = (row: { resourceType: string; path: string }): string =>
  `${row.resourceType} ${row.path}`;

describe('required-alternatives coverage', () => {
  it('captures the schema population it was measured on (floor)', () => {
    // 24 combinators across 10 types at capture time (2026-12-10), one of
    // them under an orphan definition (#7953). A drop means the capture
    // broke, not that the schemas changed.
    expect(schemaRows.length).toBeGreaterThanOrEqual(24);
    expect(
      fixtures.some((f) => Object.keys(f.orphanRequiredAlternatives ?? {}).length > 0)
    ).toBe(true);
  });

  it('classifies every schema combinator: a measured rule with the same arms, or NOT_ENFORCED', () => {
    const unclassified: string[] = [];
    for (const row of schemaRows) {
      if (NOT_ENFORCED.has(key(row))) {
        expect(tableRows.find((rule) => key(rule) === key(row))).toBeUndefined();
        continue;
      }
      const rule = tableRows.find((candidate) => key(candidate) === key(row));
      if (!rule) {
        unclassified.push(`${key(row)} ${row.kind} ${JSON.stringify(row.arms)}`);
        continue;
      }
      expect(rule.arms, key(row)).toEqual(row.arms);
      // `anyOf` permits several arms; only a `oneOf` may refuse them.
      if (row.kind === 'anyOf') expect(rule.refuseSeveral, key(row)).toBe(false);
    }
    expect(unclassified).toEqual([]);
  });

  it('backs every table rule by the schema or by a NOT_IN_SCHEMA measurement', () => {
    const schemaKeys = new Set(schemaRows.map(key));
    const orphans = tableRows
      .map(key)
      .filter((row) => !schemaKeys.has(row) && !NOT_IN_SCHEMA.has(row));
    expect(orphans).toEqual([]);
    // Every NOT_IN_SCHEMA entry is still a table rule.
    expect([...NOT_IN_SCHEMA].filter((row) => !tableRows.some((r) => key(r) === row))).toEqual(
      []
    );
  });

  it('names real schema paths and members for every NOT_IN_SCHEMA rule', () => {
    for (const rule of tableRows.filter((row) => NOT_IN_SCHEMA.has(key(row)))) {
      const fixture = fixtures.find((f) => f.resourceType === rule.resourceType);
      const [top, ...rest] = rule.path.split('.');
      const paths = fixture?.nestedPropertyPaths?.[top!] ?? [];
      for (const member of rule.arms.flat()) {
        expect(paths, `${key(rule)} member ${member}`).toContain(
          [...rest, member].join('.')
        );
      }
    }
  });

  it('keeps arms sorted, members sorted, and no rule path twice per type', () => {
    for (const [resourceType, rules] of REQUIRED_ALTERNATIVES) {
      const paths = rules.map((rule) => rule.path);
      expect(new Set(paths).size, resourceType).toBe(paths.length);
      for (const rule of rules) {
        for (const arm of rule.arms) expect(arm).toEqual([...arm].sort());
        const spelled = rule.arms.map((arm) => arm.join('+'));
        expect(spelled).toEqual([...spelled].sort((a, b) => a.localeCompare(b)));
      }
    }
  });
});
