/**
 * go-to-k/cdkd#9658: a member of a list item the read shows and the template may leave out. The
 * capture after a write compares the two, and a wrong "not shown" makes `drift --revert` refuse.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import { reconcileImportedProperties } from '../../../src/cli/commands/import/pending-changes.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { baselineHoldingExpected } from '../../../src/deployment/expected-baseline.js';
import { sentAsRead } from '../../../src/provisioning/cloud-control/kms-key-spelling.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { unsettledAfterUpdate } from '../../../src/deployment/unsettled-convergence.js';
import { OWN_TAGS, type TagSend } from '../../../src/provisioning/tag-sends.js';
import type { ResourceState } from '../../../src/types/state.js';
import { loadProviderRegistries } from '../_provider-registries.js';

const { realAws } = loadProviderRegistries();
type Bag = Record<string, unknown>;
type Route = 'sdk' | 'cc-api';

/** The capture after an in-place update, by a deploy or a replay; returns the saved record. */
async function captured(
  type: string,
  before: Bag,
  beforeRead: Bag | undefined,
  after: Bag,
  afterRead: Bag,
  provisionedBy: Route,
  tagSends?: TagSend[]
): Promise<ResourceState> {
  const capture = new ObservedCapture({
    logger: { debug: () => {}, warn: () => {} },
    options: { captureObservedState: true, dryRun: false },
    resolver: {} as never,
    providerRegistry: realAws,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
  });
  const base = { physicalId: 'p-1', resourceType: type, provisionedBy, attributes: {}, dependencies: [] };
  const next: Record<string, ResourceState> = { R: { ...base, properties: after } };
  const read = { readCurrentState: async () => structuredClone(afterRead) } as never;
  if (before === after) {
    // A deploy that leaves the resource alone fills in a baseline the record does not have.
    vi.spyOn(realAws, 'getProviderFor').mockReturnValueOnce({ provider: read, provisionedBy });
    capture.kickOffAutoRefreshObservedProperties(next, {});
  } else {
    capture.kickOffObservedCapture(read, 'R', 'p-1', type, after, { afterOwnWrite: true }, undefined, undefined, {
      sent: [],
      inPlace: true,
      ...(tagSends && { tagSends }),
    });
  }
  await capture.drainObservedCaptures(next, {
    R: { ...base, properties: before, ...(beforeRead && { observedProperties: beforeRead }) },
  });
  return next['R']!;
}

/** The check after a rollback, a failed deploy's settle and the next deploy of a marked key. */
const unsettled = (type: string, key: string, desired: unknown, live: unknown, route: Route) => {
  const provider = Object.create(
    realAws.getProviderFor({ resourceType: type, provisionedBy: route }).provider,
    {
      readCurrentState: { value: async () => ({ [key]: live }) },
      unsettledInTransition: { value: undefined },
    }
  );
  return unsettledAfterUpdate({
    ...{ provider, logicalId: 'R', physicalId: 'p-1', resourceType: type },
    recordedProperties: { [key]: desired },
    names: new Set([key]),
    desired: { [key]: desired },
  } as Parameters<typeof unsettledAfterUpdate>[0]);
};

const TRAIL = 'AWS::CloudTrail::Trail';
const GROUP = 'AWS::AutoScaling::AutoScalingGroup';
const insight = (InsightType: string, EventCategories?: string[]) => ({
  InsightType,
  ...(EventCategories && { EventCategories }),
});
const tag = (Key: string, Value: string, flag?: unknown) => ({
  Key,
  Value,
  ...(flag !== undefined && { PropagateAtLaunch: flag }),
});

const BUDGET = 'AWS::Budgets::Budget';
const BUCKET = 'AWS::S3::Bucket';
const REGION = { Dimensions: { Key: 'REGION', Values: ['us-east-1'] } };
const budget = (FilterExpression: Bag) => ({ BudgetType: 'COST', FilterExpression });

