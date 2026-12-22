import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#8837: a write that restores something the same operation
// changed still goes out after `--resource-timeout`. Each case runs the real
// function under a real `withResourceDeadline`.

const { ccSend, ec2Send, providerLogger } = vi.hoisted(() => ({
  ccSend: vi.fn(),
  ec2Send: vi.fn(),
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
      dynamoDB: { send: vi.fn(), config },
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
  UpdateResourceCommand,
} from '@aws-sdk/client-cloudcontrol';
import { DescribeTableCommand, UpdateTableCommand } from '@aws-sdk/client-dynamodb';
import {
  AttachVpnGatewayCommand,
  DescribeVpnGatewaysCommand,
  DetachVpnGatewayCommand,
} from '@aws-sdk/client-ec2';
import {
  DeregisterTargetsCommand,
  ElasticLoadBalancingV2Client,
  RegisterTargetsCommand,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import {
  GetTriggerCommand,
  GlueClient,
  StartTriggerCommand,
  StopTriggerCommand,
  UpdateTriggerCommand,
} from '@aws-sdk/client-glue';
import {
  DescribeStreamSummaryCommand,
  IncreaseStreamRetentionPeriodCommand,
  StartStreamEncryptionCommand,
  StopStreamEncryptionCommand,
} from '@aws-sdk/client-kinesis';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { switchLakeFormationOffServiceLinkedRole } from '../../../src/provisioning/cloud-control/lakeformation-role-switch.js';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';
import { GlueTriggerProvider } from '../../../src/provisioning/providers/glue-provider.js';
import { KinesisStreamProvider } from '../../../src/provisioning/providers/kinesis-provider.js';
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

describe('Kinesis encryption key change under --resource-timeout (#8837)', () => {
  const encrypted = (keyId: string, retention: number) => ({
    ShardCount: 1,
    RetentionPeriodHours: retention,
    StreamEncryption: { EncryptionType: 'KMS', KeyId: keyId },
  });
  const update = (send: ReturnType<typeof vi.fn>, newRetention: number): Promise<unknown> => {
    const provider = new KinesisStreamProvider();
    (provider as unknown as Record<string, unknown>)['client'] = {
      send,
      config: { region: () => Promise.resolve('us-east-1') },
    };
    return provider.update(
      'Stream',
      'stream',
      'AWS::Kinesis::Stream',
      encrypted('new-key', newRetention),
      encrypted('old-key', 24)
    );
  };
  const summary = (status: string) => ({
    StreamDescriptionSummary: { StreamStatus: status, StreamARN: 'arn:stream' },
  });

  it('starts the new key after a deadline in the wait that follows the stop', async () => {
    let polls = 0;
    const send = vi.fn(async (cmd: unknown) => {
      // Five UPDATING polls, 2 s apart, cross the 5 s deadline.
      if (cmd instanceof DescribeStreamSummaryCommand) {
        return summary(++polls <= 5 ? 'UPDATING' : 'ACTIVE');
      }
      return {};
    });
    const { inner, outer } = await underDeadline(5_000, () => update(send, 24));
    await expect(outer).rejects.toThrow('deadline fired');
    // The old code stopped in that wait: the stream was left unencrypted.
    await caught(inner);
    expect(sent(send, StopStreamEncryptionCommand)).toHaveLength(1);
    expect(sent(send, StartStreamEncryptionCommand).map((c) => c.input)).toEqual([
      { StreamName: 'stream', EncryptionType: 'KMS', KeyId: 'new-key' },
    ]);
  });

  it('sends neither write when the deadline fired before the encryption step', async () => {
    const send = vi.fn(async (cmd: unknown) => {
      if (cmd instanceof IncreaseStreamRetentionPeriodCommand) return later(5_000, () => ({}));
      if (cmd instanceof DescribeStreamSummaryCommand) return summary('ACTIVE');
      return {};
    });
    const { inner } = await underDeadline(1_000, () => update(send, 48));
    const error = await caught(inner);
    // The old code stopped the old key past the deadline.
    expect(sent(send, IncreaseStreamRetentionPeriodCommand)).toHaveLength(1);
    expect(sent(send, StopStreamEncryptionCommand)).toHaveLength(0);
    expect(sent(send, StartStreamEncryptionCommand)).toHaveLength(0);
    expect(isResourceDeadlineStop(error)).toBe(true);
  });
});

describe('VPN gateway swap under --resource-timeout (#8837)', () => {
  it('detaches the new gateway and re-attaches the old one after a stop mid-swap', async () => {
    const attached: Record<string, string> = { 'vgw-old': 'attached', 'vgw-new': 'detached' };
    ec2Send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DetachVpnGatewayCommand) {
        attached[cmd.input.VpnGatewayId!] = 'detached';
      } else if (cmd instanceof AttachVpnGatewayCommand) {
        const id = cmd.input.VpnGatewayId!;
        // The new gateway never leaves `attaching`, so its wait is stopped.
        attached[id] = id === 'vgw-new' ? 'attaching' : 'attached';
      } else if (cmd instanceof DescribeVpnGatewaysCommand) {
        const id = cmd.input.VpnGatewayIds![0]!;
        return {
          VpnGateways: [
            { VpnGatewayId: id, VpcAttachments: [{ VpcId: 'vpc-1', State: attached[id] }] },
          ],
        };
      }
      return {};
    });
    const { inner } = await underDeadline(5_000, () =>
      new EC2Provider().updateVpcGatewayAttachment(
        'Attach',
        'vgw-old|vpc-1',
        'AWS::EC2::VPCGatewayAttachment',
        { VpcId: 'vpc-1', VpnGatewayId: 'vgw-new' },
        { VpcId: 'vpc-1', VpnGatewayId: 'vgw-old' }
      )
    );
    expect(await caught(inner)).toBeInstanceOf(Error);
    // The old code's recovery stopped before detaching the new gateway, so the
    // VPC kept it.
    expect(sent(ec2Send, DetachVpnGatewayCommand).map((c) => c.input['VpnGatewayId'])).toEqual([
      'vgw-old',
      'vgw-new',
    ]);
    expect(sent(ec2Send, AttachVpnGatewayCommand).map((c) => c.input)).toEqual([
      { VpcId: 'vpc-1', VpnGatewayId: 'vgw-new' },
      { VpcId: 'vpc-1', VpnGatewayId: 'vgw-old' },
    ]);
    expect(attached).toEqual({ 'vgw-old': 'attached', 'vgw-new': 'detached' });
  });
});

