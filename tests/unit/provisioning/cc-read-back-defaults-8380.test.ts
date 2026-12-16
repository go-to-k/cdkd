import { describe, it, expect, vi } from 'vite-plus/test';
import { GetResourceCommand, UpdateResourceCommand } from '@aws-sdk/client-cloudcontrol';

const mockCcSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: () => Promise.resolve([]),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { withCcReadBackDefaultRemovals } from '../../../src/provisioning/cc-read-back-default-paths.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { appliedModel } from '../../../src/provisioning/cc-patch-model.js';
import type { UpdateContext } from '../../../src/types/resource.js';

type Bag = Record<string, unknown>;
const volume = 'AWS::EC2::Volume';
const delivery = 'AWS::Logs::Delivery';
const asg = 'AWS::AutoScaling::AutoScalingGroup';
const table = 'AWS::DynamoDB::GlobalTable';
const distribution = 'AWS::CloudFront::Distribution';
const s3 = { S3SuffixPath: '{region}/{yyyy}/{MM}/{dd}/{HH}/', S3EnableHiveCompatiblePath: false };
const mode = { GlobalTableSettingsReplicationMode: 'ENABLED_WITH_OVERRIDES' };
const certificate = { CloudFrontDefaultCertificate: true, MinimumProtocolVersion: 'TLSv1' };
const viewer = { ...certificate, SslSupportMethod: 'vip' };
const revert = { desiredFromAwsReadback: true };
const standbyConfig = {
  ConfigurationType: 'multi-az-1',
  StandbyAvailabilityZones: [{ AvailabilityZone: 'us-east-1b' }],
};
// The wire matrix combines every leaf with both volume types to expose
// the different performance rules. It does not require those combinations
// to be supported by real Outposts or standby hardware.
const volumeReplays: Bag = {
  MultiAvailabilityZoneConfiguration: { ...standbyConfig, ForceDetachStandby: false },
  OutpostArn: 'arn:aws:outposts:us-east-1:account:outpost/op-test',
};
const update = [{ op: 'add', path: '/Other', value: 'new' }] satisfies JsonPatchOp[];

// Stop at the wire, after write-only replay, default correction and schema pruning.
async function sent(type: string, live: Bag, previous: Bag, desired: Bag, context?: UpdateContext) {
  const patches: JsonPatchOp[][] = [];
  mockCcSend.mockImplementation(async (command: unknown) => {
    if (command instanceof GetResourceCommand) {
      return { ResourceDescription: { Properties: JSON.stringify(live) } };
    }
    if (command instanceof UpdateResourceCommand) {
      patches.push(JSON.parse(command.input.PatchDocument!) as JsonPatchOp[]);
      throw new Error('stop at UpdateResource');
    }
    throw new Error('unexpected command');
  });
  await expect(new CloudControlProvider().update('Test', 'id', type, desired, previous, context)).rejects.toThrow();
  expect(patches).toHaveLength(1);
  return patches[0]!;
}

