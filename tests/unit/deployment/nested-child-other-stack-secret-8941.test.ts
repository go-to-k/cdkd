/**
 * go-to-k/cdkd#8941: a nested child's revert restores a resource whose readback holds a member
 * written by a redacted record the child no longer manages. The executor is the real one.
 */
import { expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => l };
  return { getLogger: () => l };
});

import { revertNestedChildFromJournal } from '../../../src/deployment/nested-child-journal.js';
import { getLogger } from '../../../src/utils/logger.js';

const REGION = 'us-east-1';
const STACK = 'Parent~Child';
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
  await revertNestedChildFromJournal({
    ctx: {
      stateBackend: {
        getState,
        listStacks,
        saveState,
        loadRollbackJournal: async () => ({
          segments: segments
            .filter((operations) => operations.length > 0)
            .map((operations, i) => ({
              runId: 'r',
              timestamp: 1 + i,
              reason: 'nested-pending-parent',
              initialDeploy: false,
              operations,
            })),
        }),
        loadCreateTokenLedger: async () => null,
        saveCreateTokenLedger: async () => {},
      },
      lockManager: { acquireLockWithRetry: async () => true, releaseLock: async () => {} },
      providerRegistry: { getProviderFor: () => ({ provider: used, provisionedBy: 'sdk' }) },
      parentStackName: 'Parent',
      parentRegion: REGION,
      accountId: '1',
      awsClients: {},
      stateBucket: 'b',
    } as never,
    logicalId: 'Child',
    childStackName: STACK,
    region: REGION,
    run: { runId: 'r', settled: new Map(), journaled: true, warnings: 0 },
    logger: getLogger(),
  });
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

it('keeps only the earlier launch template versions a reader holds (#9140)', async () => {
  const LT = 'AWS::EC2::LaunchTemplate';
  const lt = (Name: string, LatestVersionNumber: string) => ({
    physicalId: 'lt-1',
    resourceType: LT,
    provisionedBy: 'sdk',
    properties: { Name },
    attributes: { LatestVersionNumber },
  });
  const op = {
    ...update,
    logicalId: 'Lt',
    resourceType: LT,
    previousResourceType: LT,
    physicalId: 'lt-1',
    properties: { Name: 'v2' },
    previousState: {
      ...lt('v1', '5'),
      sameContentVersions: { LatestVersionNumber: { current: '5', earlier: ['1', '3'] } },
    },
  };
  const Inst = {
    physicalId: 'i-1',
    resourceType: 'AWS::EC2::Instance',
    provisionedBy: 'sdk',
    properties: { Version: '1' },
    attributes: {},
    dependencies: ['Lt'],
  };
  const own = { ...stateOf({}), resources: { Lt: lt('v2', '6'), Inst } };
  const reverting = {
    ...provider,
    update: vi.fn(async () => ({
      physicalId: 'lt-1',
      wasReplaced: false,
      attributes: { LatestVersionNumber: '7' },
    })),
    readCurrentState: vi.fn(async () => undefined),
  };
  saveState.mockClear();
  await run(loadState(own), [[op]], reverting);
  const saved = saveState.mock.calls.at(-1)![2] as { resources: Record<string, object> };
  expect(saved.resources['Lt']).toMatchObject({
    attributes: { LatestVersionNumber: '7' },
    sameContentVersions: { LatestVersionNumber: { current: '7', earlier: ['1'] } },
  });
});
