/**
 * go-to-k/cdkd#9082: an archive rule added by hand to an analyzer whose template lists none was
 * never reported. Such a rule archives findings, so a public resource goes unseen.
 */
import { describe, expect, it } from 'vite-plus/test';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { customWriterRevertRefusal } from '../../../src/cli/commands/drift/revert-sibling.js';
import { withoutOutsideMembers } from '../../../src/deployment/outside-members.js';
import { buildReadCurrentStateContext } from '../../../src/deployment/read-current-state-context.js';
import { siblingOwnedRevertDesired } from '../../../src/provisioning/sibling-owned-members.js';
import type { ReadCurrentStateContext, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
type Siblings = NonNullable<ReadCurrentStateContext['siblings']>;
const TYPE = 'AWS::AccessAnalyzer::Analyzer';
const ARN = 'arn:aws:access-analyzer:us-east-1:123456789012:analyzer/an';
const named = (RuleName: string, eq = 'true'): Bag => ({
  RuleName,
  Filter: [{ Property: 'isPublic', Eq: [eq] }],
});
const OWN = named('own');
const HAND = named('hand');
const writer = (properties: Bag): Siblings => ({
  R: { resourceType: 'AWS::AccessAnalyzer::ArchiveRule', physicalId: 'r', properties },
});
const OWNED = writer({ AnalyzerName: 'an', RuleName: 'own', Filter: OWN['Filter'] });
const record = (observed: Bag, extra: Partial<ResourceState> = {}): ResourceState =>
  ({
    resourceType: TYPE,
    physicalId: ARN,
    properties: { Type: 'ACCOUNT' },
    observedProperties: observed,
    attributes: {},
    dependencies: [],
    ...extra,
  }) as never;

const drifted = async (
  live: Bag[],
  siblings: Siblings | undefined,
  recorded: Bag[] = [],
  extra: Partial<ResourceState> = {}
): Promise<string[]> => {
  const observed = { Type: 'ACCOUNT', ArchiveRules: recorded };
  const changes = await computeDriftChanges({
    resource: record(observed, extra),
    logicalId: 'A',
    provider: {} as ResourceProvider,
    comparisonBaseline: observed,
    aws: { Type: 'ACCOUNT', ArchiveRules: live },
    resolvePrincipalUniqueId: async () => undefined,
    ...(siblings !== undefined && { readContext: { siblings } }),
  });
  return changes.map((change) => change.path);
};
const stored = (live: Bag[], siblings: Siblings | undefined, recorded: Bag[] = []): unknown =>
  withoutOutsideMembers(
    record({}),
    { ArchiveRules: live },
    { ArchiveRules: recorded },
    siblings === undefined ? undefined : { siblings }
  )['ArchiveRules'];

describe('an archive rule added to an analyzer that lists none (#9082)', () => {
  it.each<[string, Bag]>([
    ['name', { AnalyzerName: 'an', RuleName: { Ref: 'X' } }],
    ['analyzer', { AnalyzerName: { Ref: 'X' }, RuleName: 'own' }],
  ])('is neither drift nor recorded beside a separate rule whose %s is unresolved', async (_, properties) => {
    const hidden = writer(properties);
    expect(await drifted([OWN, HAND], hidden, [OWN])).toEqual([]);
    expect(stored([OWN, HAND], hidden, [OWN])).toEqual([OWN]);
  });

  it.each<[string, Bag[], Siblings, Bag[]]>([
    ['alone', [HAND], {}, []],
    ['beside a separate rule', [OWN, HAND], OWNED, []],
    ['beside a recorded separate rule', [OWN, HAND], OWNED, [OWN]],
    ['beside the rule of another analyzer', [HAND], writer({ AnalyzerName: 'x', RuleName: 'hand' }), []],
  ])('is drift, not recorded, and reverted: %s', async (_label, live, siblings, recorded) => {
    const expected = live.filter((rule) => rule !== HAND);
    expect(await drifted(live, siblings, recorded)).toEqual(['ArchiveRules']);
    expect(stored(live, siblings, recorded)).toEqual(expected);
    const desired = siblingOwnedRevertDesired(
      TYPE,
      ARN,
      { ArchiveRules: recorded },
      { ArchiveRules: live },
      {},
      { siblings }
    );
    expect(desired['ArchiveRules']).toEqual(expected);
  });

  it.each<[string, Bag[], Siblings | undefined, Bag[]]>([
    ['only the separate rule', [OWN], OWNED, []],
    ['the separate rule was edited', [named('own', 'false')], OWNED, []],
    ['the separate resource was removed', [], {}, [OWN]],
    ['an accepted rule', [OWN, HAND], OWNED, [HAND]],
    ['the other resources are unknown', [HAND], undefined, []],
    ['a separate rule whose name is redacted', [HAND], writer({ AnalyzerName: 'an', RuleName: '***' }), []],
  ])('is not drift, and stays as read: %s', async (_label, live, siblings, recorded) => {
    expect(await drifted(live, siblings, recorded)).toEqual([]);
    expect(stored(live, siblings, recorded)).toEqual(live);
  });

  it('compares nothing while the name of a separate rule is unresolved, whatever is recorded', async () => {
    const unresolved = writer({ AnalyzerName: 'an', RuleName: { Ref: 'X' } });
    expect(await drifted([HAND, OWN], unresolved, [HAND])).toEqual([]);
    const elsewhere = writer({ AnalyzerName: 'x', RuleName: { Ref: 'X' } });
    expect(await drifted([HAND, OWN], elsewhere, [HAND])).toEqual(['ArchiveRules']);
  });

  it('an accepted rule that was edited is drift, and a deploy does not adopt the edit', async () => {
    expect(await drifted([named('hand', 'false')], {}, [HAND])).toEqual(['ArchiveRules']);
    expect(stored([named('hand', 'false')], {}, [HAND])).toEqual([HAND]);
  });

  it.each(['orphans', 'supersededResources'])('a separate rule left in AWS under %s', async (key) => {
    const kept = { logicalId: 'R', state: { ...OWNED.R, dependencies: [] } };
    const state = { resources: { A: record({}) }, [key]: [kept] };
    const { siblings } = buildReadCurrentStateContext(state as never, 'A');
    expect(await drifted([OWN], siblings)).toEqual([]);
    expect(await drifted([OWN, HAND], siblings)).toEqual(['ArchiveRules']);
  });

  it('is drift where an update recorded the list as another writer’s', async () => {
    const extra = { undeclaredWrittenKeys: ['ArchiveRules'] } as Partial<ResourceState>;
    expect(await drifted([OWN, HAND], OWNED, [OWN], extra)).toEqual(['ArchiveRules']);
  });

  it('is not reverted where a custom resource names the analyzer', () => {
    const outcome = {
      logicalId: 'A',
      changes: [{ path: 'ArchiveRules', stateValue: [], awsValue: [HAND] }],
    };
    const report = (properties: Bag) =>
      ({
        state: {
          resources: {
            A: record({ ArchiveRules: [] }),
            C: { resourceType: 'Custom::AWS', physicalId: 'c', dependencies: [], properties },
          },
        },
      }) as never;
    expect(customWriterRevertRefusal(outcome, report({ A: ARN }))).toContain('Custom::AWS');
    expect(customWriterRevertRefusal(outcome, report({ A: 'x' }))).toBeUndefined();
  });
});
