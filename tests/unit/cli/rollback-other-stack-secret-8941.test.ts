/**
 * go-to-k/cdkd#8941: `cdkd rollback` restores a resource whose readback holds a member written by a
 * redacted record this stack no longer manages. Driven through the real command and executor.
 */
import { expect, it, vi } from 'vite-plus/test';
import { rollbackJournalFake } from '../_rollback-journal-fake.js';

const logger = vi.hoisted(() => {
  const l: Record<string, unknown> = {};
  Object.assign(l, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  });
  return l;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => logger }));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

const registry = vi.hoisted(() => ({ provider: {} as object }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider: registry.provider, provisionedBy: 'sdk' }),
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({
    record: vi.fn(),
    finalize: vi.fn().mockResolvedValue(undefined),
  }),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
  getAwsClients: vi.fn(() => ({})),
}));
vi.mock('../../../src/provisioning/nested-stack-context.js', () => ({
  withNestedStackContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));
vi.mock('../../../src/provisioning/resource-name.js', () => ({
  fallbackNamePathFor: () => undefined,
  withNameGeneration: (_binding: unknown, fn: () => unknown) => fn(),
  isNameGeneration: (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
  stackInstanceNameSuffix: () => '000000000000',
  withStackScope: (_name: string, fn: () => unknown) => fn(),
  withSkipPrefix: (_skip: boolean, fn: () => unknown) => fn(),
  getCurrentSkipPrefix: () => true,
  explicitNamePropertyFor: () => undefined,
}));

const setupMock = vi.fn();
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: (...args: unknown[]) => setupMock(...args) };
});

import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import type { RollbackJournal } from '../../../src/types/rollback-journal.js';

const REGION = 'us-east-1';
const STACK = 'S';
const TOPIC = 'arn:aws:sns:us-east-1:123456789012:t';
const TYPE = 'AWS::SNS::Topic';
const BEFORE = { TopicName: 't' };
const AFTER = { TopicName: 't', DisplayName: 'new' };
const SUB = {
  physicalId: `${TOPIC}:1`,
  resourceType: 'AWS::SNS::Subscription',
  provisionedBy: 'sdk',
  properties: { TopicArn: TOPIC, Protocol: 'https', Endpoint: '***' },
  attributes: {},
};
const topic = (properties: object) => ({
  physicalId: TOPIC,
  resourceType: TYPE,
  provisionedBy: 'sdk',
  properties,
  attributes: {},
  observedProperties: { ...properties, Subscription: [] },
});
const update = {
  logicalId: 'Topic',
  changeType: 'UPDATE',
  resourceType: TYPE,
  physicalId: TOPIC,
  provisionedBy: 'sdk',
  properties: AFTER,
  previousResourceType: TYPE,
  previousState: topic(BEFORE),
};
const createSub = {
  logicalId: 'Sub',
  changeType: 'CREATE',
  resourceType: SUB.resourceType,
  physicalId: SUB.physicalId,
  provisionedBy: 'sdk',
  properties: SUB.properties,
};
const provider = {
  create: vi.fn(),
  delete: vi.fn(),
  update: vi.fn(async (_l: string, physicalId: string) => ({ physicalId, wasReplaced: false })),
  readCurrentState: vi.fn(async () => ({
    ...BEFORE,
    Subscription: [{ Protocol: 'https', Endpoint: 'https://secret.example.com' }],
  })),
};

const dropped = [{ logicalId: 'Sub', orphanedAt: 1, state: SUB }];
/** What the state holds of the subscription, and what a segment replayed before the update did. */
const CASES: Record<string, { more?: object; resources?: object; newer?: object[]; asks?: true }> = {
  'an orphaned record': { more: { orphans: dropped } },
  'a superseded record': { more: { supersededResources: dropped } },
  'a record this rollback orphans': {
    resources: { Sub: { ...SUB, deletionPolicy: 'Retain' } },
    newer: [createSub],
  },
  'no record of this stack (control: another stack is read)': { asks: true },
};
const stateOf = ({ more, resources }: (typeof CASES)[string]) => ({
  version: 18,
  stackName: STACK,
  region: REGION,
  resources: { Topic: topic(AFTER), ...resources },
  outputs: {},
  lastModified: 1,
  ...more,
});
const other = { ...stateOf({}), stackName: 'Other', resources: { Sub: SUB } };
const listStacks = vi.fn(async () =>
  [STACK, 'Other'].map((stackName) => ({ stackName, region: REGION }))
);
const saveState = vi.fn(async (..._args: unknown[]) => 'etag-2');
const loadState = (own: object) =>
  vi.fn(async (name: string) => ({
    state: structuredClone(name === 'Other' ? other : own),
    etag: 'e0',
  }));

