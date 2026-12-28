import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';

const cloudControlSend = vi.fn();
const describeType = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: cloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudFormation: { send: describeType },
  }),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { appliedModel } from '../../../src/provisioning/cc-patch-model.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { sendWithoutMootRemovals, withoutMootRemovals } from '../../../src/provisioning/cc-moot-removals.js';

const TYPE = 'AWS::EKS::Nodegroup';
const EMPTY = 'You cannot specify an empty request (Service: Eks, Status Code: 400)';
type Op = { op: string; path: string; value?: unknown };
type Bag = Record<string, unknown>;

/** Answers as the node group handler does: a removal of taints AWS does not hold is refused. */
function fakeNodegroup(live: Bag, refusal: (ops: Op[]) => string | undefined) {
  const sent: string[][] = [];
  const outcomes: Array<string | undefined> = [];
  cloudControlSend.mockImplementation(
    (command: { constructor: { name: string }; input: Record<string, string> }) => {
      switch (command.constructor.name) {
        case 'UpdateResourceCommand': {
          const ops = JSON.parse(command.input['PatchDocument']!) as Op[];
          sent.push(ops.map((op) => `${op.op} ${op.path}`));
          outcomes.push(refusal(ops));
          return Promise.resolve({
            ProgressEvent: { RequestToken: String(outcomes.length - 1) },
          });
        }
        case 'GetResourceRequestStatusCommand': {
          const text = outcomes[Number(command.input['RequestToken'])];
          return Promise.resolve({
            ProgressEvent:
              text === undefined
                ? { OperationStatus: 'SUCCESS', TypeName: TYPE, Identifier: 'c/n' }
                : {
                    OperationStatus: 'FAILED',
                    TypeName: TYPE,
                    ErrorCode: 'InvalidRequest',
                    StatusMessage: text,
                  },
          });
        }
        case 'GetResourceCommand':
          return Promise.resolve({
            ResourceDescription: { Identifier: 'c/n', Properties: JSON.stringify(live) },
          });
        default:
          return Promise.resolve({});
      }
    }
  );
  return sent;
}

const refusesEmptyTaints = (ops: Op[]) =>
  ops.some((op) => op.op === 'remove' && op.path === '/Taints') ? EMPTY : undefined;

describe('a removal of what AWS already holds empty', () => {
  const base = { ClusterName: 'c', NodeRole: 'role', Subnets: ['subnet-1'] };
  const labels = { tier: 'app' };
  const taints = [{ Key: 'k', Value: 'x', Effect: 'NO_SCHEDULE' }];
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    describeType.mockRejectedValue(new Error('offline'));
    provider = new CloudControlProvider();
    (provider as unknown as { sleep: () => Promise<void> }).sleep = () => Promise.resolve();
  });

  const update = (desired: Bag, previous: Bag) =>
    provider.update('N', 'c/n', TYPE, { ...base, ...desired }, { ...base, ...previous }, {});

  it('is left out of one re-send that carries the rest of the change', async () => {
    const sent = fakeNodegroup({ ...base, Labels: { tier: 'old' }, Taints: [] }, refusesEmptyTaints);
    await update({ Labels: labels }, { Labels: { tier: 'old' }, Taints: taints });
    expect(sent.map((ops) => ops.toSorted())).toEqual([
      ['add /Labels', 'remove /Taints'],
      ['add /Labels'],
    ]);
  });

  it('takes an empty map with it, which the same refusal covers', async () => {
    const sent = fakeNodegroup({ ...base, Labels: {}, Taints: [] }, (ops) =>
      ops.some((op) => op.op === 'remove') ? EMPTY : undefined
    );
    const tags = (value: string) => ({ Tags: { team: value } });
    await update(tags('b'), { ...tags('a'), Labels: labels, Taints: taints });
    expect(sent[0]).toEqual(expect.arrayContaining(['remove /Labels', 'remove /Taints']));
    expect(sent.at(-1)!.some((op) => op.startsWith('remove'))).toBe(false);
  });

  it('ends the update when nothing else is left to send', async () => {
    const sent = fakeNodegroup({ ...base, Labels: labels, Taints: [] }, refusesEmptyTaints);
    await expect(
      update({ Labels: labels }, { Labels: labels, Taints: taints })
    ).resolves.toMatchObject({ physicalId: 'c/n', wasReplaced: false, sentTopLevelKeys: [] });
    expect(sent).toEqual([['remove /Taints']]);
  });

  it('keeps the refusal when AWS still holds the member', async () => {
    const sent = fakeNodegroup({ ...base, Labels: labels, Taints: taints }, () => EMPTY);
    await expect(update({ Labels: labels }, { Labels: labels, Taints: taints })).rejects.toThrow(
      /empty request/
    );
    expect(sent.every((ops) => ops.includes('remove /Taints'))).toBe(true);
  });

  it('sends an accepted removal once', async () => {
    const sent = fakeNodegroup({ ...base, Labels: labels, Taints: taints }, () => undefined);
    await update({ Labels: labels }, { Labels: labels, Taints: taints });
    expect(sent).toEqual([['remove /Taints']]);
  });
});

