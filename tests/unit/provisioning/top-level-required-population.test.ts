/**
 * The population of the top-level `required` pre-flight (go-to-k/cdkd#8082):
 * every registry type whose schema lists a top-level `required` property.
 *
 * - The population is derived from the committed registry snapshot
 *   (`tests/fixtures/cfn-registry-top-level-required.json`), never from the
 *   154 schema fixtures the check read before #8082.
 * - Every population type is MEASURED for its current list
 *   (`tests/fixtures/cfn-top-level-required-measured.json`): its change set
 *   refused some properties (gated), refused none (measured, not gated), or
 *   the region did not recognise the type. A type a snapshot refresh adds, or
 *   whose list it changes, fails here until it is re-measured
 *   (`scripts/measure-top-level-required.ts`), so no type joins unchecked.
 * - The gate is driven per type through each entry point's own selection: the
 *   deploy pre-flight (`validateTopLevelRequiredProperties`, the registry's
 *   `validateResourceProperties`) and `cdkd import`'s
 *   (`refuseImportPropertyViolations`).
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  CFN_ENFORCED_TOP_LEVEL_TYPES,
  EXECUTION_ENFORCED_TOP_LEVEL_TYPES,
  UNCHECKED_TOP_LEVEL_REQUIRED_TYPES,
  enforcedTopLevelRequired,
  findTopLevelRequiredViolation,
} from '../../../src/provisioning/top-level-required.js';
import {
  CFN_REFUSED_TOP_LEVEL_REQUIRED,
  TOP_LEVEL_REQUIRED,
} from '../../../src/provisioning/top-level-required.generated.js';
import { validateTopLevelRequiredProperties } from '../../../src/provisioning/provider-registry/validate.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { refuseImportPropertyViolations } from '../../../src/cli/commands/import/required-properties.js';
import { FALLBACK_NAME_RULES } from '../../../src/provisioning/resource-name/fallback-rules.js';

const ROOT = resolve(__dirname, '../../..');
const readJson = <T>(path: string): T => JSON.parse(readFileSync(join(ROOT, path), 'utf8')) as T;

const snapshot = readJson<{ types: Record<string, string[][]> }>(
  'tests/fixtures/cfn-registry-top-level-required.json'
).types;
type Row = { required: string[]; refused?: string[]; other?: string[]; unrecognized?: true };
const measured = readJson<{ types: Record<string, Row> }>(
  'tests/fixtures/cfn-top-level-required-measured.json'
).types;

/** Type -> its current schema list, for every type listing one. */
const population = new Map(
  Object.entries(snapshot)
    .filter(([, paths]) => paths.length > 0)
    .map(([type, paths]) => [type, paths.map((p) => p[0]!).sort()] as const)
);

/** The properties cdkd generates itself for `type` (#5095), never refused. */
const generatedName = (type: string): string | undefined => {
  const rule = Object.prototype.hasOwnProperty.call(FALLBACK_NAME_RULES, type)
    ? FALLBACK_NAME_RULES[type]
    : undefined;
  return rule !== undefined && rule.nestedIn === undefined ? rule.nameProperty : undefined;
};

/** What `Properties: {}` must be refused for, per enforced type. */
const expectedMissing = (type: string): string[] =>
  (enforcedTopLevelRequired(type) ?? []).filter((p) => p !== generatedName(type));

