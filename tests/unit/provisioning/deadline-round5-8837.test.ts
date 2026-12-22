import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#8837: the round-5 swaps and stops. A change whose first half
// went out finishes past the per-resource deadline, Ctrl-C puts back what a
// swap took off, and a stopped retry reports the refusal it was retrying. Each
// case runs the real function, under a real `withResourceDeadline` where the
// deadline is the subject.

const { ccSend, ec2Send, ddbSend, providerLogger } = vi.hoisted(() => ({
  ccSend: vi.fn(),
  ec2Send: vi.fn(),
  ddbSend: vi.fn(),
  providerLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  },
}));

vi.mock('../../../src/utils/aws-clients.js', () => {
  const config = { region: () => Promise.resolve('us-east-1') };
  return {
    getAwsClients: () => ({
      cloudControl: { send: ccSend, config },
      ec2: { send: ec2Send, config },
      dynamoDB: { send: ddbSend, config },
    }),
  };
});

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...providerLogger, child: () => providerLogger }),
}));

import {
  CreateResourceCommand,
  DeleteResourceCommand,
  GetResourceCommand,
  GetResourceRequestStatusCommand,
} from '@aws-sdk/client-cloudcontrol';
import {
  AttachLoadBalancerTargetGroupsCommand,
  DetachLoadBalancerTargetGroupsCommand,
} from '@aws-sdk/client-auto-scaling';
import {
  DescribeKinesisStreamingDestinationCommand,
  DisableKinesisStreamingDestinationCommand,
  EnableKinesisStreamingDestinationCommand,
} from '@aws-sdk/client-dynamodb';
import {
  AssociateSubnetCidrBlockCommand,
  DescribeSubnetsCommand,
  DescribeVpnGatewaysCommand,
  DisassociateSubnetCidrBlockCommand,
  ModifySubnetAttributeCommand,
} from '@aws-sdk/client-ec2';
import { DescribeClustersCommand, type ECSClient } from '@aws-sdk/client-ecs';
import {
  DeregisterTargetsCommand,
  ElasticLoadBalancingV2Client,
  RegisterTargetsCommand,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import {
  DescribeStreamSummaryCommand,
  EnableEnhancedMonitoringCommand,
  StartStreamEncryptionCommand,
  StopStreamEncryptionCommand,
  UpdateMaxRecordSizeCommand,
} from '@aws-sdk/client-kinesis';
import {
  DeregisterDBProxyTargetsCommand,
  RDSClient,
  RegisterDBProxyTargetsCommand,
  StartDBInstanceAutomatedBackupsReplicationCommand,
  StopDBInstanceAutomatedBackupsReplicationCommand,
} from '@aws-sdk/client-rds';
import { ChangeResourceRecordSetsCommand } from '@aws-sdk/client-route-53';
import {
  prepareClassicElbUpdate,
  type ClassicElbAttachments,
  type ClassicElbDetachInput,
  type ClassicElbPolicyClient,
} from '../../../src/provisioning/cloud-control/elb-classic-policy-detach.js';
import { runUpdateSteps } from '../../../src/provisioning/cloud-control/update-steps.js';
import { switchLakeFormationOffServiceLinkedRole } from '../../../src/provisioning/cloud-control/lakeformation-role-switch.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { ASGProvider } from '../../../src/provisioning/providers/asg-provider.js';
import { DynamoDBTableProvider } from '../../../src/provisioning/providers/dynamodb-table-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { sendWhenAttachmentsSettle } from '../../../src/provisioning/providers/ecs/cluster-attachments.js';
import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';
import { KinesisStreamProvider } from '../../../src/provisioning/providers/kinesis-provider.js';
import type { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import { applyBackupReplication } from '../../../src/provisioning/providers/rds/calls.js';
import { Route53Provider } from '../../../src/provisioning/providers/route53-provider.js';
import { RDSDBProxyTargetGroupProvider } from '../../../src/provisioning/providers/rds-dbproxy-targetgroup-provider.js';
import { createMaskedLogSinks } from '../../../src/provisioning/masked-retry-logger.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
  isInterruptedWaitError,
} from '../../../src/provisioning/interrupt-watch.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import {
  isResourceDeadlineStop,
  withResourceDeadline,
} from '../../../src/deployment/resource-deadline.js';

