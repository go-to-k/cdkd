/**
 * Three deploys through the real `DeployEngine` and Cloud Control provider: one that failed after it
 * sent a notification, one whose change AWS does not show in time, and one that removes the rest.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { ccSend, warned } = vi.hoisted(() => ({ ccSend: vi.fn(), warned: vi.fn() }));
vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: warned,
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = (region: string): Record<string, unknown> => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    cloudControl: { send: ccSend, config: { region: () => Promise.resolve(region) } },
    cloudFormation: {
      send: () => Promise.resolve({ Schema: JSON.stringify({ properties: {} }) }),
      config: { region: () => Promise.resolve(region) },
    },
    credentialConfig: {},
    config: { region: () => Promise.resolve(region) },
    withRegion: (target: string) => clients(target),
  });
  return { getAwsClients: () => clients('us-east-1') };
});
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { markUnappliedSentKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;
type Op = { op: string; path: string; value?: unknown };
const TYPE = 'AWS::AutoScaling::AutoScalingGroup';
const S = 'NotificationConfiguration';
const P = 'NotificationConfigurations';
const BASE = { MinSize: '0', MaxSize: '1' };
const entry = (name: string): Bag => ({
  TopicARN: `arn:aws:sns:us-east-1:123456789012:${name}`,
  NotificationTypes: ['a'],
});
const [A, B] = [entry('a'), entry('b')];

let live: Bag[] = [];
let lands = true;

function apply(ops: Op[]): void {
  for (const op of ops)
    if (op.path === `/${P}`) live = op.op === 'remove' ? [] : (op.value as Bag[]);
  for (const op of ops) {
    if (op.path !== `/${S}` || op.op === 'remove') continue;
    const sent = op.value as Bag;
    live = [...live.filter((one) => one['TopicARN'] !== sent['TopicARN']), sent];
  }
}

async function deploy(record: ResourceState, desired: Bag): Promise<ResourceState> {
  const saves: StackState[] = [];
  const provider = new CloudControlProvider();
  provider.sleep = (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
    return Promise.resolve();
  };
  const state = {
    version: 18,
    stackName: 's',
    region: 'us-east-1',
    resources: { Asg: record },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const engine = new DeployEngine(
    {
      getState: vi.fn(async () => ({ state, etag: 'e0' })),
      saveState: vi.fn(async (_s: string, _r: string, saved: StackState) => {
        saves.push(JSON.parse(JSON.stringify(saved)) as StackState);
        return 'etag';
      }),
      getStateIfExists: vi.fn(async () => ({ state, etag: 'e0' })),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn(),
      popRollbackJournalSegment: vi.fn(),
      deleteRollbackJournal: vi.fn(),
    } as never,
    { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn() } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([['Asg']]),
      getDirectDependencies: vi.fn(() => []),
    } as never,
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'cc-api' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { dryRun: false, forceStatefulRecreation: true },
    'us-east-1'
  );
  await engine.deploy('s', {
    Resources: { Asg: { Type: TYPE, Properties: { ...BASE, ...desired } } },
  } as CloudFormationTemplate);
  return saves.at(-1)!.resources['Asg']!;
}

/** The record a failed update leaves: `recorded` still, with what it sent marked. */
const afterFailure = (recorded: Bag, key: string, topics: Bag[]): ResourceState =>
  ({
    physicalId: 'asg',
    resourceType: TYPE,
    properties: { ...BASE, ...recorded },
    attributes: {},
    dependencies: [],
    provisionedBy: 'cc-api',
    unsettledProperties: [key],
    unsettledItems: { [key]: topics.map((one) => String(one['TopicARN'])) },
  }) as unknown as ResourceState;