describe('CC update defaults on deploy, rollback and drift revert', () => {
  it('covers every write-only replay on a volume', () => {
    for (const path of WRITE_ONLY_PATHS_SNAPSHOT.get(volume)!) {
      expect(volumeReplays).toHaveProperty([...path]);
    }
  });

  for (const fromAws of [false, true]) {
    const context = fromAws ? revert : undefined;
    it('removes both S3 readbacks on CWL, readback=' + fromAws, async () => {
      const live = { ...s3, DeliveryDestinationType: 'CWL', RecordFields: ['resource_arn'] };
      const next = ['resource_arn', 'event_bus_name'];
      const previous = fromAws ? live : { RecordFields: live.RecordFields };
      const patch = await sent(delivery, live, previous, { ...previous, RecordFields: next }, context);
      expect(appliedModel(live, patch)).toEqual({ DeliveryDestinationType: 'CWL', RecordFields: next });
    });

    it('omits only the empty ASG readback, readback=' + fromAws, async () => {
      const live = { MaxSize: '1', SuspendedProcesses: [] };
      const previous = fromAws ? live : { MaxSize: '1' };
      const patch = await sent(asg, live, previous, { ...previous, MaxSize: '2' }, context);
      expect(appliedModel(live, patch)).toEqual({ MaxSize: '2' });
    });

    it('preserves the default certificate and other defaults, readback=' + fromAws, async () => {
      const live = { DistributionConfig: { Comment: 'A', ViewerCertificate: viewer } };
      const previous = fromAws ? live : { DistributionConfig: { Comment: 'A' } };
      const next = { ...previous.DistributionConfig, Comment: 'B' };
      const patch = await sent(distribution, live, previous, { DistributionConfig: next }, context);
      expect(appliedModel(live, patch)).toEqual({
        DistributionConfig: { Comment: 'B', ...(fromAws && { ViewerCertificate: certificate }) },
      });
    });

    it('removes only the rejected replica modes on a write-limit update, readback=' + fromAws, async () => {
      const replicas = [{ Region: 'us-east-2', DeletionProtectionEnabled: false }, { Region: 'us-east-1' }];
      const previous = { Replicas: replicas, WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 400 } };
      const live = { ...previous, Replicas: replicas.map((r) => ({ ...r, ...mode })) };
      const desired = { ...previous, WriteOnDemandThroughputSettings: { MaxWriteRequestUnits: 500 } };
      const before = fromAws ? live : previous;
      const patch = await sent(table, live, before, { ...desired, Replicas: before.Replicas }, context);
      expect(appliedModel(live, patch)).toEqual(desired);
    });

    for (const VolumeType of ['gp2', 'gp3']) {
      for (const key of ['', ...Object.keys(volumeReplays)]) {
        it('leaves a tag change alone on ' + VolumeType + ', replay=' + key + ', readback=' + fromAws, async () => {
          const replay = key ? { [key]: volumeReplays[key] } : {};
          const declared = { VolumeType, Tags: [{ Key: 'Phase', Value: 'seed' }] };
          // A revert starts with the AWS read on both sides and grafts
          // declared write-only leaves onto the desired side only.
          const live = {
            ...declared, Iops: VolumeType === 'gp2' ? 100 : 3000, ...(VolumeType === 'gp3' && { Throughput: 125 }),
            ...(key === 'MultiAvailabilityZoneConfiguration' && { MultiAvailabilityZoneConfiguration: standbyConfig }),
          };
          const previous = fromAws ? live : { ...declared, ...replay };
          const Tags = [{ Key: 'Phase', Value: 'updated' }];
          const patch = await sent(volume, live, previous, { ...previous, ...replay, Tags }, context);
          expect(appliedModel(live, patch)).toEqual({ ...live, Tags, ...replay });
        });
      }
    }
  }

  it.each([false, true])('ignores a dropped standby removal on a tag update, Outpost replay=%s', async (replay) => {
    const standby = { MultiAvailabilityZoneConfiguration: standbyConfig };
    const outpost = replay ? { OutpostArn: volumeReplays.OutpostArn } : {};
    const declared = { VolumeType: 'gp3', Tags: [{ Key: 'Phase', Value: 'seed' }] };
    const previous = { ...declared, ...standby, ...outpost };
    const live = { ...declared, ...standby, Iops: 3000, Throughput: 125 };
    const Tags = [{ Key: 'Phase', Value: 'updated' }];
    const patch = await sent(volume, live, previous, { ...declared, ...outpost, Tags });
    expect(appliedModel(live, patch)).toEqual({ ...live, ...outpost, Tags });
    expect(patch.map((op) => op.path).sort()).toEqual(replay ? ['/OutpostArn', '/Tags'] : ['/Tags']);
  });

  it.each([false, true])('keeps tag removals alone beside a standby replay, readback=%s', async (fromAws) => {
    const baseline = { VolumeType: 'gp2', MultiAvailabilityZoneConfiguration: standbyConfig, Iops: 100 };
    const Tags = [{ Key: 'Phase', Value: 'seed' }];
    const live = { ...baseline, Tags };
    const replay = { MultiAvailabilityZoneConfiguration: volumeReplays.MultiAvailabilityZoneConfiguration };
    const desired = fromAws ? { ...baseline, ...replay } : { VolumeType: 'gp2', ...replay };
    const patch = await sent(volume, live, fromAws ? live : { ...desired, Tags }, desired, fromAws ? revert : undefined);
    expect(appliedModel(live, patch)).toEqual({ ...baseline, ...replay });
    expect(patch).toContainEqual({ op: 'remove', path: '/Tags' });
  });

  it.each(['add', 'change', 'write-only'])('counts an actual standby change on deploy: %s', async (kind) => {
    const base = { VolumeType: 'gp3', Tags: [{ Key: 'Phase', Value: 'seed' }] };
    const before = kind === 'change' ? { ...standbyConfig, StandbyAvailabilityZones: [{ AvailabilityZone: 'us-east-1c' }] } : standbyConfig;
    const previous = { ...base, ...(kind !== 'add' && { MultiAvailabilityZoneConfiguration: before }) };
    const live = { ...previous, Iops: 3000, Throughput: 125 };
    const desired = {
      ...base, Tags: [{ Key: 'Phase', Value: 'updated' }],
      MultiAvailabilityZoneConfiguration: kind === 'write-only' ? volumeReplays.MultiAvailabilityZoneConfiguration : standbyConfig,
    };
    const patch = await sent(volume, live, previous, desired);
    expect(appliedModel(live, patch)).toEqual(desired);
  });

  it('counts a readable standby change beside a write-only graft on revert', async () => {
    const live = {
      VolumeType: 'gp2', Iops: 100, Tags: [{ Key: 'Phase', Value: 'seed' }],
      MultiAvailabilityZoneConfiguration: { ...standbyConfig, StandbyAvailabilityZones: [{ AvailabilityZone: 'us-east-1c' }] },
    };
    const desired = { VolumeType: 'gp2', Iops: 100, MultiAvailabilityZoneConfiguration: volumeReplays.MultiAvailabilityZoneConfiguration };
    const patch = await sent(volume, live, live, desired, revert);
    expect(appliedModel(live, patch)).toEqual({ VolumeType: 'gp2', MultiAvailabilityZoneConfiguration: desired.MultiAvailabilityZoneConfiguration });
  });

  it('still removes unsupported performance values when reverting a type change with replays', async () => {
    const live = { VolumeType: 'gp3', Iops: 3000, Throughput: 125, Tags: [{ Key: 'Phase', Value: 'seed' }] };
    const desired = { VolumeType: 'gp2', Iops: 100, OutpostArn: volumeReplays.OutpostArn };
    const patch = await sent(volume, live, live, desired, revert);
    expect(appliedModel(live, patch)).toEqual({ VolumeType: 'gp2', OutpostArn: desired.OutpostArn });
  });

  it.each([
    ['AvailabilityZone', 'us-east-1b', true],
    ['AvailabilityZoneId', 'use1-az2', true],
    ['AvailabilityZone', 'us-east-1c', false],
    ['AvailabilityZoneId', 'use1-az3', false],
  ] as const)('restores an omitted standby by %s=%s, already live=%s', async (key, value, matches) => {
    const previous = { VolumeType: 'gp3', Tags: [{ Key: 'Phase', Value: 'updated' }] };
    const live = {
      ...previous, Iops: 3000, Throughput: 125,
      MultiAvailabilityZoneConfiguration: {
        ...standbyConfig, StandbyAvailabilityZones: [{ AvailabilityZone: 'us-east-1b', AvailabilityZoneId: 'use1-az2' }],
      },
    };
    const desired = {
      VolumeType: 'gp3', Tags: [{ Key: 'Phase', Value: 'seed' }],
      MultiAvailabilityZoneConfiguration: { ...standbyConfig, StandbyAvailabilityZones: [{ [key]: value }] },
    };
    const patch = await sent(volume, live, previous, desired);
    expect(appliedModel(live, patch)).toEqual(matches ? { ...live, ...desired } : desired);
  });

  it('keeps an unconfirmed size change distinct from a tag-only update', async () => {
    const previous = { VolumeType: 'gp3', Size: 2, Tags: [{ Key: 'Phase', Value: 'seed' }] };
    const live = { ...previous, Size: 1, Iops: 3000, Throughput: 125 };
    const desired = { VolumeType: 'gp3', Size: 2 };
    const patch = await sent(volume, live, previous, desired, { unsettledProperties: new Set(['Size']) });
    expect(appliedModel(live, patch)).toEqual(desired);
  });

  it('preserves explicit empties even on a read-back revert', async () => {
    const live = { MaxSize: '1', SuspendedProcesses: [] };
    const patch = await sent(asg, live, live, { ...live, MaxSize: '2' },
      { ...revert, declaredEmptyProperties: new Set(['SuspendedProcesses']) });
    expect(appliedModel(live, patch)).toEqual({ ...live, MaxSize: '2' });
  });
});

