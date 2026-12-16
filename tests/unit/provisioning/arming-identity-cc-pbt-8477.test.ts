/**
 * Property twin of `specs/tla/arming-identity` on the Cloud Control route
 * (`ArmsOnlyDetected`, `Route = "cc"`, go-to-k/cdkd#8477): `cdkd drift
 * --revert` of a Cloud Control routed `AWS::EC2::Instance` against a fake
 * handler that does what the measured one does: an update whose list differs
 * from the read's writes EVERY listed device's `DeleteOnTermination`, arming
 * whatever volume is attached at a device listed `true` when it runs, changed
 * or not. Volumes are swapped, and the root replaced from another AMI, out of
 * band before the drift read, while the prompt waits, and between a failed
 * update and its retry. Whatever the schedule and whichever devices the
 * revert flips, a volume is armed only if it is the one the drift read found
 * at that device, on the recorded image. The window between the re-read and
 * the handler's write is the model's `Window` assumption and is not driven.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8477);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 120);
const AMI = 'ami-0123456789abcdef0';
const OTHER_AMI = 'ami-0fedcba9876543210';
const DEVICES = ['/dev/xvda', '/dev/sdb'] as const;

/** The fake instance and the fake Cloud Control handler's writes. */
const aws = vi.hoisted(() => ({
  image: '',
  at: new Map<string, string>(),
  dot: new Map<string, boolean>(),
  next: 0,
  failUpdate: 0,
  armed: [] as Array<{ device: string; volume: string; image: string }>,
}));

type Bag = Record<string, unknown>;

/** `GetResource`'s model of the fake instance (measured shape). */
const ccModel = vi.hoisted(() => (): Record<string, unknown> => ({
  InstanceId: 'i-1',
  ImageId: aws.image,
  BlockDeviceMappings: [...aws.at].map(([DeviceName, v]) => ({
    DeviceName,
    Ebs: { VolumeType: 'gp3', VolumeSize: 8, DeleteOnTermination: aws.dot.get(v) ?? false },
  })),
  Volumes: [...aws.at].map(([Device, VolumeId]) => ({ Device, VolumeId })),
}));

const ccSend = vi.hoisted(() =>
  vi.fn(async (command: unknown) => {
    const { GetResourceCommand } = await import('@aws-sdk/client-cloudcontrol');
    if (command instanceof GetResourceCommand) {
      return { ResourceDescription: { Properties: JSON.stringify(ccModel()) } };
    }
    return {};
  })
);
const ec2Send = vi.hoisted(() =>
  vi.fn(async (command: unknown) => {
    const { DescribeInstancesCommand } = await import('@aws-sdk/client-ec2');
    if (!(command instanceof DescribeInstancesCommand)) return {};
    return {
      Reservations: [
        {
          Instances: [
            {
              InstanceId: 'i-1',
              ImageId: aws.image,
              BlockDeviceMappings: [...aws.at].map(([DeviceName, VolumeId]) => ({ DeviceName, Ebs: { VolumeId } })),
            },
          ],
        },
      ],
    };
  })
);

/**
 * The update pipeline and the handler: any change re-sends the list whole
 * (its write-only members), and the handler writes every listed device's
 * boolean flag when that list differs from its own read of the instance.
 */
const innerUpdate = vi.hoisted(() =>
  vi.fn(async (_l: string, physicalId: string, _t: string, properties: Bag, previous: Bag) => {
    const { isDeepStrictEqual } = await import('node:util');
    if (isDeepStrictEqual(properties, previous)) return { physicalId, wasReplaced: false };
    if (aws.failUpdate > 0) {
      aws.failUpdate--;
      throw Object.assign(new Error('Throttling'), { name: 'ThrottlingException' });
    }
    const list = properties['BlockDeviceMappings'] as Bag[];
    if (!isDeepStrictEqual(list, ccModel()['BlockDeviceMappings'])) {
      for (const m of list) {
        const flag = (m['Ebs'] as Bag | undefined)?.['DeleteOnTermination'];
        const volume = aws.at.get(m['DeviceName'] as string);
        if (volume === undefined || typeof flag !== 'boolean') continue;
        aws.dot.set(volume, flag);
        if (flag) aws.armed.push({ device: m['DeviceName'] as string, volume, image: aws.image });
      }
    }
    return { physicalId, wasReplaced: false };
  })
);