/** Run `work` under a deadline of `timeoutMs`, advancing fake time to the end. */
async function underDeadline<T>(
  timeoutMs: number,
  work: () => Promise<T>
): Promise<{ inner: Promise<T>; outer: Promise<T> }> {
  let inner!: Promise<T>;
  const outer = withResourceDeadline(
    () => {
      inner = work();
      return inner;
    },
    { warnAfterMs: 1, timeoutMs, onTimeout: () => new Error('deadline fired') }
  );
  const settled = Promise.allSettled([outer, inner]);
  await vi.advanceTimersByTimeAsync(3_600_000);
  await settled;
  return { inner, outer };
}

/** Run `work` with no deadline, advancing fake time to the end. */
async function unbounded<T>(work: () => Promise<T>): Promise<unknown> {
  const result = caught(work());
  await vi.advanceTimersByTimeAsync(3_600_000);
  return result;
}

const later = <T>(ms: number, value: () => T): Promise<T> =>
  new Promise((resolve, reject) =>
    setTimeout(() => {
      try {
        resolve(value());
      } catch (error) {
        reject(error as Error);
      }
    }, ms)
  );

const caught = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => 'resolved',
    (e: unknown) => e
  );

const sent = (
  mock: { mock: { calls: unknown[][] } },
  ctor: abstract new (...args: never[]) => object
) =>
  mock.mock.calls
    .map((c) => c[0] as { input: Record<string, unknown> })
    .filter((c) => c instanceof ctor);

/** An AWS refusal shaped as the SDK throws it. */
const refusal = (name: string, message: string): Error =>
  Object.assign(new Error(message), { name });

beforeEach(() => {
  providerLogger.child.mockReturnValue(providerLogger);
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Ctrl-C is delivered through the shared interrupt watch, owned by the command. */
function commandOwnsInterrupts(): void {
  beforeEach(() => {
    disarmInterruptWatchForTests();
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
  });
  afterEach(() => {
    disarmInterruptWatchForTests();
    delete interruptWatchTestSeam.commandOwnsInterrupts;
  });
}

describe('subnet IPv6 recovery detaches only its own association (#8837)', () => {
  it('refuses, sending nothing, when the live association is not the one it made', async () => {
    ec2Send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DescribeSubnetsCommand) {
        return {
          Subnets: [
            {
              SubnetId: 'subnet-1',
              EnableDns64: true,
              Ipv6CidrBlockAssociationSet: [
                {
                  AssociationId: 'a-foreign',
                  Ipv6CidrBlock: '2600:1f00:0:300::/64',
                  Ipv6CidrBlockState: { State: 'associated' },
                },
              ],
            },
          ],
        };
      }
      return {};
    });
    const error = await caught(
      new EC2Provider().updateSubnetIpv6CidrBlock(
        'Subnet',
        'subnet-1',
        'AWS::EC2::Subnet',
        '2600:1f00:0:100::/64',
        false,
        undefined,
        (id) => id === 'a-mine'
      )
    );
    expect(error).toBeInstanceOf(ProvisioningError);
    expect((error as Error).message).toContain('holds an IPv6 association this update did not make');
    expect(sent(ec2Send, DisassociateSubnetCidrBlockCommand)).toHaveLength(0);
    expect(sent(ec2Send, AssociateSubnetCidrBlockCommand)).toHaveLength(0);
    expect(sent(ec2Send, ModifySubnetAttributeCommand)).toHaveLength(0);
  });
});

