/**
 * go-to-k/cdkd#8477 through the real `cdkd drift --revert` with the real Cloud
 * Control provider: the drift read (`GetResource`) records the volume at each
 * device, that record reaches the update gate through every transform the
 * revert applies to the read, and a root swapped while the prompt waits is
 * not armed (its flag is left out of the list, reported as withheld). The inner
 * Cloud Control update is stubbed: the bag it is handed is what reaches AWS.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { DescribeInstancesCommand } from '@aws-sdk/client-ec2';
import { GetResourceCommand } from '@aws-sdk/client-cloudcontrol';
import type { StackState } from '../../../src/types/state.js';

const logLines = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const push =
    (level: string) =>
    (...args: unknown[]): void => {
      logLines.push(`${level} ${args.map(String).join(' ')}`);
    };
  const make = (): Record<string, unknown> => ({
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: vi.fn(),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    child: () => make(),
  });
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => make() };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

const ccSend = vi.hoisted(() => vi.fn());
const ec2Send = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => {
  const region = { region: () => Promise.resolve('us-east-1') };
  return {
    AwsClients: vi.fn(() => ({
      get s3() {
        return {};
      },
      destroy: vi.fn(),
    })),
    setAwsClients: vi.fn(),
    runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
    getAwsClients: () => ({
      cloudControl: { send: ccSend, config: region },
      ec2: { send: ec2Send, config: region },
      secretsManager: { send: vi.fn() },
    }),
  };
});

const stateStore = vi.hoisted(() => ({ current: undefined as StackState | undefined }));
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: vi.fn(async () =>
      stateStore.current ? { state: structuredClone(stateStore.current), etag: '"e"' } : null
    ),
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: vi.fn(async (_stack: string, _region: string, state: StackState) => {
      stateStore.current = structuredClone(state);
      return '"e2"';
    }),
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const holder = vi.hoisted(() => ({ provider: undefined as unknown }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => holder.provider,
    getProviderFor: () => ({ provider: holder.provider, provisionedBy: 'cc-api' }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
// The committed snapshots stand in for DescribeType.
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
    tryGetLiveTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  cachedCreateOnlyPropertyPaths: vi.fn(() => Promise.resolve([['ImageId']])),
  getCreateOnlyPropertyPaths: vi.fn(async () => [['ImageId']]),
}));
// The post-revert verification, with no wait between its re-reads.
vi.mock('../../../src/cli/commands/drift/revert-verify.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/commands/drift/revert-verify.js')>();
  return {
    ...actual,
    verifyRevertedStack: (...args: Parameters<typeof actual.verifyRevertedStack>) =>
      actual.verifyRevertedStack(args[0], args[1], args[2], args[3], args[4], [0], async () => {}),
  };
});
const innerUpdate = vi.hoisted(() => vi.fn());
vi.mock('../../../src/provisioning/cloud-control/update.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  applyUpdateInIdLogScope: innerUpdate,
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { forgetDetectedInstanceVolumes } from '../../../src/provisioning/providers/ec2/instance-volume-identity.js';

const TYPE = 'AWS::EC2::Instance';
const AMI = 'ami-0123456789abcdef0';

const TEMPLATE = {
  ImageId: AMI,
  InstanceType: 't4g.nano',
  BlockDeviceMappings: [
    { DeviceName: '/dev/xvda', Ebs: { VolumeSize: 8, VolumeType: 'gp3', DeleteOnTermination: true } },
    { DeviceName: '/dev/sdb', Ebs: { VolumeSize: 1, VolumeType: 'gp3', DeleteOnTermination: false } },
  ],
};

/** Cloud Control's model (measured shape: its own device order, `Volumes`). */
function ccModel(rootFlag: boolean): Record<string, unknown> {
  return {
    InstanceId: 'i-1',
    ImageId: AMI,
    InstanceType: 't4g.nano',
    BlockDeviceMappings: [
      {
        DeviceName: '/dev/sdb',
        Ebs: { SnapshotId: '', VolumeType: 'gp3', Encrypted: false, Throughput: 125, Iops: 3000, VolumeSize: 1, DeleteOnTermination: false },
      },
      {
        DeviceName: '/dev/xvda',
        Ebs: { SnapshotId: 'snap-0aaaaaaaaaaaaaaaa', VolumeType: 'gp3', Encrypted: false, Throughput: 125, Iops: 3000, VolumeSize: 8, DeleteOnTermination: rootFlag },
      },
    ],
    Volumes: [
      { VolumeId: 'vol-data', Device: '/dev/sdb' },
      { VolumeId: 'vol-root', Device: '/dev/xvda' },
    ],
  };
}

