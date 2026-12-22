import { describe, it, expect, vi } from 'vite-plus/test';

// go-to-k/cdkd#8079 (recurrence of #7713): a `replace` verdict measured on a
// CHANGED value also fired on a REMOVAL, which CloudFormation applies in
// place for a property the registry schema leaves mutable. Generated over
// every replace-deciding rule (hand `replacementProperties`, spec-replacement
// paths, `conditionalReplacements` predicates) × {change, removal}, driven
// through the diff: a removal replaces only when the schema makes a path under
// it create-only or `MEASURED_REMOVAL_REPLACEMENTS` holds a measured row.

vi.mock('../../../src/utils/logger.js', () => {
  const noop = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...noop, child: () => noop }) };
});

vi.mock('../../../src/provisioning/create-only-properties.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/provisioning/create-only-properties.js')
  >('../../../src/provisioning/create-only-properties.js');
  const { CREATE_ONLY_PATHS_SNAPSHOT } = await vi.importActual<
    typeof import('../../../src/provisioning/create-only-snapshot.generated.js')
  >('../../../src/provisioning/create-only-snapshot.generated.js');
  return {
    ...actual,
    // The committed snapshot plus the spec paths: what a failed DescribeType
    // answers, so no AWS call.
    getCreateOnlyPropertyPaths: async (type: string) =>
      actual.withSpecReplacementPaths(type, CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? []),
  };
});

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';
import { MEASURED_REMOVAL_REPLACEMENTS } from '../../../src/analyzer/replacement-rules/removal-arm.js';
import { SPEC_REPLACEMENT_PATHS } from '../../../src/analyzer/replacement-rules/spec-replacement-properties.generated.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { createOnlyChangeRequiresReplacement } from '../../../src/provisioning/create-only-properties.js';
import type { ReplacementSiblings } from '../../../src/analyzer/replacement-rules/types.js';
import type { StackState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;

/** The diff's verdict for `key` when the resource goes from `before` to `after`. */
async function verdict(type: string, key: string, before: Bag, after: Bag): Promise<boolean> {
  const state: StackState = {
    version: 1,
    stackName: 'RemovalArm',
    resources: { R: { physicalId: 'p-1', resourceType: type, properties: before, attributes: {} } },
    outputs: {},
    lastModified: 0,
  };
  const changes = await new DiffCalculator().calculateDiff(state, {
    Resources: { R: { Type: type, Properties: after } },
  });
  const pc = changes.get('R')?.propertyChanges?.find((c) => c.path === key);
  if (pc === undefined) throw new Error(`${type}#${key}: no property change`);
  return pc.requiresReplacement;
}

/** `value` nested under `path` (`['A', 'B']` -> `{ A: { B: value } }`). */
const nest = (path: readonly string[], value: unknown): unknown =>
  path.reduceRight<unknown>((inner, segment) => ({ [segment]: inner }), value);

/** The schema's own verdict: a create-only path under `key` moved (a removal included). */
const schemaReplaces = (type: string, key: string, before: Bag, after: Bag): boolean =>
  createOnlyChangeRequiresReplacement(
    CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? [],
    key,
    before[key],
    after[key],
    (a, b) => JSON.stringify(a) === JSON.stringify(b)
  );

const measured = (type: string, path: readonly string[]): boolean =>
  MEASURED_REMOVAL_REPLACEMENTS.has(`${type}#${path.join('.')}`);

/** Old values a removal is tried from: generic shapes plus the ones the predicates key on. */
const SAMPLES: readonly unknown[] = [
  'x',
  'default',
  'dedicated',
  'single-az',
  'EXTERNAL',
  7,
  true,
  ['a'],
  ['us-east-1a'],
  [{ A: 1 }],
  { A: 'b' },
  { VpcId: 'vpc-1' },
  { Name: 'n' },
  { BudgetName: 'n' },
  { ThingTypeDescription: 'd' },
  { InstanceTypes: ['m5.large'], Type: 'EC2' },
];
/** Unchanged sibling bags a predicate may read. */
const SIBLINGS: readonly Bag[] = [
  {},
  { Engine: 'memcached', NumCacheNodes: 1 },
  { Engine: 'memcached', AZMode: 'single-az', NumCacheNodes: 1 },
];

const registry = new ReplacementRulesRegistry();
const hand = [...registry.rules].flatMap(([type, rule]) =>
  [...rule.replacementProperties].map((key) => ({ type, key }))
);
const spec = [...SPEC_REPLACEMENT_PATHS].flatMap(([type, paths]) =>
  paths.map((path) => ({ type, path }))
);
/** Every (conditional rule, old sample, siblings) whose predicate replaces on a removal. */
const conditionalRemovals = [...registry.rules].flatMap(([type, rule]) =>
  [...(rule.conditionalReplacements ?? [])].flatMap(([key, predicate]) =>
    SAMPLES.flatMap((sample) =>
      SIBLINGS.filter((extra) => !(key in extra)).flatMap((extra) => {
        const siblings: ReplacementSiblings = {
          oldProperties: { ...extra, [key]: sample },
          newProperties: { ...extra },
        };
        return predicate(sample, undefined, siblings) ? [{ type, key, sample, extra }] : [];
      })
    )
  )
);

describe('removal arm of the replacement decision (go-to-k/cdkd#8079)', () => {
  it('reads every rule source (floors, so an empty one cannot pass)', () => {
    expect(hand.length).toBeGreaterThan(90);
    expect(spec.length).toBeGreaterThan(30);
    expect(new Set(conditionalRemovals.map((c) => `${c.type}#${c.key}`)).size).toBeGreaterThan(15);
  });

  it('a hand replacement property replaces on a change', async () => {
    for (const { type, key } of hand) {
      expect(await verdict(type, key, { [key]: 'a' }, { [key]: 'b' }), `${type}#${key}`).toBe(true);
    }
  });

  it('a hand replacement property replaces on a removal only when create-only or measured', async () => {
    const inPlace: string[] = [];
    for (const { type, key } of hand) {
      const before = { [key]: 'a' };
      const expected = schemaReplaces(type, key, before, {}) || measured(type, [key]);
      if (!expected) inPlace.push(`${type}#${key}`);
      expect(await verdict(type, key, before, {}), `${type}#${key}`).toBe(expected);
    }
    // CloudFormation fails this removal rather than replacing (#8079 A/B),
    // and Cloud Control refuses it the same way.
    expect(inPlace).toContain('AWS::EC2::Volume#KmsKeyId');
    expect(inPlace).toContain('AWS::AppSync::GraphQLApi#Visibility');
    expect(inPlace).toContain('AWS::AppSync::GraphQLApi#ApiType');
    expect(inPlace).not.toContain('AWS::Events::Rule#EventBusName');
  });

  it('a spec-replacement path replaces on a change', async () => {
    for (const { type, path } of spec) {
      const key = path[0]!;
      const before = { [key]: nest(path.slice(1), 'a') };
      const after = { [key]: nest(path.slice(1), 'b') };
      expect(await verdict(type, key, before, after), `${type}#${path.join('.')}`).toBe(true);
    }
  });

  it('a spec-replacement path replaces on a removal only when measured', async () => {
    for (const { type, path } of spec) {
      const key = path[0]!;
      const label = `${type}#${path.join('.')}`;
      const before = { [key]: nest(path.slice(1), 'a') };
      // The whole property removed: gated.
      const expected = schemaReplaces(type, key, before, {}) || measured(type, path);
      expect(await verdict(type, key, before, {}), `${label} -> {}`).toBe(expected);
      // A nested member removed while its block stays keeps the replacement
      // (the Cloud Control update would carry it back from the live model).
      if (path.length > 1) {
        const after = { [key]: nest(path.slice(1, -1), {}) };
        expect(await verdict(type, key, before, after), `${label} (member)`).toBe(true);
      }
    }
    expect(await verdict('AWS::AppConfig::ConfigurationProfile', 'Type', { Type: 'x' }, {})).toBe(
      false
    );
  });

  it('a conditional rule replacing on a removal holds only when create-only or measured', async () => {
    for (const { type, key, sample, extra } of conditionalRemovals) {
      const before = { ...extra, [key]: sample };
      const label = `${type}#${key} from ${JSON.stringify(sample)}`;
      const got = await verdict(type, key, before, { ...extra });
      // A schema create-only key is the predicate's own call (the diff may
      // normalize a sample the predicate then reads differently): only the
      // two arms this module decides are asserted.
      if (measured(type, [key])) expect(got, label).toBe(true);
      else if (!schemaReplaces(type, key, before, extra)) expect(got, label).toBe(false);
    }
  });

  it('a measured row never raises a removal its predicate keeps in place', async () => {
    let checked = 0;
    for (const [type, rule] of registry.rules) {
      for (const [key, predicate] of rule.conditionalReplacements ?? []) {
        if (!measured(type, [key])) continue;
        for (const sample of SAMPLES) {
          for (const extra of SIBLINGS.filter((bag) => !(key in bag))) {
            const before = { ...extra, [key]: sample };
            const siblings = { oldProperties: before, newProperties: { ...extra } };
            if (predicate(sample, undefined, siblings)) continue;
            if (schemaReplaces(type, key, before, extra)) continue;
            checked++;
            const label = `${type}#${key} from ${JSON.stringify(sample)}`;
            expect(await verdict(type, key, before, { ...extra }), label).toBe(false);
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(20);
  });

  it('every measured row replaces on its removal and names its evidence', async () => {
    const reached = new Set(conditionalRemovals.map((c) => `${c.type}#${c.key}`));
    for (const [row, evidence] of MEASURED_REMOVAL_REPLACEMENTS) {
      expect(evidence.refs.length, row).toBeGreaterThan(0);
      const [type, dotted] = row.split('#') as [string, string];
      const path = dotted.split('.');
      const key = path[0]!;
      const conditional = registry.rules.get(type)?.conditionalReplacements?.has(key) ?? false;
      // A conditional row must be one whose predicate replaces on a removal;
      // any other row is driven here.
      if (conditional) expect(reached.has(row), row).toBe(true);
      else {
        const set = evidence.onlyWhenSet;
        // A set value is a true flag or a non-empty list; either shape may replace.
        const member = evidence.onlyWhenMemberDeclared;
        const leaves =
          member !== undefined ? [{ [member]: 'a' }] :
          set === true ? [true, ['a']] : set !== undefined ? [{ [set]: true }, { [set]: ['a'] }] : [evidence.onlyWhenEnabled ? true : 'a'];
        const verdicts = await Promise.all(leaves.map((leaf) => verdict(type, key, { [key]: nest(path.slice(1), leaf) }, {})));
        expect(verdicts.includes(true), row).toBe(true);
      }
    }
  });

  it('a schema create-only property still replaces on a removal', async () => {
    // Not a hand rule nor a spec path: the schema decides, a removal included.
    expect(await verdict('AWS::EFS::FileSystem', 'PerformanceMode', { PerformanceMode: 'maxIO' }, {})).toBe(
      true
    );
  });

  it.each([true, 'true', 'TrUe', false, 'false', 'FALSE'])('judges removal of EnablePrimaryIpv6=%s by the previous flag (#8040)', async (old) => {
    const key = 'EnablePrimaryIpv6';
    expect(await verdict('AWS::EC2::NetworkInterface', key, { [key]: old }, {})).toBe(
      old === true || old === 'true' || old === 'TrUe'
    );
  });

  it('replaces an ENI on removing its connection tracking settings (#8040)', async () => {
    const type = 'AWS::EC2::NetworkInterface';
    const key = 'ConnectionTrackingSpecification';
    const before = { [key]: { TcpEstablishedTimeout: 600, UdpTimeout: 45, UdpStreamTimeout: 120 } };
    expect(await verdict(type, key, before, {})).toBe(true);
  });

  it('replaces a model package on removing either conditional key and handles metadata removal in place (#8040)', async () => {
    const type = 'AWS::SageMaker::ModelPackage';
    const group = { ModelPackageGroupName: 'example' };
    const before = { ...group, SourceUri: 'urn:audit:seven' };
    expect(await verdict(type, 'SourceUri', before, group)).toBe(true);
    const card = { ModelCardStatus: 'Draft', ModelCardContent: '{}' };
    expect(await verdict(type, 'ModelCard', { ...group, ModelCard: card }, group)).toBe(true);
    expect(await verdict(type, 'CustomerMetadataProperties', { ...before, CustomerMetadataProperties: { audit: 'seven' } }, before)).toBe(false);
  });

  // Only the description-and-attributes removal was measured (#8799); the
  // one-member rows follow the #7083 predicate's change verdict.
  it.each([
    ['a description and searchable attributes', { ThingTypeDescription: 'd1', SearchableAttributes: ['attr1'] }, true],
    ['a description only', { ThingTypeDescription: 'd1' }, true],
    ['searchable attributes only', { SearchableAttributes: ['attr1'] }, true],
    // CloudFormation failed this removal in place ("Must specify thing type
    // properties") rather than replacing, as Cloud Control does.
    [
      'only Mqtt5Configuration',
      { Mqtt5Configuration: { PropagatingAttributes: [{ UserPropertyKey: 'k1', ConnectionAttribute: 'iot:ClientId' }] } },
      false,
    ],
  ])('judges a thing type removing ThingTypeProperties that held %s by its predicate (#8799)', async (_label, block, expected) => {
    const type = 'AWS::IoT::ThingType';
    expect(await verdict(type, 'ThingTypeProperties', { ThingTypeProperties: block }, {})).toBe(expected);
  });

  it('a removal-only row leaves a change in place', async () => {
    const type = 'AWS::ElasticLoadBalancing::LoadBalancer';
    const check = (target: string) => ({ HealthCheck: { Target: target } });
    expect(await verdict(type, 'HealthCheck', check('TCP:80'), check('TCP:81'))).toBe(false);
    expect(await verdict(type, 'HealthCheck', check('TCP:80'), {})).toBe(true);
  });
});