describe('Classic ELB detach put back when the update is not sent (#8837)', () => {
  const sticky = (name: string) => ({
    PolicyName: name,
    PolicyType: 'LBCookieStickinessPolicyType',
    Attributes: [{ Name: 'CookieExpirationPeriod', Value: '90' }],
  });
  const proxy = (ports: string[]) => ({
    PolicyName: 'pp',
    PolicyType: 'ProxyProtocolPolicyType',
    Attributes: [{ Name: 'ProxyProtocol', Value: 'true' }],
    InstancePorts: ports,
  });
  const http = (names: string[]) => [
    { LoadBalancerPort: '80', InstancePort: '80', Protocol: 'HTTP', PolicyNames: names },
  ];
  const attachments = (
    backend: Record<string, string[]>,
    listener: Record<string, string[]>,
    stickiness: string[]
  ): ClassicElbAttachments => ({
    backend: new Map(Object.entries(backend)),
    listener: new Map(Object.entries(listener)),
    stickiness: new Set(stickiness),
  });
  const PROVIDER = { cloudControlClient: { config: { region: async () => 'us-east-1' } } };
  const input = (previous: Record<string, unknown>, desired: Record<string, unknown>) =>
    ({
      logicalId: 'Lb',
      physicalId: 'lb',
      resourceType: 'AWS::ElasticLoadBalancing::LoadBalancer',
      properties: desired,
      previousProperties: previous,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as ClassicElbDetachInput['log'],
    }) satisfies ClassicElbDetachInput;

  /** A recording client over `live`; `hooks` replace one call's behavior. */
  const fakeClient = (
    live: ClassicElbAttachments,
    hooks: Partial<Pick<ClassicElbPolicyClient, 'setBackend' | 'deletePolicy'>> = {}
  ) => {
    const calls: string[] = [];
    const client: ClassicElbPolicyClient = {
      describe: async () => {
        calls.push('describe');
        return live;
      },
      setBackend: async (n, port, names) => {
        calls.push(`setBackend ${port} [${names.join(',')}]`);
        await hooks.setBackend?.(n, port, names);
      },
      setListener: async (_n, port, names) => {
        calls.push(`setListener ${port} [${names.join(',')}]`);
      },
      deletePolicy: async (n, name) => {
        calls.push(`delete ${name}`);
        await hooks.deletePolicy?.(n, name);
      },
      referencePolicyAttributes: async () => undefined,
      destroy: () => undefined,
    };
    return { client, calls };
  };

  it('re-sets the detached listener policies when a write after the detach fails', async () => {
    const refused = refusal('AccessDenied', 'not allowed to delete the policy');
    const { client, calls } = fakeClient(attachments({}, { '80': ['stl'] }, ['stl']), {
      deletePolicy: async () => {
        throw refused;
      },
    });
    const error = await caught(
      prepareClassicElbUpdate(
        PROVIDER,
        input(
          { Policies: [sticky('stl')], Listeners: http(['stl']) },
          { Policies: [sticky('stl2')], Listeners: http(['stl2']) }
        ),
        async () => client
      )
    );
    expect(error).toBe(refused);
    // The failed delete took nothing away, so `stl` goes back on the listener.
    expect(calls).toEqual(['describe', 'setListener 80 []', 'delete stl', 'setListener 80 [stl]']);
  });

  describe('on Ctrl-C', () => {
    commandOwnsInterrupts();

    it('puts the detached policies back and never sends the update', async () => {
      const { client, calls } = fakeClient(attachments({ '80': ['pp'] }, { '80': [] }, []), {
        setBackend: async (_n, _port, names) => {
          if (names.length === 0) process.emit('SIGINT');
        },
      });
      const send = vi.fn(async () => undefined);
      const error = await unbounded(() =>
        runUpdateSteps(
          PROVIDER as unknown as CloudControlProvider,
          input({ Policies: [proxy(['80'])], Listeners: http([]) }, { Policies: [proxy([])], Listeners: http([]) }),
          send,
          async () => client
        )
      );
      expect(isInterruptedWaitError(error)).toBe(true);
      expect(send).not.toHaveBeenCalled();
      expect(calls).toEqual(['describe', 'setBackend 80 []', 'setBackend 80 [pp]']);
    });
  });
});