vi.mock('../../../src/utils/aws-clients.js', () => {
  const region = { region: () => Promise.resolve('us-east-1') };
  return {
    getAwsClients: () => ({
      cloudControl: { send: ccSend, config: region },
      ec2: { send: ec2Send, config: region },
    }),
  };
});
vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...child, child: () => child }) };
});
vi.mock('../../../src/provisioning/cloud-control/update.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  applyUpdateInIdLogScope: innerUpdate,
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { forgetDetectedInstanceVolumes } from '../../../src/provisioning/providers/ec2/instance-volume-identity.js';

type When = 'beforeRead' | 'duringPrompt' | 'beforeRetry';
interface Event {
  when: When;
  kind: 'swap' | 'root';
  device: (typeof DEVICES)[number];
}

function apply(event: Event): void {
  const volume = `vol-${++aws.next}`;
  aws.at.set(event.kind === 'root' ? '/dev/xvda' : event.device, volume);
  if (event.kind === 'root') aws.image = OTHER_AMI;
  aws.dot.set(volume, false);
}

describe('Cloud Control drift --revert arms only the volume the drift read found (property twin of arming-identity, go-to-k/cdkd#8477)', () => {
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
            kind: fc.constantFrom<'swap' | 'root'>('swap', 'root'),
            device: fc.constantFrom(...DEVICES),
          }),
          { maxLength: 3 }
        ),
        // The live flags before the read, and the flags the revert sends.
        fc.tuple(fc.boolean(), fc.boolean()),
        fc.tuple(fc.boolean(), fc.boolean()),
        fc.boolean(),
        fc.boolean(),
        async (events, liveFlags, sentFlags, retry, otherKey) => {
          forgetDetectedInstanceVolumes();
          aws.image = AMI;
          aws.next = 2;
          aws.at = new Map([
            ['/dev/xvda', 'vol-1'],
            ['/dev/sdb', 'vol-2'],
          ]);
          aws.dot = new Map([
            ['vol-1', liveFlags[0]],
            ['vol-2', liveFlags[1]],
          ]);
          aws.armed = [];
          aws.failUpdate = retry ? 1 : 0;
          const provider = new CloudControlProvider();
          const at = (when: When) => events.filter((e) => e.when === when).forEach(apply);

          at('beforeRead');
          const read = (await provider.readCurrentState('i-1', 'Inst', 'AWS::EC2::Instance')) as Bag;
          const detected = new Map(aws.at);
          at('duringPrompt');
          const desired = {
            ...read,
            // Another reverted key: the list then goes out even when unchanged.
            ...(otherKey && { InstanceType: 't3.small' }),
            BlockDeviceMappings: (read['BlockDeviceMappings'] as Bag[]).map((m) => ({
              ...m,
              Ebs: {
                ...(m['Ebs'] as Bag),
                DeleteOnTermination: sentFlags[m['DeviceName'] === '/dev/xvda' ? 0 : 1],
              },
            })),
          };
          const context = { desiredFromAwsReadback: true, revertRecordedImageId: AMI } as never;
          const attempt = () => provider.update('Inst', 'i-1', 'AWS::EC2::Instance', desired, read, context);
          if (retry) {
            await attempt().catch(() => undefined);
            at('beforeRetry');
          }
          const result = await attempt();

          for (const a of aws.armed) {
            expect(a.volume, JSON.stringify({ events, liveFlags, sentFlags, retry, otherKey })).toBe(detected.get(a.device));
            expect(a.image).toBe(AMI);
          }
          if (aws.armed.length > 0) armedRuns++;
          if (result.withheld !== undefined) withheldRuns++;
        }
      ),
      { seed: SEED, numRuns: NUM_RUNS }
    );
    expect(armedRuns).toBeGreaterThan(0);
    expect(withheldRuns).toBeGreaterThan(0);
  });
});