describe('Lake Formation role switch under --resource-timeout (#8837)', () => {
  const ARN = 'arn:aws:s3:::bucket';
  const SLR =
    'arn:aws:iam::123456789012:role/aws-service-role/lakeformation.amazonaws.com/AWSServiceRoleForLakeFormationDataAccess';
  const OWN = 'arn:aws:iam::123456789012:role/own';

  it('registers back on the service-linked role after the register fails past the deadline', async () => {
    let creates = 0;
    let restorePolls = 0;
    ccSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof GetResourceCommand) {
        return {
          ResourceDescription: { Properties: JSON.stringify({ ResourceArn: ARN, RoleArn: SLR }) },
        };
      }
      if (cmd instanceof DeleteResourceCommand) return { ProgressEvent: { RequestToken: 'del' } };
      if (cmd instanceof CreateResourceCommand) {
        const token = `create-${++creates}`;
        const answer = () => ({ ProgressEvent: { RequestToken: token } });
        return creates === 1 ? later(5_000, answer) : answer();
      }
      if (cmd instanceof GetResourceRequestStatusCommand) {
        const token = cmd.input.RequestToken;
        if (token === 'create-1') {
          return {
            ProgressEvent: {
              OperationStatus: 'FAILED',
              ErrorCode: 'InvalidRequest',
              StatusMessage: 'register refused',
            },
          };
        }
        // The restore needs one poll sleep, which an expired deadline ends.
        if (token === 'create-2' && ++restorePolls === 1) {
          return { ProgressEvent: { OperationStatus: 'IN_PROGRESS' } };
        }
        return { ProgressEvent: { OperationStatus: 'SUCCESS' } };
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
    // The register's own failure is the outcome; the old code reported the
    // restore as failed too, its wait cut off by the deadline.
    const error = (await caught(inner)) as Error;
    expect(error.message).toContain('register refused');
    expect(error.message).not.toContain('failed too');
    const desired = sent(ccSend, CreateResourceCommand).map(
      (c) => JSON.parse(c.input['DesiredState'] as string) as Record<string, unknown>
    );
    expect(desired).toHaveLength(2);
    expect(desired[1]).toMatchObject({ ResourceArn: ARN, UseServiceLinkedRole: true });
    expect(restorePolls).toBe(2);
    expect(providerLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('registered it back with the service-linked role')
    );
  });
});