describe('Kinesis encryption key change stopped in the StopStreamEncryption (#8837)', () => {
  const props = (keyId: string, metrics: string[], size: number) => ({
    ShardCount: 1,
    RetentionPeriodHours: 24,
    StreamEncryption: { EncryptionType: 'KMS', KeyId: keyId },
    DesiredShardLevelMetrics: metrics,
    MaxRecordSizeInKiB: size,
  });

  it('starts the new key, then stops before any later forward write', async () => {
    const send = vi.fn(async (cmd: unknown) => {
      if (cmd instanceof StopStreamEncryptionCommand) return later(5_000, () => ({}));
      if (cmd instanceof DescribeStreamSummaryCommand) {
        return { StreamDescriptionSummary: { StreamStatus: 'ACTIVE', StreamARN: 'arn:stream' } };
      }
      return {};
    });
    const provider = new KinesisStreamProvider();
    (provider as unknown as Record<string, unknown>)['client'] = {
      send,
      config: { region: () => Promise.resolve('us-east-1') },
    };
    const { inner } = await underDeadline(1_000, () =>
      provider.update(
        'Stream',
        'stream',
        'AWS::Kinesis::Stream',
        props('key-b', ['IncomingBytes', 'OutgoingBytes'], 2048),
        props('key-a', ['IncomingBytes'], 1024)
      )
    );
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(sent(send, StartStreamEncryptionCommand).map((c) => c.input['KeyId'])).toEqual(['key-b']);
    // The start followed the ACTIVE wait after the stop.
    const order = send.mock.calls.map(([c]) => c);
    const start = order.findIndex((c) => c instanceof StartStreamEncryptionCommand);
    const stop = order.findIndex((c) => c instanceof StopStreamEncryptionCommand);
    expect(order.slice(stop + 1, start).some((c) => c instanceof DescribeStreamSummaryCommand)).toBe(true);
    expect(sent(send, UpdateMaxRecordSizeCommand)).toHaveLength(0);
    expect(sent(send, EnableEnhancedMonitoringCommand)).toHaveLength(0);
  });
});

describe('RDS automated backup replication stop answered past the deadline (#8837)', () => {
  const ARN = 'arn:aws:rds:us-east-1:123456789012:db:db';
  const run = async (start: { region: string; kmsKeyId: string | undefined }) => {
    const calls: Array<{ command: string; region: string | undefined }> = [];
    vi.spyOn(RDSClient.prototype, 'send').mockImplementation(async function (
      this: RDSClient,
      command: unknown
    ) {
      const region = await this.config.region();
      if (command instanceof StopDBInstanceAutomatedBackupsReplicationCommand) {
        calls.push({ command: 'stop', region });
        return later(200_000, () => ({}));
      }
      if (command instanceof StartDBInstanceAutomatedBackupsReplicationCommand) {
        calls.push({ command: `start ${command.input.KmsKeyId ?? ''}`.trim(), region });
      }
      return {};
    } as never);
    const self = {
      logger: providerLogger,
      sleep: (ms: number) => later(ms, () => undefined),
      describeDBInstance: async () => ({
        DBInstanceArn: ARN,
        DBInstanceStatus: 'available',
        DBInstanceAutomatedBackupsReplications: [
          { DBInstanceAutomatedBackupsArn: 'arn:aws:rds:us-west-2:123456789012:auto-backup:ab-1' },
        ],
      }),
      waitForInstanceAvailable: async () => undefined,
      waitForInstanceState: async () => undefined,
    } as unknown as RDSProvider;
    const { inner } = await underDeadline(100_000, () =>
      applyBackupReplication.call(self, 'Db', 'db', {
        stop: true,
        start: { ...start, retention: undefined },
      })
    );
    return { error: await caught(inner), calls };
  };

  it('same region, new key: the start is still sent', async () => {
    const { error, calls } = await run({ region: 'us-west-2', kmsKeyId: 'key-b' });
    expect(isResourceDeadlineStop(error)).toBe(true);
    expect(calls).toEqual([
      { command: 'stop', region: 'us-west-2' },
      { command: 'start key-b', region: 'us-west-2' },
    ]);
  });

  it('cross region: the start in the new region is still sent', async () => {
    const { error, calls } = await run({ region: 'eu-west-1', kmsKeyId: undefined });
    expect(isResourceDeadlineStop(error)).toBe(true);
    expect(calls).toEqual([
      { command: 'stop', region: 'us-west-2' },
      { command: 'start', region: 'eu-west-1' },
    ]);
  });
});

