/**
 * go-to-k/cdkd#8482, go-to-k/cdkd#8484: the class invariant over the whole
 * input space of a template-driven Cloud Control update of an
 * `AWS::EC2::Instance` (a deploy, and its rollback replay): every recorded and
 * desired flag of two devices, every flag Cloud Control's read holds (an
 * out-of-band change), with and without an unrelated Tags change.
 *
 * The handler writes the `DeleteOnTermination` of every device the sent list
 * declares one for (measured), so the sent list may declare a flag only where
 * the template changed it, to the template's value; it carries every other
 * member as the read holds it (a missing one is `NotUpdatable`, measured); and
 * no list goes out when no flag changed.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  GetResourceCommand,
  GetResourceRequestStatusCommand,
  UpdateResourceCommand,
} from '@aws-sdk/client-cloudcontrol';

const mockCcSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => {
  const region = { region: () => Promise.resolve('us-east-1') };
  return {
    getAwsClients: () => ({
      cloudControl: { send: mockCcSend, config: region },
      ec2: { send: () => Promise.reject(new Error('not stubbed')), config: region },
    }),
  };
});
vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn(() => child) };
  return { getLogger: () => ({ child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) };
});
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () => Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    getTopLevelWriteOnlyProperties: vi.fn(async (type: string) => actual.getSnapshotTopLevelWriteOnlyProperties(type)),
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) => actual.getSnapshotTopLevelWriteOnlyProperties(type)),
    tryGetLiveTopLevelWriteOnlyProperties: vi.fn(async (type: string) => actual.getSnapshotTopLevelWriteOnlyProperties(type)),
  };
});
vi.mock('../../../src/provisioning/read-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getReadOnlyPropertyPaths: vi.fn(async () => ['InstanceId', 'PrivateIp', 'PublicDnsName', 'PublicIp', 'PrivateDnsName', 'VpcId', 'State']),
  getTopLevelDeployAttributeNames: vi.fn(async () => undefined),
}));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  cachedCreateOnlyPropertyPaths: vi.fn(() => Promise.resolve([['ImageId']])),
  getCreateOnlyPropertyPaths: vi.fn(async () => [['ImageId']]),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';

type Bag = Record<string, unknown>;
type Op = { op: string; path: string; value?: unknown };
const DEVICES = ['/dev/xvda', '/dev/sdb'] as const;
const FILLED = { SnapshotId: 'snap-1', Encrypted: false, Iops: 3000, Throughput: 125 };

const template = (flags: readonly boolean[], tag: string): Bag => ({
  ImageId: 'ami-1',
  InstanceType: 't4g.nano',
  Tags: [{ Key: 'Phase', Value: tag }],
  BlockDeviceMappings: DEVICES.map((d, i) => ({
    DeviceName: d,
    Ebs: { VolumeSize: i + 1, VolumeType: 'gp3', DeleteOnTermination: flags[i] },
  })),
});

const readModel = (flags: readonly boolean[]): Bag => ({
  InstanceId: 'i-1',
  ImageId: 'ami-1',
  InstanceType: 't4g.nano',
  Tags: [{ Key: 'Phase', Value: 'a' }],
  // Cloud Control's own order: the reverse of the template's.
  BlockDeviceMappings: [...DEVICES]
    .map((d, i) => ({ DeviceName: d, Ebs: { ...FILLED, VolumeSize: i + 1, VolumeType: 'gp3', DeleteOnTermination: flags[i] } }))
    .reverse(),
});

const bools = [true, false];
const cases: Array<{ before: boolean[]; after: boolean[]; live: boolean[]; tags: boolean; replay: boolean }> = [];
for (const b0 of bools) for (const b1 of bools) for (const a0 of bools) for (const a1 of bools)
  for (const l0 of bools) for (const l1 of bools) for (const tags of bools) for (const replay of bools)
    cases.push({ before: [b0, b1], after: [a0, a1], live: [l0, l1], tags, replay });

describe('a template-driven Cloud Control instance update writes only the flags the template changed (go-to-k/cdkd#8482, #8484)', () => {
  it('covers the whole space', () => {
    expect(cases).toHaveLength(256);
  });

  it.each(cases)('before $before after $after live $live tags $tags replay $replay', async (c) => {
    mockCcSend.mockReset();
    let current = readModel(c.live);
    mockCcSend.mockImplementation(async (command: unknown) => {
      if (command instanceof GetResourceCommand) {
        return { ResourceDescription: { Identifier: 'i-1', Properties: JSON.stringify(current) } };
      }
      if (command instanceof UpdateResourceCommand) {
        current = structuredClone(current);
        for (const op of JSON.parse(command.input.PatchDocument!) as Op[]) {
          if (op.op === 'add' && op.path.split('/').length === 2) current[op.path.slice(1)] = op.value;
        }
        return { ProgressEvent: { RequestToken: 't', OperationStatus: 'IN_PROGRESS' } };
      }
      if (command instanceof GetResourceRequestStatusCommand) {
        return { ProgressEvent: { RequestToken: 't', OperationStatus: 'SUCCESS', Identifier: 'i-1' } };
      }
      return {};
    });
    const provider = new CloudControlProvider();
    vi.spyOn(provider, 'sleep').mockResolvedValue(undefined);
    const desired = template(c.after, c.tags ? 'b' : 'a');
    const previous = template(c.before, 'a');
    await provider.update('Armed', 'i-1', 'AWS::EC2::Instance', desired, previous, (c.replay ? { replayingState: true } : undefined) as never);

    const sent = mockCcSend.mock.calls
      .map((call) => call[0])
      .filter((x): x is UpdateResourceCommand => x instanceof UpdateResourceCommand)
      .map((x) => JSON.parse(x.input.PatchDocument!) as Op[]);
    const changed = DEVICES.filter((_, i) => c.before[i] !== c.after[i]);
    expect(sent).toHaveLength(changed.length > 0 || c.tags ? 1 : 0);
    const ops = (sent[0] ?? []).filter((o) => o.path.startsWith('/BlockDeviceMappings'));
    if (changed.length === 0) {
      expect(ops).toEqual([]);
      return;
    }
    expect(ops).toHaveLength(1);
    const expected = (readModel(c.live)['BlockDeviceMappings'] as Bag[]).map((m) => {
      const ebs = { ...(m['Ebs'] as Bag) };
      delete ebs['DeleteOnTermination'];
      const i = DEVICES.indexOf(m['DeviceName'] as (typeof DEVICES)[number]);
      if (c.before[i] !== c.after[i]) ebs['DeleteOnTermination'] = c.after[i];
      return { ...m, Ebs: ebs };
    });
    expect(ops[0]).toEqual({ op: 'add', path: '/BlockDeviceMappings', value: expected });
  });
});