const RATE = 'ApiCallRateInsight';
const ERRORS = 'ApiErrorRateInsight';
const CASES: [string, string, string, unknown, unknown, unknown, boolean][] = [
  // type, key, case, sent, shown, replaced (as read), whether the read shows the sent value
  [TRAIL, 'InsightSelectors', 'another order', [insight(RATE, ['Management', 'Data']), insight(ERRORS, ['Data'])], [insight(ERRORS, ['Data']), insight(RATE, ['Data', 'Management'])], [], true],
  [TRAIL, 'InsightSelectors', 'a default filled in', [insight(RATE)], [insight(RATE, ['Management'])], [], true],
  [TRAIL, 'InsightSelectors', 'both', [insight(RATE, ['Management', 'Data']), insight(ERRORS)], [insight(RATE, ['Data', 'Management']), insight(ERRORS, ['Management'])], [], true],
  [TRAIL, 'InsightSelectors', 'the replaced categories', [insight(RATE)], [insight(RATE, ['Data'])], [insight(RATE, ['Data'])], false],
  [TRAIL, 'InsightSelectors', 'an empty list', [insight(RATE, [])], [insight(RATE, ['Management'])], [], true],
  [TRAIL, 'InsightSelectors', 'the categories an empty list replaced', [insight(RATE, [])], [insight(RATE, ['Data'])], [insight(RATE, ['Data'])], false],
  [BUDGET, 'Budget', 'empty operands', budget({ ...REGION, And: [], Or: [] }), budget(REGION), budget(REGION), true],
  [BUDGET, 'Budget', 'nested empty operands', budget({ Not: { ...REGION, And: [] } }), budget({ Not: REGION }), budget(REGION), true],
  [BUDGET, 'Budget', 'a filter of empty operands alone', budget({ And: [] }), { BudgetType: 'COST' }, { BudgetType: 'USAGE' }, true],
  [GROUP, 'AvailabilityZones', 'the zones of the subnets', [], ['us-east-1a'], ['us-east-1a'], true],
  [GROUP, 'AvailabilityZones', 'the zones of the subnets, for an omitted list', [], ['us-east-1a'], undefined, true],
  [BUDGET, 'Budget', 'a filter AWS still holds', budget({ And: [] }), budget(REGION), budget(REGION), false],
  [BUDGET, 'Budget', 'the operands an empty list replaced', budget({ And: [] }), budget({ And: [REGION, REGION] }), budget({ And: [REGION, REGION] }), false],
  [BUCKET, 'WebsiteConfiguration', 'the entries an empty list replaced', { IndexDocument: 'i', RoutingRules: [] }, { IndexDocument: 'i', RoutingRules: [{}] }, { IndexDocument: 'i', RoutingRules: [{}] }, false],
  [BUCKET, 'WebsiteConfiguration', 'an empty list', { IndexDocument: 'i', RoutingRules: [] }, { IndexDocument: 'i' }, { IndexDocument: 'h' }, true],
  [TRAIL, 'InsightSelectors', 'a selector less', [insight(RATE), insight(ERRORS)], [insight(RATE, ['Management'])], [insight(RATE, ['Management'])], false],
  [GROUP, 'Tags', 'another order', [tag('a', '1', true), tag('b', '2', false)], [tag('b', '2', false), tag('a', '1', true)], [], true],
  [GROUP, 'Tags', 'a default filled in', [tag('a', '1')], [tag('a', '1', false)], [], true],
  [GROUP, 'Tags', 'a flag sent as text', [tag('a', '1', 'true'), tag('b', '2', 'False')], [tag('a', '1', true), tag('b', '2', false)], [], true],
  [GROUP, 'Tags', 'the replaced flag', [tag('a', '1', true)], [tag('a', '1', false)], [tag('a', '1', false)], false],
  [GROUP, 'Tags', 'the replaced value', [tag('a', '2', true)], [tag('a', '1', true)], [tag('a', '1', true)], false],
];