describe('Lake Formation role switch stopped in the deregistration wait (#8837)', () => {
  const ARN = 'arn:aws:s3:::bucket';
  const SLR =
    'arn:aws:iam::123456789012:role/aws-service-role/lakeformation.amazonaws.com/AWSServiceRoleForLakeFormationDataAccess';
  const OWN = 'arn:aws:iam::123456789012:role/own';

  it('still sends the re-registration with the own role', async () => {
    ccSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof GetResourceCommand) {
        return {
          ResourceDescription: { Properties: JSON.stringify({ ResourceArn: ARN, RoleArn: SLR }) },
        };
      }
      if (cmd instanceof DeleteResourceCommand) return { ProgressEvent: { RequestToken: 'del' } };
      if (cmd instanceof CreateResourceCommand) return { ProgressEvent: { RequestToken: 'create' } };
      if (cmd instanceof GetResourceRequestStatusCommand) {
        // The deregistration settles past the deadline.
        const answer = () => ({ ProgressEvent: { OperationStatus: 'SUCCESS' } });
        return cmd.input.RequestToken === 'del' ? later(5_000, answer) : answer();
      }
      return {};
    });
    const { inner } = await underDeadline(1_000, () =>
      switchLakeFormationOffServiceLinkedRole(new CloudControlProvider(), {
        logicalId: 'Lf',
        physicalId: ARN,
        resourceType: 'AWS::LakeFormation::Resource',
        properties: { ResourceArn: ARN, UseServiceLinkedRole: false, RoleArn: OWN },
        previousProperties: { ResourceArn: ARN, UseServiceLinkedRole: true },
        log: providerLogger,
      })
    );
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(sent(ccSend, DeleteResourceCommand)).toHaveLength(1);
    const desired = sent(ccSend, CreateResourceCommand).map(
      (c) => JSON.parse(c.input['DesiredState'] as string) as Record<string, unknown>
    );
    expect(desired).toEqual([{ ResourceArn: ARN, UseServiceLinkedRole: false, RoleArn: OWN }]);
  });
});

describe('Route 53 record set delete retries past the deadline (#8837)', () => {
  const PROPS = {
    HostedZoneId: 'Z1',
    Name: 'www.example.com.',
    Type: 'A',
    TTL: '300',
    ResourceRecords: ['192.0.2.1'],
  };
  const provider = (send: ReturnType<typeof vi.fn>) => {
    const p = new Route53Provider();
    const loose = p as unknown as Record<string, unknown>;
    loose['getClient'] = () => ({ send, config: { region: async () => 'us-east-1' } });
    return p;
  };
  const deleteRecord = (p: Route53Provider) =>
    p.deleteRecordSet('Rec', 'Z1|www.example.com.|A', 'AWS::Route53::RecordSet', PROPS);

  it('accelerated-recovery wait: reports the mutation refusal and resends nothing', async () => {
    const refused = refusal('InvalidChangeBatch', 'HostedZone Z1 is marked disabled for mutation');
    const send = vi.fn(async (_cmd: unknown) => {
      throw refused;
    });
    const p = provider(send);
    // The zone settles past the deadline.
    (p as unknown as Record<string, unknown>)['waitForAcceleratedRecoveryMutable'] = () =>
      later(5_000, () => undefined);
    const { inner } = await underDeadline(1_000, () => deleteRecord(p));
    const error = (await caught(inner)) as Error;
    expect(error.message).toContain('is marked disabled for mutation');
    expect(error === refused || error.cause === refused).toBe(true);
    expect(sent(send, ChangeResourceRecordSetsCommand)).toHaveLength(1);
  });

  it('live-record lookup: reports the values-mismatch refusal and deletes nothing more', async () => {
    const refused = refusal(
      'InvalidChangeBatch',
      'Tried to delete resource record set but the values provided do not match the current values'
    );
    const send = vi.fn(async (_cmd: unknown) => {
      throw refused;
    });
    const p = provider(send);
    // The live record is read back past the deadline.
    (p as unknown as Record<string, unknown>)['findLiveRecordSet'] = () =>
      later(5_000, () => ({
        Name: 'www.example.com.',
        Type: 'A',
        TTL: 60,
        ResourceRecords: [{ Value: '192.0.2.9' }],
      }));
    const { inner } = await underDeadline(1_000, () => deleteRecord(p));
    const error = (await caught(inner)) as Error;
    expect(error.message).toContain('values provided do not match the current values');
    expect(error === refused || error.cause === refused).toBe(true);
    expect(sent(send, ChangeResourceRecordSetsCommand)).toHaveLength(1);
  });
});