beforeEach(() => {
  warned.mockClear();
  lands = true;
  vi.useFakeTimers({ toFake: ['Date'] });
  ccSend.mockImplementation((command: { constructor: { name: string }; input: Bag }) => {
    switch (command.constructor.name) {
      case 'UpdateResourceCommand':
        if (lands) apply(JSON.parse(String(command.input['PatchDocument'])) as Op[]);
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      case 'GetResourceRequestStatusCommand':
        return Promise.resolve({
          ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'asg' },
        });
      default:
        return Promise.resolve({
          ResourceDescription: {
            Identifier: 'asg',
            Properties: JSON.stringify({ ...BASE, ...(live.length > 0 && { [P]: live }) }),
          },
        });
    }
  });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a notification AWS still shows at the confirmation deadline', () => {
  it.each<[string, ResourceState, Bag[], Bag]>([
    ['a sent singular, then removed', afterFailure({}, S, [A]), [A], {}],
    ['a sent plural, then removed', afterFailure({}, P, [A]), [A], {}],
    ['a sent singular, then a plural', afterFailure({}, S, [A]), [A], { [P]: [B] }],
    ['a recorded singular, then another', afterFailure({ [S]: A }, S, [B]), [A], { [S]: B }],
    ['a recorded plural, then a singular', afterFailure({ [P]: [A] }, P, []), [A], { [S]: B }],
  ])('%s: the deploy after that clears it', async (_label, record, shown, second) => {
    live = shown;
    lands = false;
    const unheld = await deploy(record, second);
    expect(live).toEqual(shown);
    expect(unheld.unsettledProperties).toEqual([S, P]);
    expect(unheld.unsettledItems?.[P]).toContain(A['TopicARN']);
    lands = true;
    warned.mockClear();
    const settled = await deploy(unheld, {});
    expect(live).toEqual([]);
    expect(settled.unsettledProperties).toBeUndefined();
    expect(settled.unsettledItems).toBeUndefined();
    expect(warned.mock.calls.filter(([text]) => String(text).includes('AWS also holds'))).toEqual([]);
  });

  it('an ordinary change AWS applies after the read is known as sent', async () => {
    live = [A];
    lands = false;
    const { unsettledItems: _i, unsettledProperties: _p, ...before } = afterFailure({ [P]: [A] }, P, []);
    const unheld = await deploy(before as ResourceState, { [P]: [B] });
    expect(unheld.unsettledProperties).toEqual([S, P]);
    expect(unheld.unsettledItems).toEqual({ [P]: [A['TopicARN'], B['TopicARN']] });
    live = [B];
    lands = true;
    expect((await deploy(unheld, {})).unsettledProperties).toBeUndefined();
    expect(live).toEqual([]);
  });

  it('a change only the read after the update shows as not applied keeps its topics', async () => {
    const at = (topic: Bag) => ({ ...afterFailure({ [P]: [topic] }, P, []) });
    const bare = ({ unsettledItems: _i, unsettledProperties: _p, ...rest }: ResourceState) =>
      rest as ResourceState;
    const record = bare(at(B));
    const prior = { ...bare(at(A)), observedProperties: { ...BASE, [P]: [A] } };
    const provider = new CloudControlProvider();
    const shown = { ...BASE, [P]: [A] };
    await markUnappliedSentKeys({ warn: warned }, { provider }, 'Asg', record, prior, shown);
    expect(record.unsettledProperties).toEqual([P]);
    expect(record.unsettledItems).toEqual({ [P]: [A['TopicARN']] });
  });

  it('both spellings declared settle in one deploy', async () => {
    live = [A];
    const settled = await deploy(afterFailure({}, S, [A]), { [S]: A, [P]: [B] });
    expect(live).toHaveLength(2);
    expect(settled.unsettledProperties).toBeUndefined();
    live = [A, B];
    const both = {
      ...afterFailure({ [S]: A, [P]: [B] }, S, [A]),
      unsettledProperties: [S, P],
    } as ResourceState;
    expect((await deploy(both, { [S]: A, [P]: [B] })).unsettledProperties).toBeUndefined();
  });
});