let liveRoot: string;
/** EC2's root flag (`undefined`: DescribeInstances reports none). */
let liveRootFlag: boolean | undefined;

let exitSpy: ReturnType<typeof vi.spyOn>;
async function runRevert(): Promise<void> {
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--revert', '--yes'], { from: 'user' });
  } catch {
    // The command exits through the stubbed `process.exit`.
  } finally {
    process.stdout.write = original;
  }
}

function sentRootFlag(): unknown {
  const bdm = (innerUpdate.mock.calls[0]![3] as { BlockDeviceMappings: Array<Record<string, unknown>> })
    .BlockDeviceMappings;
  const root = bdm.find((m) => m['DeviceName'] === '/dev/xvda')!;
  return (root['Ebs'] as Record<string, unknown>)['DeleteOnTermination'];
}

describe('cdkd drift --revert of a Cloud Control instance arms only the volume the drift read found (go-to-k/cdkd#8477)', () => {
  beforeEach(() => {
    logLines.length = 0;
    forgetDetectedInstanceVolumes();
    ccSend.mockReset();
    ec2Send.mockReset();
    innerUpdate.mockReset();
    innerUpdate.mockImplementation(async (_l: string, physicalId: string) => ({ physicalId, wasReplaced: false }));
    liveRoot = 'vol-root';
    liveRootFlag = undefined;
    // Out of band, the root's flag was cleared: every read shows it false.
    ccSend.mockImplementation(async (command: unknown) =>
      command instanceof GetResourceCommand
        ? { ResourceDescription: { Identifier: 'i-1', Properties: JSON.stringify(ccModel(false)) } }
        : {}
    );
    ec2Send.mockImplementation(async (command: unknown) =>
      command instanceof DescribeInstancesCommand
        ? {
            Reservations: [
              {
                Instances: [
                  {
                    InstanceId: 'i-1',
                    ImageId: AMI,
                    BlockDeviceMappings: [
                      { DeviceName: '/dev/xvda', Ebs: { VolumeId: liveRoot, DeleteOnTermination: liveRootFlag } },
                      { DeviceName: '/dev/sdb', Ebs: { VolumeId: 'vol-data' } },
                    ],
                  },
                ],
              },
            ],
          }
        : {}
    );
    stateStore.current = {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: {
        Server: {
          physicalId: 'i-1',
          resourceType: TYPE,
          provisionedBy: 'cc-api',
          properties: structuredClone(TEMPLATE),
          observedProperties: ccModel(true),
        },
      },
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    holder.provider = new CloudControlProvider();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });
  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('sets the root back to true on the volume the drift read found', async () => {
    await runRevert();
    expect(innerUpdate).toHaveBeenCalledTimes(1);
    expect(sentRootFlag()).toBe(true);
    expect(logLines.join('\n')).not.toContain('was not set to true');
  });

  it('verifies the reverted root through EC2, not the lagging Cloud Control read', async () => {
    // EC2 holds the out-of-band false until the update, then the reverted
    // true; Cloud Control's GetResource keeps reading false (it lags minutes).
    liveRootFlag = false;
    innerUpdate.mockImplementation(async (_l: string, physicalId: string) => {
      liveRootFlag = true;
      return { physicalId, wasReplaced: false };
    });
    await runRevert();
    expect(sentRootFlag()).toBe(true);
    const log = logLines.join('\n');
    expect(log).not.toContain('not applied by AWS');
    expect(log).toContain('reverted.');
  });

  it('sends no true flag when the root now holds another volume, and reports it withheld', async () => {
    liveRoot = 'vol-new';
    await runRevert();
    expect(innerUpdate).toHaveBeenCalledTimes(1);
    // The list goes out with no flag on the unproven root, and /dev/sdb's
    // declared false: the handler writes no true.
    expect(sentRootFlag()).toBeUndefined();
    const log = logLines.join('\n');
    expect(log).toContain('/dev/xvda now holds vol-new, not vol-root');
    expect(log).toContain('not reverted — cdkd withheld it');
  });
});