describe('ECS cluster write stopped while its attachments update (#8837)', () => {
  it('reports the busy refusal it was waiting out, not the stop', async () => {
    const busy = refusal('UpdateInProgressException', 'Cluster attachments must be in UPDATE_COMPLETE');
    const send = vi.fn(async (cmd: unknown) => {
      if (cmd instanceof DescribeClustersCommand) {
        return { clusters: [{ clusterName: 'c', attachmentsStatus: 'UPDATE_IN_PROGRESS' }] };
      }
      return {};
    });
    const write = vi.fn(async () => {
      throw busy;
    });
    const { inner } = await underDeadline(5_000, () =>
      sendWhenAttachmentsSettle(
        { send } as unknown as ECSClient,
        'Cluster',
        'c',
        createMaskedLogSinks(providerLogger, undefined),
        write
      )
    );
    const error = await caught(inner);
    expect(error).toBe(busy);
    expect(isResourceDeadlineStop(error)).toBe(false);
    expect(write).toHaveBeenCalledTimes(1);
  });
});

describe('VPN gateway attachment wait on Ctrl-C (#8837)', () => {
  commandOwnsInterrupts();

  it('ends promptly with an interrupt', async () => {
    let polls = 0;
    ec2Send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DescribeVpnGatewaysCommand) {
        if (++polls === 1) process.emit('SIGINT');
        return { VpnGateways: [{ VpnGatewayId: 'vgw-1', VpcAttachments: [{ VpcId: 'vpc-1', State: 'attaching' }] }] };
      }
      return {};
    });
    const error = await unbounded(() =>
      new EC2Provider().waitForVpnGatewayAttachment('vgw-1', 'vpc-1', 'attached', 'Attach')
    );
    expect(isInterruptedWaitError(error)).toBe(true);
    // The 10-minute cap would take dozens of polls.
    expect(polls).toBeLessThanOrEqual(2);
  });
});

describe('DynamoDB Kinesis destination disable answered past the deadline (#8837)', () => {
  const OLD = 'arn:aws:kinesis:us-east-1:123456789012:stream/old';
  const NEW = 'arn:aws:kinesis:us-east-1:123456789012:stream/new';
  const answer = (cmd: unknown, enabled: () => boolean) => {
    if (cmd instanceof DisableKinesisStreamingDestinationCommand) return later(5_000, () => ({}));
    if (cmd instanceof DescribeKinesisStreamingDestinationCommand) {
      return {
        KinesisDataStreamDestinations: enabled() ? [{ StreamArn: NEW, DestinationStatus: 'ACTIVE' }] : [],
      };
    }
    return {};
  };

  it('a stream change still enables the new stream', async () => {
    let enabled = false;
    ddbSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof EnableKinesisStreamingDestinationCommand) enabled = true;
      return answer(cmd, () => enabled);
    });
    const { inner } = await underDeadline(1_000, () =>
      new DynamoDBTableProvider().applyKinesisStreamingDestination(
        't',
        { StreamArn: NEW },
        { StreamArn: OLD },
        (text) => text
      )
    );
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(sent(ddbSend, DisableKinesisStreamingDestinationCommand)).toHaveLength(1);
    expect(sent(ddbSend, EnableKinesisStreamingDestinationCommand).map((c) => c.input['StreamArn'])).toEqual([
      NEW,
    ]);
  });

  it('a removal enables nothing', async () => {
    ddbSend.mockImplementation(async (cmd: unknown) => answer(cmd, () => false));
    const { inner } = await underDeadline(1_000, () =>
      new DynamoDBTableProvider().applyKinesisStreamingDestination(
        't',
        undefined,
        { StreamArn: OLD },
        (text) => text
      )
    );
    await caught(inner);
    expect(sent(ddbSend, DisableKinesisStreamingDestinationCommand)).toHaveLength(1);
    expect(sent(ddbSend, EnableKinesisStreamingDestinationCommand)).toHaveLength(0);
  });
});