describe.each(['sdk', 'cc-api'] as const)('route %s', (route) => {
  it.each(CASES)('%s %s: %s', async (type, key, _name, sent, shown, replaced, isShown) => {
    const record = await captured(type, { [key]: replaced }, { [key]: replaced }, { [key]: sent }, { [key]: shown }, route);
    const marks = [...(record.sentUnshownKeys ?? []), ...(record.unsettledProperties ?? [])];
    expect(marks).toEqual(isShown ? [] : [key]);
    expect(await unsettled(type, key, sent, shown, route)).toEqual(isShown ? [] : [key]);
  });
});

const flagless = (tags: Bag[]) => tags.map(({ Key, Value }) => ({ Key, Value }));

/** A deploy sends the tags it changed alone, so its read shows an edit by hand of another one. */
describe.each(['sdk', 'cc-api'] as const)('a deploy of one tag, route %s', (route) => {
  const provider = realAws.getProviderFor({ resourceType: GROUP, provisionedBy: route }).provider;
  const pathsOf = async (record: ResourceState, live: Bag[]): Promise<string[]> =>
    (
      await computeDriftChanges({
        ...{ resource: record, logicalId: 'R', provider, aws: { Tags: live } },
        comparisonBaseline: record.observedProperties!,
        resolvePrincipalUniqueId: async () => undefined,
      })
    ).map(({ path }) => path.split(/[.[]/)[0]!);

  describe.each<[string, (tags: Bag[]) => Bag[] | undefined]>([
    ['a baseline', (tags) => tags],
    // Cloud Control always returned the member.
    ...(route === 'sdk' ? [['a baseline of an older cdkd', flagless] as [string, typeof flagless]] : []),
    ['no baseline', () => undefined],
  ])('%s', (_baseline, stored) => {
    it.each([true, false])('keeps a switched flag of another tag as drift, tags planned: %s', async (planned) => {
      const template = (color: string) => [tag('color', color, true), tag('team', 'core', true)];
      const was = stored(template('red'));
      const live = [tag('color', 'blue', true), tag('team', 'core', false)];
      const sends: TagSend[] = [
        {
          holder: OWN_TAGS,
          declared: new Map([['color', 'blue'], ['team', 'core']]),
          set: new Map([['color', 'blue']]),
          removed: new Set<string>(),
        },
      ];
      const record = await captured(
        GROUP, { Tags: template('red') }, was && { Tags: was }, { Tags: template('blue') }, { Tags: live }, route,
        planned ? sends : undefined
      );
      expect(await pathsOf(record, live)).toEqual(['Tags']);
      expect(await pathsOf(record, template('blue'))).toEqual([]);
      // Marked, a revert would be refused.
      if (planned) expect([record.sentUnshownKeys, record.unsettledProperties]).toEqual([undefined, undefined]);
    });
  });
});

describe.each(['sdk', 'cc-api'] as const)('every other reader of a tag or a sent list, route %s', (route) => {
  const { provider } = realAws.getProviderFor({ resourceType: GROUP, provisionedBy: route });
  const recordOf = (properties: Bag, observedProperties?: Bag): ResourceState => ({
    ...{ physicalId: 'p-1', resourceType: GROUP, provisionedBy: route, attributes: {}, dependencies: [] },
    properties,
    ...(observedProperties && { observedProperties }),
  });

  it.each([
    ['the flag alone', [tag('a', '1', true)], [tag('a', '1', false)], [tag('a', '1', false)]],
    ['the flag as text', [tag('a', '1', 'true')], [tag('a', '1', false)], [tag('a', '1', false)]],
    ['the flag of one tag, the value of another', [tag('a', '1', true), tag('b', '2', 'true')], [tag('a', '1', false), tag('b', 'x', true)], [tag('a', '1', false), tag('b', 'x', 'true')]],
    ['no flag in the template', [tag('a', '1')], [tag('a', 'x', false)], [tag('a', 'x')]],
  ])('import records what AWS holds, so that the next deploy changes it: %s', async (_name, declared, live, recorded) => {
    const out = await reconcileImportedProperties({
      ...{ logicalId: 'R', resource: recordOf({ Tags: declared }), provider },
      observed: { Tags: live },
    });
    expect([out.recorded, out.unrecorded]).toEqual([['Tags'], []]);
    expect(out.properties).toEqual({ Tags: recorded });
    const changes = await new DiffCalculator().compareProperties(GROUP, out.properties, { Tags: declared });
    expect(changes.map(({ path }) => path)).toEqual(['Tags']);
  });

  it('import records nothing where only the spelling of the flag differs', async () => {
    const Tags = [tag('a', '1', 'True')];
    const out = await reconcileImportedProperties({
      ...{ logicalId: 'R', resource: recordOf({ Tags }), provider },
      observed: { Tags: [tag('a', '1', true)] },
    });
    expect([out.recorded, out.properties]).toEqual([[], { Tags }]);
  });

  it('a deploy of another property keeps a switched flag of an accepted tag as drift', async () => {
    const template = (MinSize: string) => ({ MinSize, Tags: [tag('team', 'core', true)] });
    const accepted = [tag('team', 'core', true), tag('extra', 'x', false)];
    const live = [tag('team', 'core', true), tag('extra', 'x', true)];
    const record = await captured(
      GROUP, template('0'), { MinSize: '0', Tags: accepted }, template('1'), { MinSize: '1', Tags: live }, route
    );
    expect(record.observedProperties!['Tags']).toEqual(accepted);
  });

  it('takes the live flag where the template has an intrinsic there', async () => {
    const { baseline } = await baselineHoldingExpected({
      ...{ logicalId: 'R', provider, against: 'template' },
      record: recordOf({ Tags: [tag('a', '1', { Ref: 'Flag' })] }),
      read: { Tags: [tag('a', 'hand', true)] },
    });
    expect(baseline['Tags']).toEqual([tag('a', '1', true)]);
  });
});

describe('the default of a member the template leaves out', () => {
  const key = 'InsightSelectors';
  const sent = { [key]: [insight(RATE)] };
  const filled = { [key]: [insight(RATE, ['Management'])] };
  it.each([
    ['AWS shows the member', [insight(RATE, ['Data'])], filled],
    ['AWS shows the item without it', [insight(RATE)], sent],
    ['AWS shows another item without it', [insight(ERRORS)], sent],
    ['AWS shows another item with it', [insight(ERRORS, ['Data'])], filled],
    ['AWS shows no item', [], filled],
  ])('is filled only where a read shows it: %s', (_name, live, expected) => {
    expect(sentAsRead(TRAIL, 'p-1', sent, { [key]: live })).toEqual(expected);
  });

  it.each(['sdk', 'cc-api'] as const)('a read without the member is no unapplied write, route %s', async (route) => {
    const record = await captured(TRAIL, { [key]: [] }, { [key]: [] }, sent, sent, route);
    expect([record.sentUnshownKeys, record.unsettledProperties]).toEqual([undefined, undefined]);
    expect(await unsettled(TRAIL, key, sent[key], sent[key], route)).toEqual([]);
  });
});

describe.each(['sdk', 'cc-api'] as const)('a deploy without a baseline, route %s', (route) => {
  describe.each([
    [TRAIL, 'InsightSelectors', [insight(RATE)], [insight(RATE, ['Data'])], [insight(RATE, ['Management'])]],
    [GROUP, 'Tags', [tag('a', '1')], [tag('a', '1', true)], [tag('a', '1', false)]],
  ] as const)('%s %s', (type, key, sent, edited, unset) => {
    it.each(['another property changed', 'nothing changed'])('keeps a change by hand of a member the template leaves out as drift: %s', async (what) => {
      const before = { Other: '0', [key]: sent };
      const after = what === 'nothing changed' ? before : { Other: '1', [key]: sent };
      const pathsAfter = async (shown: unknown, now: unknown): Promise<string[]> => {
        const record = await captured(type, before, undefined, after, { Other: after.Other, [key]: shown }, route);
        const { provider } = realAws.getProviderFor({ resourceType: type, provisionedBy: route });
        const changes = await computeDriftChanges({
          ...{ resource: record, logicalId: 'R', provider, aws: { Other: after.Other, [key]: now } },
          comparisonBaseline: record.observedProperties!,
          resolvePrincipalUniqueId: async () => undefined,
        });
        return changes.map(({ path }) => path.split(/[.[]/)[0]!);
      };
      expect(await pathsAfter(edited, edited)).toEqual([key]);
      expect(await pathsAfter(edited, unset)).toEqual([]);
      expect(await pathsAfter(unset, unset)).toEqual([]);
    });
  });
});

/** Without a captured baseline, drift compares the template, which declares the list empty. */
describe('a template baseline that declares a list empty', () => {
  const driftOf = async (type: string, properties: Bag, aws: Bag): Promise<string[]> =>
    (
      await computeDriftChanges({
        resource: { physicalId: 'p-1', resourceType: type, provisionedBy: 'sdk', attributes: {}, dependencies: [], properties },
        logicalId: 'R',
        provider: realAws.getProviderFor({ resourceType: type, provisionedBy: 'sdk' }).provider,
        aws,
        comparisonBaseline: properties,
        resolvePrincipalUniqueId: async () => undefined,
      })
    ).map(({ path }) => path.split(/[.[]/)[0]!);

  it.each<[string, string, unknown, unknown, unknown]>([
    [TRAIL, 'InsightSelectors', [insight(RATE, [])], [insight(RATE, ['Management'])], [insight(RATE, ['Data'])]],
    [BUDGET, 'Budget', budget({ Not: { ...REGION, And: [] }, Or: [] }), budget({ Not: REGION }), budget(REGION)],
    [BUCKET, 'WebsiteConfiguration', { IndexDocument: 'i', RoutingRules: [] }, { IndexDocument: 'i' }, { IndexDocument: 'h' }],
    [BUDGET, 'Budget', budget({ And: [] }), { BudgetType: 'COST' }, budget(REGION)],
  ])('%s %s: drifts only where AWS holds another value', async (type, key, declared, held, edited) => {
    expect(await driftOf(type, { [key]: declared }, { [key]: held })).toEqual([]);
    expect(new Set(await driftOf(type, { [key]: declared }, { [key]: edited }))).toEqual(new Set([key]));
  });

  it('takes a list only a create leaves out as omitted', async () => {
    const declared = { ConnectivityType: 'public', AvailabilityZoneAddresses: [] };
    const held = { AvailabilityZoneAddresses: [{ AvailabilityZone: 'us-east-1a', AllocationIds: ['eipalloc-1'] }] };
    const live = { ConnectivityType: 'public' };
    expect(await driftOf('AWS::EC2::NatGateway', declared, live)).toEqual([]);
    expect(await driftOf('AWS::EC2::NatGateway', declared, { ...live, ...held })).toEqual(['AvailabilityZoneAddresses']);
  });

  it('takes the zones AWS derives from the subnets of a group as its own', async () => {
    const declared = { AvailabilityZones: [], VPCZoneIdentifier: ['subnet-1'] };
    const live = { AvailabilityZones: ['us-east-1a'], VPCZoneIdentifier: ['subnet-1'] };
    expect(await driftOf(GROUP, declared, live)).toEqual([]);
  });

  it('drifts where AWS holds entries in the list', async () => {
    const declared = { Budget: budget({ ...REGION, And: [] }) };
    expect(await driftOf(BUDGET, declared, { Budget: budget({ ...REGION, And: [REGION, REGION] }) })).toEqual(['Budget']);
  });
});