describe('QUIC target re-registration under --resource-timeout (#8837)', () => {
  it('puts the deregistered targets back when the register fails past the deadline', async () => {
    let registers = 0;
    const send = vi
      .spyOn(ElasticLoadBalancingV2Client.prototype, 'send')
      .mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof RegisterTargetsCommand && ++registers === 1) {
          return later(5_000, () => {
            throw Object.assign(new Error('register refused'), { name: 'ValidationError' });
          });
        }
        return {};
      });
    const props = (quic: string) => ({
      Protocol: 'QUIC',
      Port: 443,
      VpcId: 'vpc-1',
      TargetType: 'instance',
      Targets: [{ Id: 'i-1', Port: 443, QuicServerId: quic }],
    });
    const { inner } = await underDeadline(1_000, () =>
      new ELBv2Provider().update(
        'Tg',
        'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/t/1',
        'AWS::ElasticLoadBalancingV2::TargetGroup',
        props('0xfedcba9876543210'),
        props('0x0123456789abcdef')
      )
    );
    // Without the put-back the target stays deregistered.
    expect(((await caught(inner)) as Error).message).toContain('register refused');
    expect(sent(send, DeregisterTargetsCommand)).toHaveLength(1);
    expect(sent(send, RegisterTargetsCommand).map((c) => c.input['Targets'])).toEqual([
      [{ Id: 'i-1', Port: 443, QuicServerId: '0xfedcba9876543210' }],
      [{ Id: 'i-1', Port: 443, QuicServerId: '0x0123456789abcdef' }],
    ]);
  });
});

describe('Glue trigger update under --resource-timeout (#8837)', () => {
  it('finishes the update and re-activates the trigger when the deadline fires after the stop', async () => {
    let stopped = false;
    const send = vi
      .spyOn(GlueClient.prototype, 'send')
      .mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof StopTriggerCommand) {
          return later(5_000, () => ((stopped = true), {}));
        }
        if (cmd instanceof GetTriggerCommand) {
          return { Trigger: { State: stopped ? 'DEACTIVATED' : 'ACTIVATED' } };
        }
        return {};
      });
    const props = (schedule: string) => ({
      Type: 'SCHEDULED',
      Schedule: schedule,
      Actions: [{ JobName: 'job' }],
    });
    const { inner } = await underDeadline(1_000, () =>
      new GlueTriggerProvider().update(
        'Trigger',
        'trigger',
        'AWS::Glue::Trigger',
        props('cron(0 2 * * ? *)'),
        props('cron(0 1 * * ? *)')
      )
    );
    const error = await caught(inner);
    // The stop went out, so the swap runs whole (runSwap): the update and the
    // restart both go out past the deadline, the update before the restart.
    expect(sent(send, UpdateTriggerCommand)).toHaveLength(1);
    expect(sent(send, StartTriggerCommand).map((c) => c.input)).toEqual([{ Name: 'trigger' }]);
    const order = send.mock.calls.map(([c]) => c).filter((c) => c instanceof UpdateTriggerCommand || c instanceof StartTriggerCommand);
    expect(order[0]).toBeInstanceOf(UpdateTriggerCommand);
    expect(isResourceDeadlineStop(error)).toBe(true);
  });
});

