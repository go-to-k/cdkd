/**
 * go-to-k/cdkd#9350: an SDK read spells an unset property as a placeholder (an EventBus with no
 * dead-letter queue reads `DeadLetterConfig: { Arn: '' }`). A deploy removing the property must not
 * record that read as a removal it still showed, and `drift --revert` must revert an out-of-band
 * change of a removed key whose baseline holds nothing, on both routes.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import fc from 'fast-check';
import { DescribeEventBusCommand } from '@aws-sdk/client-eventbridge';

const mockEventBridgeSend = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    eventBridge: {
      send: mockEventBridgeSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));

const { EventBridgeBusProvider } = await import(
  '../../../src/provisioning/providers/eventbridge-bus-provider.js'
);
const { stampRemovalShownKeys, stampSdkRemovalShownKeys } = await import(
  '../../../src/deployment/deploy-engine/removal-shown-keys.js'
);
const { deploySentKeys, sentUnshownDriftKeys } = await import(
  '../../../src/cli/commands/drift/revert-deploy-sent.js'
);
const { computeDriftChanges } = await import('../../../src/cli/commands/drift/compare-changes.js');
import type { DriftedOutcome } from '../../../src/cli/commands/drift/outcome.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const BUS = 'AWS::Events::EventBus';
const QUEUE = 'arn:aws:sqs:us-east-1:123456789012:dlq';
const NAME = 'bus';

function busRecord(over: Partial<ResourceState>): ResourceState {
  return { physicalId: NAME, resourceType: BUS, properties: { Name: NAME }, ...over };
}

function outcomeOf(
  record: ResourceState,
  changes: DriftedOutcome['changes'],
  aws: Record<string, unknown>
): DriftedOutcome {
  return {
    kind: 'drifted',
    logicalId: 'Bus',
    resourceType: record.resourceType,
    changes,
    awsProperties: aws,
    secrets: new Map(),
    maskedPaths: new Set(),
    uncertifiedPaths: [],
    secretsIncomplete: false,
    notComparedCause: undefined,
  } as DriftedOutcome;
}

describe('an EventBus read after its DeadLetterConfig removal (go-to-k/cdkd#9350)', () => {
  beforeEach(() => {
    mockEventBridgeSend.mockImplementation(async (command: unknown) => {
      if (command instanceof DescribeEventBusCommand) return { Name: NAME };
      return { Tags: [] };
    });
  });

  it('records no removal its read still showed when the read spells it unset', async () => {
    const provider = new EventBridgeBusProvider();
    const observed = await provider.readCurrentState(NAME, 'Bus', BUS, { Name: NAME }, {
      afterOwnWrite: true,
    } as never);
    expect((observed as Record<string, unknown>)['DeadLetterConfig']).toEqual({ Arn: '' });
    const prior = busRecord({ properties: { Name: NAME, DeadLetterConfig: { Arn: QUEUE } } });
    const target = busRecord({ observedProperties: observed as Record<string, unknown> });
    stampSdkRemovalShownKeys(target, prior, observed as Record<string, unknown>);
    expect(target.sdkRemovalShownKeys).toBeUndefined();
  });

  it('still records it when the read shows the removed queue', () => {
    const prior = busRecord({ properties: { Name: NAME, DeadLetterConfig: { Arn: QUEUE } } });
    const observed = { Name: NAME, DeadLetterConfig: { Arn: QUEUE } };
    const target = busRecord({ observedProperties: observed });
    stampSdkRemovalShownKeys(target, prior, observed);
    expect(target.sdkRemovalShownKeys).toEqual(['DeadLetterConfig']);
  });

  it('then reverts a queue attached out of band', async () => {
    const prior = busRecord({ properties: { Name: NAME, DeadLetterConfig: { Arn: QUEUE } } });
    const observed = { Name: NAME, DeadLetterConfig: { Arn: '' } };
    const record = busRecord({ observedProperties: observed });
    stampSdkRemovalShownKeys(record, prior, observed);
    const aws = { Name: NAME, DeadLetterConfig: { Arn: QUEUE } };
    const changes = [
      { path: 'DeadLetterConfig.Arn', stateValue: '', awsValue: QUEUE },
    ] as DriftedOutcome['changes'];
    const outcome = outcomeOf(record, changes, aws);
    expect(sentUnshownDriftKeys(record, outcome)).toEqual([]);
    expect(await deploySentKeys(record, outcome, {} as ResourceProvider)).toEqual([]);
  });

  it('keeps a removed map whose values are empty: its keys are the configuration', () => {
    const lambda = 'AWS::Lambda::Function';
    for (const read of [{ Variables: { FLAG: '' } }, { Variables: {} }]) {
      const prior: ResourceState = {
        physicalId: 'fn',
        resourceType: lambda,
        properties: { Environment: { Variables: { FLAG: '' } } },
      };
      const observed = { Environment: read };
      const target: ResourceState = { physicalId: 'fn', resourceType: lambda, properties: {} };
      stampSdkRemovalShownKeys(target, prior, observed);
      expect(target.sdkRemovalShownKeys).toEqual(['Environment']);
    }
  });
});

/** Independent of the code under test: some leaf is a non-empty scalar. */
function leafHeld(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value)) return value.some(leafHeld);
  if (typeof value === 'object') return Object.values(value).some(leafHeld);
  return true;
}