it("a rollback keeps a cluster's member no update sent, and no other", async () => {
  vi.clearAllMocks();
  describeType.mockRejectedValue(new Error('offline'));
  const recorded = { SubnetIds: ['subnet-1'], EndpointPrivateAccess: false };
  const live = {
    ResourcesVpcConfig: {
      ...recorded,
      EndpointPrivateAccess: true,
      PublicAccessCidrs: ['203.0.113.0/24'],
    },
  };
  fakeNodegroup(live, () => undefined);
  const provider = new CloudControlProvider();
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => void vi.useRealTimers());
  (provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = (ms) =>
    Promise.resolve(void vi.setSystemTime(Date.now() + ms));
  const lastSent = async (attempts: Bag) => {
    await provider
      .update('C', 'c', 'AWS::EKS::Cluster', { ResourcesVpcConfig: recorded }, live, attempts)
      .catch(() => undefined);
    const patches = cloudControlSend.mock.calls
      .map(([command]) => (command as { input: Record<string, string> }).input['PatchDocument'])
      .filter((patch) => patch !== undefined);
    return JSON.stringify(appliedModel(structuredClone(live), JSON.parse(patches.at(-1)!)));
  };
  const name = 'ResourcesVpcConfig';
  const context = {
    replayingState: true,
    unsettledProperties: new Set([name]),
    unsettledRecordedValues: { [name]: recorded },
    unsettledForwardValues: { [name]: { ...recorded, EndpointPrivateAccess: true } },
  };
  expect(await lastSent({ ...context, attemptsKnown: new Set([name]) })).toContain('203.0.113.0');
  expect(await lastSent(context)).not.toContain('203.0.113.0');
});

describe('withoutMootRemovals', () => {
  const remove = (path: string) => ({ op: 'remove' as const, path });
  it.each<[string, Bag | undefined, boolean]>([
    ['an empty list', { K: [] }, true],
    ['an empty string', { K: '' }, true],
    ['an empty map, whose presence can be a setting', { K: {} }, false],
    ['a member the read lacks', {}, false],
    ['a held value', { K: ['a'] }, false],
    ['false', { K: false }, false],
    ['zero', { K: 0 }, false],
    ['an unreadable model', undefined, false],
  ])('for %s', (_name, live, moot) => {
    expect(withoutMootRemovals([remove('/K')], live).moot).toHaveLength(moot ? 1 : 0);
  });

  it('counts an empty map once AWS calls the request empty', () => {
    expect(withoutMootRemovals([remove('/K')], { K: {} }, true).moot).toHaveLength(1);
    expect(withoutMootRemovals([remove('/K')], { K: { a: 'b' } }, true).moot).toHaveLength(0);
  });

  it('leaves nested removals and writes alone', () => {
    const patch = [remove('/K/L'), { op: 'add' as const, path: '/K', value: ['a'] }];
    expect(withoutMootRemovals(patch, { K: [] })).toEqual({ rest: patch, moot: [] });
  });
});

it('re-sends nothing once the deadline passed', async () => {
  const sent: number[] = [];
  let release = (): void => {};
  const expired = new Promise<void>((done) => (release = done));
  const settled = vi.fn();
  const patch = [
    { op: 'remove' as const, path: '/Taints' },
    { op: 'add' as const, path: '/Labels', value: { a: 'b' } },
  ];
  const run = (): Promise<unknown> =>
    sendWithoutMootRemovals(
      patch,
      async (ops) => {
        sent.push(ops.length);
        await expired;
        throw Object.assign(new Error(`UPDATE failed for N: ${EMPTY}`), {
          name: 'CloudControlOperationFailedError',
          ccOperation: 'UPDATE',
          ccErrorCode: 'InvalidRequest',
        });
      },
      () => Promise.resolve({ Taints: [] }),
      vi.fn(),
      vi.fn()
    ).finally(settled);
  await expect(
    withResourceDeadline(run, {
      warnAfterMs: 5,
      timeoutMs: 20,
      onTimeout: () => new Error('timed out'),
    })
  ).rejects.toThrow('timed out');
  release();
  await vi.waitFor(() => expect(settled).toHaveBeenCalled());
  expect(sent).toEqual([2]);
});
