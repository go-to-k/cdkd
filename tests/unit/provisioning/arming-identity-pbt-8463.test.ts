/**
 * Property twin of `specs/tla/arming-identity` (`ArmsOnlyDetected`,
 * go-to-k/cdkd#8463): `cdkd drift --revert` of an `AWS::EC2::Instance`
 * setting `DeleteOnTermination` back to `true`, against a fake EC2 whose
 * `ModifyInstanceAttribute` arms whatever volume is attached at the device
 * when it runs. Volumes are swapped and the root replaced from another AMI
 * (which changes the instance's image) out of band before the drift read,
 * while the confirmation prompt waits, and between a failed write and its
 * retry, with or without another read of the instance after the prompt
 * (whose mappings `update()` may be handed), swaps included that differ only
 * in members the comparison drops.
 * Whatever the schedule, a volume is armed only if it is the one the
 * drift read found at that device, on the recorded image. The window between
 * the re-read and the write is the model's `Window` assumption and is not
 * driven here.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import {
  DescribeImagesCommand,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
  ModifyInstanceAttributeCommand,
} from '@aws-sdk/client-ec2';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8463);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 120);
const AMI = 'ami-0123456789abcdef0';
const OTHER_AMI = 'ami-0fedcba9876543210';
const DEVICES = ['/dev/xvda', '/dev/sdb'] as const;

/** The fake instance: its image, the volume at each device, each volume's flag. */
const ec2 = vi.hoisted(() => ({
  image: '',
  at: new Map<string, string>(),
  dot: new Map<string, boolean>(),
  next: 0,
  failModify: 0,
  /** Each volume a `ModifyInstanceAttribute` set to true, with the image at that moment. */
  armed: [] as Array<{ device: string; volume: string; image: string }>,
}));

const send = vi.hoisted(() =>
  vi.fn(async (command: unknown) => {
    const { DescribeInstancesCommand: DI, DescribeVolumesCommand: DV, DescribeImagesCommand: DIm, ModifyInstanceAttributeCommand: MIA } =
      await import('@aws-sdk/client-ec2');
    if (command instanceof DI) {
      return {
        Reservations: [
          {
            Instances: [
              {
                InstanceId: 'i-1',
                ImageId: ec2.image,
                State: { Name: 'running' },
                RootDeviceType: 'ebs',
                BlockDeviceMappings: [...ec2.at].map(([DeviceName, VolumeId]) => ({
                  DeviceName,
                  Ebs: { VolumeId, DeleteOnTermination: ec2.dot.get(VolumeId) ?? false },
                })),
              },
            ],
          },
        ],
      };
    }
    if (command instanceof DV) {
      const ids = (command.input.VolumeIds ?? []) as string[];
      // Every volume is identical in every member the comparison keeps; an
      // `enc` swap differs only in Encrypted / KmsKeyId, which it drops.
      return {
        Volumes: ids.map((VolumeId) => ({
          VolumeId,
          VolumeType: 'gp3',
          Size: 8,
          Iops: 3000,
          Throughput: 125,
          Encrypted: VolumeId.startsWith('vol-enc'),
          ...(VolumeId.startsWith('vol-enc') && { KmsKeyId: 'arn:aws:kms:us-east-1:000000000000:key/k' }),
          SnapshotId: 'snap-0aaaaaaaaaaaaaaaa',
        })),
      };
    }
    if (command instanceof DIm) {
      const id = (command.input.ImageIds ?? [])[0];
      return {
        Images: [
          {
            ImageId: id,
            BlockDeviceMappings: DEVICES.map((DeviceName) => ({
              DeviceName,
              Ebs: { VolumeType: 'gp3', VolumeSize: 8, SnapshotId: 'snap-0aaaaaaaaaaaaaaaa' },
            })),
          },
        ],
      };
    }
    if (command instanceof MIA && command.input.BlockDeviceMappings !== undefined) {
      if (ec2.failModify > 0) {
        ec2.failModify--;
        throw Object.assign(new Error('Rate exceeded'), { name: 'RequestLimitExceeded' });
      }
      for (const m of command.input.BlockDeviceMappings) {
        const volume = ec2.at.get(m.DeviceName!);
        if (volume === undefined) continue;
        ec2.dot.set(volume, m.Ebs!.DeleteOnTermination!);
        if (m.Ebs!.DeleteOnTermination === true) {
          ec2.armed.push({ device: m.DeviceName!, volume, image: ec2.image });
        }
      }
    }
    return {};
  })
);

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => {
    const client = { send, config: { region: () => Promise.resolve('us-east-1') } };
    return { ec2: client, cloudControl: client };
  },
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { forgetDetectedInstanceVolumes } from '../../../src/provisioning/providers/ec2/instance-volume-identity.js';

