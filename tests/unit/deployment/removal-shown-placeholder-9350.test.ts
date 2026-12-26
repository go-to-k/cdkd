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

  it('reverts an out-of-band queue over a baseline holding none, even with a stale note', async () => {
    const record = busRecord({
      observedProperties: { Name: NAME, DeadLetterConfig: { Arn: '' } },
      sdkRemovalShownKeys: ['DeadLetterConfig'],
    });
    const aws = { Name: NAME, DeadLetterConfig: { Arn: QUEUE } };
    const changes = [
      { path: 'DeadLetterConfig.Arn', stateValue: '', awsValue: QUEUE },
    ] as DriftedOutcome['changes'];
    const outcome = outcomeOf(record, changes, aws);
    expect(sentUnshownDriftKeys(record, outcome)).toEqual([]);
    expect(await deploySentKeys(record, outcome, {} as ResourceProvider)).toEqual([]);
  });

  it('refuses it while the baseline holds the removed queue', () => {
    const record = busRecord({
      observedProperties: { Name: NAME, DeadLetterConfig: { Arn: QUEUE } },
      sdkRemovalShownKeys: ['DeadLetterConfig'],
    });
    const aws = { Name: NAME, DeadLetterConfig: { Arn: `${QUEUE}-other` } };
    const changes = [
      { path: 'DeadLetterConfig.Arn', stateValue: QUEUE, awsValue: `${QUEUE}-other` },
    ] as DriftedOutcome['changes'];
    expect(sentUnshownDriftKeys(record, outcomeOf(record, changes, aws))).toEqual([
      'DeadLetterConfig',
    ]);
  });
});

/** Independent oracle: a value holds something only where some leaf is a non-empty scalar. */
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
    fc.dictionary(fc.constantFrom('Arn', 'Level', 'Items'), tie('node'), { maxKeys: 2 })
  ),
})).node;

describe('removal notes over generated read shapes (go-to-k/cdkd#9350)', () => {
  it('both routes record a removal exactly when the read still holds a non-empty leaf', () => {
    fc.assert(
      fc.property(tree, fc.boolean(), (read, cc) => {
        const prior: ResourceState = { physicalId: 'r', resourceType: TYPE, properties: { K: 'v' } };
        const target: ResourceState = {
          physicalId: 'r',
          resourceType: TYPE,
          properties: {},
          ...(cc && { provisionedBy: 'cc-api' as const }),
        };
        const observed = { K: read };
        if (cc) stampRemovalShownKeys(target, prior, observed);
        else stampSdkRemovalShownKeys(target, prior, observed);
        const listed = cc ? target.ccRemovalShownKeys : target.sdkRemovalShownKeys;
        expect(listed ?? []).toEqual(leafHeld(read) ? ['K'] : []);
      }),
      { numRuns: 500 }
    );
  });

  it('a noted removal refuses a revert exactly when both the baseline and AWS hold a leaf', async () => {
    await fc.assert(
      fc.asyncProperty(tree, tree, fc.boolean(), async (baseline, live, cc) => {
        const record: ResourceState = {
          physicalId: 'r',
          resourceType: TYPE,
          properties: {},
          observedProperties: { K: baseline },
          ...(cc
            ? { provisionedBy: 'cc-api' as const, ccRemovalShownKeys: ['K'] }
            : { sdkRemovalShownKeys: ['K'] }),
        };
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
        const drifted = changes.length > 0;
        const unshown = sentUnshownDriftKeys(record, outcome);
        const sent = await deploySentKeys(record, outcome, {} as ResourceProvider);
        const refused = unshown.includes('K') || sent.includes('K');
        expect(refused).toBe(drifted && leafHeld(baseline));
      }),
      { numRuns: 500 }
    );
  });
});
