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
    const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ FLAG: '' }, { Variables: { FLAG: '' } }],
      [{ FLAG: '' }, { Variables: {} }],
      // A lagged read of a map that lost its other entry out of band.
      [{ FLAG: '', OTHER: 'x' }, { Variables: { FLAG: '' } }],
    ];
    for (const [variables, read] of cases) {
      const prior: ResourceState = {
        physicalId: 'fn',
        resourceType: lambda,
        properties: { Environment: { Variables: variables } },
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

function shallowEmpty(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === '' ||
    (typeof value === 'object' && Object.keys(value).length === 0)
  );
}

/** A read that lags behind the removal but lost some members out of band. */
function pruned(value: unknown, seed: number): unknown {
  let n = Math.abs(seed) + 1;
  const keep = (): boolean => {
    n = (n * 1103515245 + 12345) % 2147483648;
    return n % 3 !== 0;
  };
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.filter(keep).map(walk);
    if (typeof v === 'object' && v !== null) {
      return Object.fromEntries(
        Object.entries(v)
          .filter(keep)
          .map(([k, x]) => [k, walk(x)])
      );
    }
    return v;
  };
  return walk(value);
}

function holdsEmptyContainer(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const items = Object.values(value);
  return items.length === 0 || items.some(holdsEmptyContainer);
}

/** The read of an unset block: each non-empty scalar of the removed value spelled ''. */
function placeholderOf(value: unknown): unknown {
  if (Array.isArray(value)) return value;
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, x]) => leafHeld(x))
        .map(([k, x]) => [k, placeholderOf(x)])
    );
  }
  return leafHeld(value) ? '' : value;
}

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
  it('both routes note a lagged read showing any part of the removed value, or any non-empty leaf', () => {
    fc.assert(
      fc.property(removed, tree, fc.boolean(), fc.integer(), fc.boolean(), (prior, other, lagged, seed, cc) => {
        const read = lagged ? pruned(prior, seed) : other;
        if (leafHeld(read) || (lagged && !shallowEmpty(read))) {
          expect(stamped(prior, read, cc)).toBe(true);
        }
      }),
      { numRuns: 1000 }
    );
  });

  it('neither route notes a placeholder blanking each non-empty scalar of the removed value', () => {
    fc.assert(
      fc.property(removed, fc.boolean(), (prior, cc) => {
        const read = placeholderOf(prior);
        if (!shallowEmpty(read) && !holdsEmptyContainer(read) && !JSON.stringify(read).includes('[')) {
          expect(stamped(prior, read, cc)).toBe(false);
        }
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