describe('AutoScalingGroup target group detach answered past the deadline (#8837)', () => {
  const update = (send: ReturnType<typeof vi.fn>) => {
    const provider = new ASGProvider();
    const loose = provider as unknown as Record<string, unknown>;
    loose['getClient'] = () => ({ send });
    loose['waitForTargetGroupArnsConvergence'] = async () => undefined;
    return provider.applyTargetGroupArnsDiff('asg', ['tg-new'], ['tg-old']);
  };

  it('still attaches the added target group', async () => {
    const send = vi.fn(async (cmd: unknown) =>
      cmd instanceof DetachLoadBalancerTargetGroupsCommand ? later(5_000, () => ({})) : {}
    );
    const { inner } = await underDeadline(1_000, () => update(send));
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(sent(send, AttachLoadBalancerTargetGroupsCommand).map((c) => c.input['TargetGroupARNs'])).toEqual([
      ['tg-new'],
    ]);
  });

  it("keeps the attach's refusal", async () => {
    const refused = refusal('ValidationError', 'target group not found');
    const send = vi.fn(async (cmd: unknown) => {
      if (cmd instanceof DetachLoadBalancerTargetGroupsCommand) return later(5_000, () => ({}));
      if (cmd instanceof AttachLoadBalancerTargetGroupsCommand) throw refused;
      return {};
    });
    const { inner } = await underDeadline(1_000, () => update(send));
    expect(await caught(inner)).toBe(refused);
  });
});

describe('QUIC target re-registration on Ctrl-C (#8837)', () => {
  commandOwnsInterrupts();

  it('registers the deregistered targets again and rethrows the interrupt', async () => {
    const send = vi
      .spyOn(ElasticLoadBalancingV2Client.prototype, 'send')
      .mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof DeregisterTargetsCommand) process.emit('SIGINT');
        return {};
      });
    const props = (quic: string) => ({
      Protocol: 'QUIC',
      Port: 443,
      VpcId: 'vpc-1',
      TargetType: 'instance',
      Targets: [{ Id: 'i-1', Port: 443, QuicServerId: quic }],
    });
    const error = await unbounded(() =>
      new ELBv2Provider().update(
        'Tg',
        'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/t/1',
        'AWS::ElasticLoadBalancingV2::TargetGroup',
        props('0xfedcba9876543210'),
        props('0x0123456789abcdef')
      )
    );
    expect(isInterruptedWaitError(error)).toBe(true);
    expect(sent(send, DeregisterTargetsCommand)).toHaveLength(1);
    // Only the put-back: the new QuicServerId was never registered.
    expect(sent(send, RegisterTargetsCommand).map((c) => c.input['Targets'])).toEqual([
      [{ Id: 'i-1', Port: 443, QuicServerId: '0x0123456789abcdef' }],
    ]);
  });
});

describe('DB proxy target change under --resource-timeout (#8837)', () => {
  // The proxy has no target between the deregister and the register: once
  // the deregister went out, the register still goes out (runSwap).
  it('registers the new target past the deadline once the old one was deregistered', async () => {
    const send = vi
      .spyOn(RDSClient.prototype, 'send')
      .mockImplementation(async (cmd: unknown) =>
        cmd instanceof DeregisterDBProxyTargetsCommand ? later(5_000, () => ({})) : {}
      );
    const provider = new RDSDBProxyTargetGroupProvider();
    const { inner } = await underDeadline(1_000, () =>
      provider.update(
        'TG',
        'arn:aws:rds:us-east-1:111111111111:target-group:prx-tg-1',
        'AWS::RDS::DBProxyTargetGroup',
        { DBProxyName: 'Proxy', TargetGroupName: 'default', DBClusterIdentifiers: ['c2'] },
        { DBProxyName: 'Proxy', TargetGroupName: 'default', DBClusterIdentifiers: ['c1'] }
      )
    );
    expect(await caught(inner)).toBeInstanceOf(Error);
    expect(sent(send, DeregisterDBProxyTargetsCommand)).toHaveLength(1);
    expect(sent(send, RegisterDBProxyTargetsCommand).map((c) => c.input['DBClusterIdentifiers'])).toEqual([
      ['c2'],
    ]);
  });
});