type When = 'beforeRead' | 'duringPrompt' | 'beforeRetry';
interface Event {
  when: When;
  kind: 'swap' | 'enc' | 'root';
  device: (typeof DEVICES)[number];
}

function apply(event: Event): void {
  const volume = `vol-${event.kind === 'enc' ? 'enc' : ''}${++ec2.next}`;
  if (event.kind === 'root') {
    ec2.at.set('/dev/xvda', volume);
    ec2.image = OTHER_AMI;
  } else {
    ec2.at.set(event.device, volume);
  }
  ec2.dot.set(volume, false);
}

const DESIRED = {
  ImageId: AMI,
  // /dev/sdb first, size and type only: the shape #8452 withheld.
  BlockDeviceMappings: [
    { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 8, VolumeType: 'gp3', DeleteOnTermination: true } },
    { DeviceName: '/dev/xvda', Ebs: { VolumeSize: 8, VolumeType: 'gp3', DeleteOnTermination: true } },
  ],
};

describe('drift --revert arms only the volume the drift read found (property twin of arming-identity, go-to-k/cdkd#8463)', () => {
  beforeEach(() => {
    forgetDetectedInstanceVolumes();
  });

  it('ArmsOnlyDetected', async () => {
    let armedRuns = 0;
    let withheldRuns = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            when: fc.constantFrom<When>('beforeRead', 'duringPrompt', 'beforeRetry'),
            kind: fc.constantFrom<'swap' | 'enc' | 'root'>('swap', 'enc', 'root'),
            device: fc.constantFrom(...DEVICES),
          }),
          { maxLength: 3 }
        ),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        async (events, retry, reread, settleHands) => {
          forgetDetectedInstanceVolumes();
          ec2.image = AMI;
          ec2.next = 2;
          ec2.at = new Map([
            ['/dev/xvda', 'vol-1'],
            ['/dev/sdb', 'vol-2'],
          ]);
          ec2.dot = new Map([
            ['vol-1', false],
            ['vol-2', false],
          ]);
          ec2.armed = [];
          ec2.failModify = retry ? 1 : 0;
          const provider = new EC2Provider();
          const at = (when: When) => events.filter((e) => e.when === when).forEach(apply);

          at('beforeRead');
          const read = (await provider.readCurrentState('i-1', 'Inst', 'AWS::EC2::Instance', DESIRED)) as Record<string, unknown>;
          const detected = new Map(ec2.at);
          at('duringPrompt');
          // Another read of the instance in the same process after the prompt
          // (the revert's settle step re-reads an instance with unsettled
          // names): it must never vouch for a swapped volume.
          // With `settleHands`, update() is handed that re-read's mappings, as
          // the settle step substitutes an unsettled BlockDeviceMappings.
          let handed = read;
          if (reread) {
            const again = (await provider.readCurrentState('i-1', 'Inst', 'AWS::EC2::Instance', DESIRED)) as Record<string, unknown>;
            if (settleHands) handed = again;
          }
          const context = {
            desiredFromAwsReadback: true,
            changedProperties: new Set(['BlockDeviceMappings']),
            revertTemplateProperties: { BlockDeviceMappings: DESIRED.BlockDeviceMappings },
            revertRecordedImageId: AMI,
          } as never;
          const attempt = () => provider.update('Inst', 'i-1', 'AWS::EC2::Instance', DESIRED, handed, context);
          if (retry) {
            // The first write fails when one is sent (nothing is sent when
            // the plan withheld every flip); `withRetry` then re-runs update().
            await attempt().catch(() => undefined);
            at('beforeRetry');
          }
          const result = await attempt();

          for (const a of ec2.armed) {
            expect(a.volume, JSON.stringify({ events, retry, reread, settleHands })).toBe(detected.get(a.device));
            expect(a.image).toBe(AMI);
          }
          if (ec2.armed.length > 0) armedRuns++;
          if (result.withheld !== undefined) withheldRuns++;
        }
      ),
      { seed: SEED, numRuns: NUM_RUNS }
    );
    // Both outcomes are reached: arming on proof, withholding without it.
    expect(armedRuns).toBeGreaterThan(0);
    expect(withheldRuns).toBeGreaterThan(0);
  });
});
