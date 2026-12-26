/**
 * go-to-k/cdkd#9350: an SDK read spells an unset property as a placeholder (an EventBus with no
 * dead-letter queue reads `DeadLetterConfig: { Arn: '' }`). A deploy removing the property must not
 * record that read as a removal it still showed, so `drift --revert` reverts an out-of-band change.
 * Only the provider that writes the placeholder can say it means unset (`readUnsetSpellings`): an
 * empty-valued map is configuration (`{ FLAG: '' }`), so nothing else is read as unset.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import fc from 'fast-check';
import { isDeepStrictEqual } from 'node:util';
import { DescribeEventBusCommand } from '@aws-sdk/client-eventbridge';

const mockEventBridgeSend = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    eventBridge: {
      send: mockEventBridgeSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    lambda: { send: vi.fn(), config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

const { EventBridgeBusProvider } = await import(
  '../../../src/provisioning/providers/eventbridge-bus-provider.js'
);
const { LambdaFunctionProvider } = await import(
  '../../../src/provisioning/providers/lambda-function-provider.js'
);
const { sanitizeDeadLetterConfig } = await import(
  '../../../src/provisioning/providers/eventbridge-bus-dlq.js'
);
const { stampRemovalShownKeys, stampSdkRemovalShownKeys } = await import(
  '../../../src/deployment/deploy-engine/removal-shown-keys.js'
);
const { deploySentKeys, sentUnshownDriftKeys } = await import(
  '../../../src/cli/commands/drift/revert-deploy-sent.js'
);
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

  async function readUnsetBus(): Promise<Record<string, unknown>> {
    const read = await new EventBridgeBusProvider().readCurrentState(NAME, 'Bus', BUS, { Name: NAME }, {
      afterOwnWrite: true,
    } as never);
    return read as Record<string, unknown>;
  }

  it('declares exactly what its read spells for no queue, a value the API reads as no queue', async () => {
    const provider = new EventBridgeBusProvider();
    const declared = provider.readUnsetSpellings();
    const read = await readUnsetBus();
    expect(read['DeadLetterConfig']).toEqual(declared['DeadLetterConfig']);
    expect(sanitizeDeadLetterConfig(declared['DeadLetterConfig'])).toBeUndefined();
  });

  it('records no removal its read still showed when the read spells it unset', async () => {
    const observed = await readUnsetBus();
    const prior = busRecord({ properties: { Name: NAME, DeadLetterConfig: { Arn: QUEUE } } });
    const target = busRecord({ observedProperties: observed });
    stampSdkRemovalShownKeys(target, prior, observed, new EventBridgeBusProvider());
    expect(target.sdkRemovalShownKeys).toBeUndefined();
    // Without the provider's word the placeholder is read as a value, and refuses.
    stampSdkRemovalShownKeys(target, prior, observed, undefined);
    expect(target.sdkRemovalShownKeys).toEqual(['DeadLetterConfig']);
  });

  it('still records it when the read shows the removed queue', () => {
    const prior = busRecord({ properties: { Name: NAME, DeadLetterConfig: { Arn: QUEUE } } });
    const observed = { Name: NAME, DeadLetterConfig: { Arn: QUEUE } };
    const target = busRecord({ observedProperties: observed });
    stampSdkRemovalShownKeys(target, prior, observed, new EventBridgeBusProvider());
    expect(target.sdkRemovalShownKeys).toEqual(['DeadLetterConfig']);
  });

  it('then reverts a queue attached out of band', async () => {
    const observed = await readUnsetBus();
    const prior = busRecord({ properties: { Name: NAME, DeadLetterConfig: { Arn: QUEUE } } });
    const record = busRecord({ observedProperties: observed });
    stampSdkRemovalShownKeys(record, prior, observed, new EventBridgeBusProvider());
    const aws = { ...observed, DeadLetterConfig: { Arn: QUEUE } };
    const changes = [
      { path: 'DeadLetterConfig.Arn', stateValue: '', awsValue: QUEUE },
    ] as DriftedOutcome['changes'];
    const outcome = outcomeOf(record, changes, aws);
    expect(sentUnshownDriftKeys(record, outcome)).toEqual([]);
    expect(await deploySentKeys(record, outcome, {} as ResourceProvider)).toEqual([]);
  });
});

describe('an empty-valued map a provider does not declare (go-to-k/cdkd#9350)', () => {
  it('keeps a lagged read of a removed map whose values are empty: its keys are the configuration', () => {
    const lambda = 'AWS::Lambda::Function';
    const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ FLAG: '' }, { Variables: { FLAG: '' } }],
      [{ FLAG: '' }, { Variables: {} }],
      // The other entry left out of band before the deploy.
      [{ FLAG: '', OTHER: 'x' }, { Variables: { FLAG: '' } }],
      // The value changed to '' out of band before the deploy.
      [{ FLAG: 'x' }, { Variables: { FLAG: '' } }],
    ];
    for (const [variables, read] of cases) {
      const prior: ResourceState = {
        physicalId: 'fn',
        resourceType: lambda,
        properties: { Environment: { Variables: variables } },
      };
      const observed = { Environment: read };
      const target: ResourceState = { physicalId: 'fn', resourceType: lambda, properties: {} };
      stampSdkRemovalShownKeys(target, prior, observed, new LambdaFunctionProvider());
      expect(target.sdkRemovalShownKeys).toEqual(['Environment']);
    }
  });
});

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

function shallowHolds(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

describe('removal notes over generated reads and declared spellings (go-to-k/cdkd#9350)', () => {
  it('both routes note a read that holds anything, unless it is exactly the declared spelling', () => {
    fc.assert(
      fc.property(
        removed,
        tree,
        fc.option(tree, { nil: undefined }),
        fc.boolean(),
        fc.boolean(),
        (prior, other, declared, echo, cc) => {
          const read = echo && declared !== undefined ? structuredClone(declared) : other;
          const reader = declared === undefined ? undefined : { readUnsetSpellings: () => ({ K: declared }) };
          const before: ResourceState = { physicalId: 'r', resourceType: TYPE, properties: { K: prior } };
          const target: ResourceState = {
            physicalId: 'r',
            resourceType: TYPE,
            properties: {},
            ...(cc && { provisionedBy: 'cc-api' as const }),
          };
          if (cc) stampRemovalShownKeys(target, before, { K: read }, reader);
          else stampSdkRemovalShownKeys(target, before, { K: read }, reader);
          const listed = (cc ? target.ccRemovalShownKeys : target.sdkRemovalShownKeys) ?? [];
          const spelledUnset = declared !== undefined && isDeepStrictEqual(read, declared);
          expect(listed.includes('K')).toBe(shallowHolds(read) && !spelledUnset);
        }
      ),
      { numRuns: 1000 }
    );
  });

  it('a spelling declared for another type or key reads nothing as unset', () => {
    fc.assert(
      fc.property(removed, tree, fc.boolean(), (prior, read, cc) => {
        const reader = {
          readUnsetSpellings: (type: string) => (type === TYPE ? { Other: read } : { K: read }),
        };
        const before: ResourceState = { physicalId: 'r', resourceType: TYPE, properties: { K: prior } };
        const target: ResourceState = {
          physicalId: 'r',
          resourceType: TYPE,
          properties: {},
          ...(cc && { provisionedBy: 'cc-api' as const }),
        };
        if (cc) stampRemovalShownKeys(target, before, { K: read }, reader);
        else stampSdkRemovalShownKeys(target, before, { K: read }, reader);
        const listed = (cc ? target.ccRemovalShownKeys : target.sdkRemovalShownKeys) ?? [];
        expect(listed.includes('K')).toBe(shallowHolds(read));
      }),
      { numRuns: 500 }
    );
  });
});