describe('Cloud Control --remove-protection delete under --resource-timeout (#8837)', () => {
  it('re-enables the guard, waiting for it, after a stop that follows the flip', async () => {
    const TYPE = 'AWS::DSQL::Cluster';
    let restorePolls = 0;
    ccSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof GetResourceCommand) {
        const Properties = JSON.stringify({ Identifier: 'id', DeletionProtectionEnabled: true });
        return { ResourceDescription: { Identifier: 'id', Properties } };
      }
      if (cmd instanceof UpdateResourceCommand) {
        const off = cmd.input.PatchDocument!.includes('false');
        return { ProgressEvent: { RequestToken: off ? 'off' : 'on' } };
      }
      if (cmd instanceof GetResourceRequestStatusCommand) {
        // The flip lands past the deadline.
        if (cmd.input.RequestToken === 'off') {
          return later(5_000, () => ({ ProgressEvent: { OperationStatus: 'SUCCESS' } }));
        }
        return {
          ProgressEvent: { OperationStatus: ++restorePolls === 1 ? 'IN_PROGRESS' : 'SUCCESS' },
        };
      }
      return {};
    });
    const { inner } = await underDeadline(1_000, () =>
      new CloudControlProvider().delete('Res', 'id', TYPE, undefined, {
        removeProtection: true,
        expectedRegion: 'us-east-1',
      })
    );
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    // The delete itself is not started past the deadline.
    expect(sent(ccSend, DeleteResourceCommand)).toHaveLength(0);
    expect(
      sent(ccSend, UpdateResourceCommand).map(
        (c) => JSON.parse(c.input['PatchDocument'] as string) as unknown
      )
    ).toEqual([
      [{ op: 'add', path: '/DeletionProtectionEnabled', value: false }],
      [{ op: 'add', path: '/DeletionProtectionEnabled', value: true }],
    ]);
    // The old code sent no re-enable past the deadline, leaving the guard off;
    // its wait runs to the end here.
    expect(restorePolls).toBe(2);
    expect(providerLogger.warn).toHaveBeenCalledWith(expect.stringContaining('re-enabled on id'));
    expect(providerLogger.error).not.toHaveBeenCalled();
  });
});

describe('GlobalTable replica drop under --resource-timeout (#8837)', () => {
  it('puts the first region protection back and never flips the second', async () => {
    const protection: Record<string, boolean> = { 'eu-west-1': true, 'ap-northeast-1': true };
    let restoreWrites = 0;
    const regionalSend = (region: string) =>
      vi.fn(async (cmd: unknown) => {
        if (cmd instanceof DescribeTableCommand) {
          const answer = () => ({
            Table: { TableStatus: 'ACTIVE', DeletionProtectionEnabled: protection[region] },
          });
          // The second region's first read answers past the deadline.
          return region === 'ap-northeast-1' ? later(30_000, answer) : answer();
        }
        if (cmd instanceof UpdateTableCommand) {
          const enabled = cmd.input.DeletionProtectionEnabled!;
          if (enabled && ++restoreWrites === 1) {
            throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
          }
          protection[region] = enabled;
        }
        return {};
      });
    const regional: Record<string, ReturnType<typeof vi.fn>> = {
      'eu-west-1': regionalSend('eu-west-1'),
      'ap-northeast-1': regionalSend('ap-northeast-1'),
    };
    const home = vi.fn(async (_cmd: unknown) => ({ Table: { TableStatus: 'ACTIVE' } }));
    const provider = new DynamoDBGlobalTableProvider();
    const loose = provider as unknown as Record<string, unknown>;
    loose['dynamoDBClient'] = { send: home };
    loose['getRegionalClient'] = (region: string) => ({ send: regional[region] });
    const { inner } = await underDeadline(20_000, () =>
      provider.dropReplicasForDelete(
        't',
        ['eu-west-1', 'ap-northeast-1'],
        [],
        true,
        'Table',
        undefined as never,
        (t) => t
      )
    );
    const error = await caught(inner);
    // Unwrapped, the throttled restore's backoff stops and the replica is
    // left unprotected.
    expect(
      sent(regional['eu-west-1']!, UpdateTableCommand).map(
        (c) => c.input['DeletionProtectionEnabled']
      )
    ).toEqual([false, true, true]);
    expect(protection).toEqual({ 'eu-west-1': true, 'ap-northeast-1': true });
    expect(sent(regional['ap-northeast-1']!, UpdateTableCommand)).toHaveLength(0);
    expect(sent(home, UpdateTableCommand)).toHaveLength(0);
    expect(isResourceDeadlineStop(error)).toBe(true);
  });
});