const TYPE = 'Custom::Unmodelled';
const scalar = fc.constantFrom<unknown>('', 'x', 'y', null, 0, false);
const tree = fc.letrec<{ node: unknown }>((tie) => ({
  node: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    scalar,
    fc.array(tie('node'), { maxLength: 2 }),
    fc.dictionary(fc.constantFrom('Arn', 'FLAG', 'Items'), tie('node'), { maxKeys: 2 })
  ),
})).node;
const removed = tree.filter((v) => v !== null && v !== undefined);

function stamped(prior: unknown, read: unknown, cc: boolean): boolean {
  const before: ResourceState = { physicalId: 'r', resourceType: TYPE, properties: { K: prior } };
  const target: ResourceState = {
    physicalId: 'r',
    resourceType: TYPE,
    properties: {},
    ...(cc && { provisionedBy: 'cc-api' as const }),
  };
  if (cc) stampRemovalShownKeys(target, before, { K: read });
  else stampSdkRemovalShownKeys(target, before, { K: read });
  return ((cc ? target.ccRemovalShownKeys : target.sdkRemovalShownKeys) ?? []).includes('K');
}

describe('removal notes over generated read shapes (go-to-k/cdkd#9350)', () => {
  it('both routes note every read still holding the removed value or any non-empty leaf', () => {
    fc.assert(
      fc.property(removed, tree, fc.boolean(), fc.boolean(), (prior, other, lagged, cc) => {
        const read = lagged ? structuredClone(prior) : other;
        const stale = JSON.stringify(read) === JSON.stringify(prior);
        const shallowEmpty =
          read === undefined ||
          read === null ||
          read === '' ||
          (typeof read === 'object' && Object.keys(read).length === 0);
        if (leafHeld(read) || (stale && !shallowEmpty)) expect(stamped(prior, read, cc)).toBe(true);
      }),
      { numRuns: 1000 }
    );
  });

  it('neither route notes an empty-leaved placeholder after removing a value with a leaf', () => {
    fc.assert(
      fc.property(removed, tree, fc.boolean(), (prior, read, cc) => {
        if (leafHeld(prior) && !leafHeld(read)) expect(stamped(prior, read, cc)).toBe(false);
      }),
      { numRuns: 1000 }
    );
  });

  it('a revert after the capture refuses the key exactly when the capture noted it', async () => {
    await fc.assert(
      fc.asyncProperty(removed, tree, tree, fc.boolean(), async (prior, read, live, cc) => {
        const before: ResourceState = { physicalId: 'r', resourceType: TYPE, properties: { K: prior } };
        const record: ResourceState = {
          physicalId: 'r',
          resourceType: TYPE,
          properties: {},
          observedProperties: { K: read },
          ...(cc && { provisionedBy: 'cc-api' as const }),
        };
        if (cc) stampRemovalShownKeys(record, before, { K: read });
        else stampSdkRemovalShownKeys(record, before, { K: read });
        const noted = ((cc ? record.ccRemovalShownKeys : record.sdkRemovalShownKeys) ?? []).length > 0;
        const aws = { K: live };
        const changes = await computeDriftChanges({
          resource: record,
          logicalId: 'R',
          provider: {} as ResourceProvider,
          comparisonBaseline: record.observedProperties!,
          aws,
          resolvePrincipalUniqueId: async () => undefined,
        });
        const outcome = outcomeOf(record, changes, aws);
        const refused =
          sentUnshownDriftKeys(record, outcome).includes('K') ||
          (await deploySentKeys(record, outcome, {} as ResourceProvider)).includes('K');
        expect(refused).toBe(changes.length > 0 && noted);
      }),
      { numRuns: 500 }
    );
  });
});