describe('the request determines whether the default applies', () => {
  it.each(['S3', 'FH', undefined])('preserves S3 configuration on destination %s', (DeliveryDestinationType) => {
    const live = { ...s3, DeliveryDestinationType };
    for (const fromAws of [false, true]) {
      expect(withCcReadBackDefaultRemovals(delivery, update, fromAws ? live : {}, live, fromAws)).toBe(update);
    }
  });

  it('keeps declared and non-default settings, including false and empty declarations', () => {
    const live = { ...s3, DeliveryDestinationType: 'CWL' };
    expect(withCcReadBackDefaultRemovals(delivery, update, s3, live)).toBe(update);
    expect(withCcReadBackDefaultRemovals(delivery, update, live, live, true,
      { declaredSetProperties: new Set(Object.keys(s3)) })).toBe(update);
    expect(withCcReadBackDefaultRemovals(delivery, update, {}, {
      DeliveryDestinationType: 'CWL', S3SuffixPath: 'custom/', S3EnableHiveCompatiblePath: true,
    })).toBe(update);
    expect(withCcReadBackDefaultRemovals(asg, update, { SuspendedProcesses: [] }, { SuspendedProcesses: [] })).toBe(update);
    expect(withCcReadBackDefaultRemovals(asg, update, {}, { SuspendedProcesses: ['Launch'] })).toBe(update);
  });

  it.each(['add', 'replace'] as const)('decides on the replacement and leaves explicit certificates alone (%s)', (op) => {
    const custom = { AcmCertificateArn: 'arn', SslSupportMethod: 'vip' };
    const config = (ViewerCertificate: Bag) => ({ DistributionConfig: { ViewerCertificate, Comment: 'B' } });
    const live = config(custom);
    for (const cert of [custom, { ...viewer, IamCertificateId: 'id' }, { ...viewer, AcmCertificateArn: 'arn' },
      { ...viewer, CloudFrontDefaultCertificate: false }, { ...viewer, SslSupportMethod: 'sni-only' }, viewer]) {
      const desired = config(cert);
      const patch = [{ op, path: '/DistributionConfig', value: desired.DistributionConfig }];
      expect(withCcReadBackDefaultRemovals(distribution, patch, desired, live)).toBe(patch);
      const out = withCcReadBackDefaultRemovals(distribution, patch, desired, live, true,
        { declaredSetProperties: new Set(['DistributionConfig']) });
      expect(appliedModel(live, out)).toEqual(config(cert === viewer ? certificate : cert));
      expect(desired.DistributionConfig.ViewerCertificate).toEqual(cert);
    }
  });

  it('removes vip even on a tag-only distribution update', async () => {
    const live = { DistributionConfig: { ViewerCertificate: viewer }, Tags: [] };
    const Tags = [{ Key: 'Phase', Value: 'updated' }];
    const patch = await sent(distribution, live, { Tags: [] }, { Tags });
    expect(appliedModel(live, patch)).toEqual({
      DistributionConfig: { ViewerCertificate: certificate }, Tags,
    });
  });

  it.each(['add', 'replace'] as const)('handles reordered, varying-length replica lists without rewriting the source (%s)', (op) => {
    const live = { Replicas: [{ Region: 'a' }, { Region: 'b', ...mode }] };
    for (let length = 1; length <= 4; length++) {
      for (let index = 0; index < length; index++) {
        const kept = Array.from({ length }, (_, i) => ({
          Region: String(length-i), Tags: [{ Key: 'id', Value: String(i) }],
          ...(i !== index && { GlobalTableSettingsReplicationMode: 'DISABLED' }),
        }));
        const desired = { Replicas: kept.map((r,i) => i === index ? { ...r, ...mode } : r) };
        const original = structuredClone(desired);
        const patch = [{ op, path: '/Replicas', value: desired.Replicas }];
        expect(withCcReadBackDefaultRemovals(table, patch, desired, live)).toBe(patch);
        const out = withCcReadBackDefaultRemovals(table, patch, desired, live, true);
        expect(appliedModel(live, out)).toEqual({ Replicas: kept });
        expect(desired).toEqual(original);
      }
    }
  });

  it('leaves explicit tag and performance removals and updates intact', () => {
    const live = { VolumeType: 'gp3', Iops: 3500, Throughput: 150, Tags: [] };
    const tags: JsonPatchOp = { op: 'remove', path: '/Tags' };
    const perf = { Iops: 4000, Throughput: 180 };
    for (const op of ['add', 'remove'] as const) {
      const patch = [tags, ...Object.entries(perf).map(([key,value]) => ({ op, path: '/' + key, ...(op === 'add' && { value }) }))];
      expect(withCcReadBackDefaultRemovals(volume, patch, op === 'add' ? perf : {}, live)).toBe(patch);
    }
    const patch = [tags, { op: 'add', path: '/VolumeType', value: 'gp2' } satisfies JsonPatchOp];
    expect(appliedModel(live, withCcReadBackDefaultRemovals(volume, patch, { VolumeType: 'gp2' }, live))).toEqual({ VolumeType: 'gp2' });
  });
});