function expectRestored(getState: ReturnType<typeof loadState>, asks: boolean): void {
  const saved = saveState.mock.calls.at(-1)![2] as { resources: Record<string, ReturnType<typeof topic>> };
  expect(saved.resources['Topic']!.properties).toEqual(BEFORE);
  expect(saved.resources['Topic']!.observedProperties).toMatchObject(BEFORE);
  expect(JSON.stringify(saveState.mock.calls)).not.toContain('secret.example.com');
  expect(getState.mock.calls.some(([name]) => name === 'Other')).toBe(asks);
}

async function run(
  getState: ReturnType<typeof loadState>,
  segments: object[][],
  used: object
): Promise<void> {
  registry.provider = used;
  setupMock.mockResolvedValue({
    stateBackend: {
      listTopLevelPrefixes: async () => [],
      getRegistryMarker: async () => null,
      claimRegistryMarker: async () => 'claimed',
      listStacks,
      listRawKeys: async () => [],
      getState,
      ...rollbackJournalFake({
        loadRollbackJournal: async () => ({
          journalVersion: 1,
          stackName: STACK,
          region: REGION,
          segments: segments
            .filter((operations) => operations.length > 0)
            .map((operations, i) => ({
              timestamp: 1000 + i,
              runId: `r${i}`,
              reason: 'no-rollback-failure',
              initialDeploy: false,
              operations,
            })),
        }) as RollbackJournal,
        popRollbackJournalSegment: async () => 0,
        dropRollbackJournalSegments: async () => 1,
        setRollbackJournalFailedOperations: async () => {},
        deleteRollbackJournal: async () => true,
      }),
      saveState,
      deleteState: async () => {},
    },
    lockManager: { acquireLockWithRetry: async () => {}, releaseLock: async () => {} },
    awsClients: {},
    region: REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: () => {},
  });
  await rollbackCommand(STACK, { yes: true, stateBucket: 'b', region: REGION } as never);
}

it.each(Object.entries(CASES))('restores without the member: %s', async (_label, held) => {
  const getState = loadState(stateOf(held));
  await run(getState, [[update], held.newer ?? []], provider);
  expectRestored(getState, held.asks === true);
});

/** The template and the journal's snapshot hold `declared`; the failed deploy changed the tags only. */
const tagged = (Value: string, DisplayName = 'declared') => ({
  TopicName: 't',
  DisplayName,
  Tags: [{ Key: 'k', Value }],
});
const retag = { ...update, properties: tagged('new'), previousState: topic(tagged('old')) };
const outside = {
  ...provider,
  readCurrentState: vi.fn(async () => ({ ...tagged('old', 'outside'), Subscription: [] })),
};
it.each([
  ['keeps a change made outside cdkd reported', undefined, 'declared'],
  ['keeps a value accepted after the failed deploy', tagged('new', 'outside'), 'outside'],
])('%s', async (_label, accepted, DisplayName) => {
  const { observedProperties: _none, ...kept } = topic(tagged('new'));
  const current = { ...kept, ...(accepted && { observedProperties: accepted }) };
  const own = { ...stateOf({}), resources: { Topic: current } };
  saveState.mockClear();
  await run(loadState(own), [[retag]], outside);
  const saved = saveState.mock.calls.at(-1)![2] as { resources: Record<string, ReturnType<typeof topic>> };
  expect(saved.resources['Topic']!.properties).toEqual(tagged('old'));
  expect(saved.resources['Topic']!.observedProperties).toEqual({
    ...tagged('old', DisplayName),
    Subscription: [],
  });
});
