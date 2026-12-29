/**
 * go-to-k/cdkd#9658: a member of a list item the read shows and the template may leave out. The
 * capture after a write compares the two, and a wrong "not shown" makes `drift --revert` refuse.
 */
import { describe, expect, it } from 'vite-plus/test';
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
  capture.kickOffObservedCapture(read, 'R', 'p-1', type, after, { afterOwnWrite: true }, undefined, undefined, {
    sent: [],
    inPlace: true,
    ...(tagSends && { tagSends }),
  });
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

const RATE = 'ApiCallRateInsight';
const ERRORS = 'ApiErrorRateInsight';
const CASES: [string, string, string, unknown, unknown, unknown, boolean][] = [
  // type, key, case, sent, shown, replaced (as read), whether the read shows the sent value
  [TRAIL, 'InsightSelectors', 'another order', [insight(RATE, ['Management', 'Data']), insight(ERRORS, ['Data'])], [insight(ERRORS, ['Data']), insight(RATE, ['Data', 'Management'])], [], true],
  [TRAIL, 'InsightSelectors', 'a default filled in', [insight(RATE)], [insight(RATE, ['Management'])], [], true],
  [TRAIL, 'InsightSelectors', 'both', [insight(RATE, ['Management', 'Data']), insight(ERRORS)], [insight(RATE, ['Data', 'Management']), insight(ERRORS, ['Management'])], [], true],
  [TRAIL, 'InsightSelectors', 'the replaced categories', [insight(RATE)], [insight(RATE, ['Data'])], [insight(RATE, ['Data'])], false],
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