describe('top-level required population (#8082)', () => {
  it('reads the whole registry, not the 154 schema fixtures (a floor, so a dead parser fails)', () => {
    expect(population.size).toBeGreaterThanOrEqual(1500);
    expect(TOP_LEVEL_REQUIRED.size).toBe(population.size);
    expect(CFN_REFUSED_TOP_LEVEL_REQUIRED.size).toBeGreaterThanOrEqual(1000);
    // The #8082 row: a Cloud Control type with no schema fixture.
    expect(population.get('AWS::ElasticLoadBalancingV2::ListenerRule')).toEqual([
      'Actions',
      'Conditions',
      'Priority',
    ]);
  });

  it('ships the snapshot list for every type (the generator read the registry)', () => {
    const differs = [...population]
      .filter(([type, list]) => JSON.stringify(TOP_LEVEL_REQUIRED.get(type)) !== JSON.stringify(list))
      .map(([type]) => type);
    expect(differs, 'run `vp run gen:top-level-required`').toEqual([]);
  });

  it('measures every population type for its CURRENT list, and nothing else', () => {
    const unmeasured = [...population.keys()].filter((type) => measured[type] === undefined);
    const changed = [...population]
      .filter(([type, list]) => measured[type] && JSON.stringify(measured[type]!.required) !== JSON.stringify(list))
      .map(([type]) => type);
    const stale = Object.keys(measured).filter((type) => !population.has(type));
    expect(
      unmeasured,
      'types whose schema lists a top-level required property but no measurement exists; run scripts/measure-top-level-required.ts'
    ).toEqual([]);
    expect(changed, 'the schema list changed since the measurement; re-measure').toEqual([]);
    expect(stale, 'measured types the snapshot no longer lists; re-measure').toEqual([]);
  });

  it('records only the expected measurement shapes', () => {
    for (const [type, row] of Object.entries(measured)) {
      if (row.unrecognized) {
        expect(row.refused, type).toBeUndefined();
        continue;
      }
      expect(Array.isArray(row.refused), type).toBe(true);
      // CloudFormation may also name an arm of a schema `oneOf` / `anyOf`
      // (Route53 RecordSet: HostedZoneId, HostedZoneName); only listed ones gate.
      const gated = CFN_REFUSED_TOP_LEVEL_REQUIRED.get(type) ?? [];
      expect(gated, type).toEqual(row.refused!.filter((p) => row.required.includes(p)));
    }
  });

  it('records a non-required validation message only where reviewed (a reworded refusal would hide there)', () => {
    const withOther = Object.entries(measured)
      .filter(([, row]) => row.other !== undefined)
      .map(([type, row]) => [type, row.other!.map((m) => m.split(':')[0])] as const);
    // None today: AWS stopped returning `AWS::Config::ConfigRule`'s
    // CONFIG_RECORDER_VALIDATION in the #8318 measurement (the account has no
    // recorder). An AWS-side change that may come back: review it then.
    expect(withOther).toEqual([]);
    for (const [, row] of Object.entries(measured)) {
      for (const m of row.other ?? []) expect(m).not.toMatch(/required/i);
    }
  });

  it('gates exactly the refused properties, plus execution-measured types, minus reviewed exceptions', () => {
    for (const type of population.keys()) {
      const row = measured[type]!;
      const want = new Set((row.refused ?? []).filter((p) => population.get(type)!.includes(p)));
      if (EXECUTION_ENFORCED_TOP_LEVEL_TYPES.has(type)) {
        for (const p of population.get(type)!) want.add(p);
      }
      const expected =
        UNCHECKED_TOP_LEVEL_REQUIRED_TYPES.has(type) || want.size === 0 ? undefined : [...want].sort();
      expect(enforcedTopLevelRequired(type), type).toEqual(expected);
      expect(CFN_ENFORCED_TOP_LEVEL_TYPES.has(type), type).toBe(expected !== undefined);
    }
    for (const type of [...EXECUTION_ENFORCED_TOP_LEVEL_TYPES, ...UNCHECKED_TOP_LEVEL_REQUIRED_TYPES.keys()]) {
      expect(population.has(type), `${type} names no population type`).toBe(true);
    }
    // Every reviewed exception is one CloudFormation does refuse.
    for (const type of UNCHECKED_TOP_LEVEL_REQUIRED_TYPES.keys()) {
      expect(measured[type]!.refused!.length, type).toBeGreaterThan(0);
    }
  });

  it('refuses `Properties: {}` of every enforced type, and of no other type, by the finder', () => {
    for (const type of population.keys()) {
      const want = expectedMissing(type);
      expect(findTopLevelRequiredViolation(type, {}, undefined)?.missing, type).toEqual(
        want.length > 0 ? want : undefined
      );
      // Declaring every listed property satisfies it.
      const full = Object.fromEntries(population.get(type)!.map((p) => [p, 'x']));
      expect(findTopLevelRequiredViolation(type, full, undefined), type).toBeUndefined();
    }
  });

  const resources = [...population.keys()].map((type, i) => ({
    logicalId: `R${i}`,
    resourceType: type,
    properties: {} as Record<string, unknown>,
  }));
  const refusedLines = (message: string): Set<string> =>
    new Set(
      [...message.matchAll(/^ {2}- (R\d+) \(([^)]+)\): missing required propert(?:y|ies) (.+)$/gm)].map(
        (m) => `${m[2]} ${m[3]}`
      )
    );
  const expectedLines = new Set(
    [...population.keys()]
      .filter((type) => expectedMissing(type).length > 0)
      .map((type) => `${type} ${expectedMissing(type).join(', ')}`)
  );

  it('refuses every enforced type through the deploy pre-flight', () => {
    let message = '';
    try {
      validateTopLevelRequiredProperties(resources);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(refusedLines(message)).toEqual(expectedLines);

    const registry = new ProviderRegistry();
    (registry as unknown as { logger: Record<string, unknown> }).logger = {
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    };
    const listenerRule = {
      logicalId: 'Rule',
      resourceType: 'AWS::ElasticLoadBalancingV2::ListenerRule',
      properties: { ListenerArn: 'arn', Conditions: [], Priority: 1 },
    };
    expect(() => registry.validateResourceProperties([listenerRule])).toThrow(
      /Rule \(AWS::ElasticLoadBalancingV2::ListenerRule\): missing required property Actions/
    );
  });

  it('refuses every enforced type through cdkd import', async () => {
    let message = '';
    try {
      await refuseImportPropertyViolations(
        resources.map(({ logicalId, resourceType }) => ({
          logicalId,
          resource: { Type: resourceType, Properties: {} },
        })),
        undefined,
        'nothing was recorded'
      );
    } catch (error) {
      message = (error as Error).message;
    }
    expect(refusedLines(message)).toEqual(expectedLines);
  });
});
