import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#8837: what each provider still sends, and no longer sends, once
// the per-resource deadline (`--resource-timeout`) fired, each driven through
// the real function under a real `withResourceDeadline`.

const { asgSend, budgetsSend, ec2Send, iamSend, s3Send, snsSend, stsSend, providerLogger } =
  vi.hoisted(() => ({
  asgSend: vi.fn(),
  budgetsSend: vi.fn(),
  ec2Send: vi.fn(),
  iamSend: vi.fn(),
  s3Send: vi.fn(),
  snsSend: vi.fn(),
  stsSend: vi.fn(),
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
      ec2: { send: ec2Send, config },
      iam: { send: iamSend, config },
      s3: { send: s3Send, config },
      sns: { send: snsSend, config },
      sts: { send: stsSend, config },
    }),
  };
});

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...providerLogger, child: () => providerLogger }),
}));

import {
  CancelInstanceRefreshCommand,
  DescribeInstanceRefreshesCommand,
  DisableMetricsCollectionCommand,
  EnableMetricsCollectionCommand,
  StartInstanceRefreshCommand,
} from '@aws-sdk/client-auto-scaling';
import {
  CreateNotificationCommand,
  CreateSubscriberCommand,
  DeleteNotificationCommand,
  DeleteSubscriberCommand,
  DuplicateRecordException,
} from '@aws-sdk/client-budgets';
import {
  AssociateSubnetCidrBlockCommand,
  DescribeSubnetsCommand,
  DisassociateSubnetCidrBlockCommand,
  ModifySubnetAttributeCommand,
} from '@aws-sdk/client-ec2';
import { DeleteRolePolicyCommand, PutRolePolicyCommand } from '@aws-sdk/client-iam';
import { DeleteBucketCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { CreateTopicCommand, GetTopicAttributesCommand, SubscribeCommand } from '@aws-sdk/client-sns';
import { ASGProvider } from '../../../src/provisioning/providers/asg-provider.js';
import { runInstanceRefresh } from '../../../src/provisioning/providers/asg/instance-refresh.js';
import { applyMetricsCollectionDiff } from '../../../src/provisioning/providers/asg/update-lists.js';
import { BudgetsBudgetProvider } from '../../../src/provisioning/providers/budgets-budget-provider.js';
import { modifyDbInstanceWhenAvailable } from '../../../src/provisioning/providers/db-instance-modify-retry.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { IAMPolicyProvider } from '../../../src/provisioning/providers/iam-policy-provider.js';
import { S3DirectoryBucketProvider } from '../../../src/provisioning/providers/s3-directory-bucket-provider.js';
import { SNSTopicProvider } from '../../../src/provisioning/providers/sns-topic-provider.js';
import { InterruptedWaitError } from '../../../src/provisioning/interrupt-watch.js';
import {
  isResourceDeadlineStop,
  ResourceDeadlineStoppedError,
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

const sent = (mock: ReturnType<typeof vi.fn>, ctor: abstract new (...args: never[]) => object) =>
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
});

const asgProvider = (): ASGProvider => {
  const provider = new ASGProvider();
  provider.asgClient = { send: asgSend } as unknown as NonNullable<ASGProvider['asgClient']>;
  return provider;
};

describe('ASG metrics collection under --resource-timeout (#8837)', () => {
  it('re-enables after a Disable that was in flight when the deadline fired', async () => {
    asgSend.mockImplementation(async (cmd: unknown) =>
      cmd instanceof DisableMetricsCollectionCommand ? later(5_000, () => ({})) : {}
    );
    const provider = asgProvider();
    const { inner, outer } = await underDeadline(1_000, () =>
      applyMetricsCollectionDiff.call(
        provider,
        'asg',
        [{ Granularity: '1Minute', Metrics: ['GroupMinSize'] }],
        [{ Granularity: '1Minute' }]
      )
    );
    await expect(outer).rejects.toThrow('deadline fired');
    // The swap finishes, then reports the deadline it ran past (runSwap).
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(sent(asgSend, DisableMetricsCollectionCommand)).toHaveLength(1);
    expect(sent(asgSend, EnableMetricsCollectionCommand).map((c) => c.input)).toEqual([
      { AutoScalingGroupName: 'asg', Granularity: '1Minute', Metrics: ['GroupMinSize'] },
    ]);
  });

  it('sends no Enable past the deadline when nothing was disabled', async () => {
    asgSend.mockImplementation(async () => ({}));
    const provider = asgProvider();
    const { inner } = await underDeadline(1_000, async () => {
      await later(2_000, () => undefined);
      await applyMetricsCollectionDiff.call(provider, 'asg', [{ Granularity: '1Minute' }], []);
    });
    // Would be sent if the keep-going wrapper covered the no-Disable branch too.
    expect(await caught(inner)).toBeInstanceOf(ResourceDeadlineStoppedError);
    expect(asgSend).not.toHaveBeenCalled();
  });
});

describe('ASG instance refresh under --resource-timeout (#8837)', () => {
  const refresh = (provider: ASGProvider): Promise<void> =>
    runInstanceRefresh(provider, {
      logicalId: 'Asg',
      physicalId: 'asg',
      resourceType: 'AWS::AutoScaling::AutoScalingGroup',
      selection: { kind: 'instance-refresh', policy: {}, triggers: ['LaunchTemplate'] },
      properties: {},
      replayingState: false,
      mask: (text: string) => text,
    });

  it('cancels its accepted refresh once when the deadline ends the poll sleep', async () => {
    asgSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof StartInstanceRefreshCommand) return { InstanceRefreshId: 'r-1' };
      if (cmd instanceof DescribeInstanceRefreshesCommand) {
        return { InstanceRefreshes: [{ InstanceRefreshId: 'r-1', Status: 'InProgress' }] };
      }
      return {};
    });
    const provider = asgProvider();
    const { inner } = await underDeadline(5_000, () => refresh(provider));
    expect(await caught(inner)).toBeInstanceOf(ResourceDeadlineStoppedError);
    expect(sent(asgSend, CancelInstanceRefreshCommand)).toHaveLength(1);
    // The one read is the cancel's own check of which refresh is running.
    expect(sent(asgSend, DescribeInstanceRefreshesCommand).map((c) => c.input)).toEqual([
      { AutoScalingGroupName: 'asg', MaxRecords: 1 },
    ]);
  });

  it('reports the transient start refusal when the deadline ends its backoff', async () => {
    const refusal = Object.assign(new Error('Rate exceeded'), {
      name: 'Throttling',
      $metadata: { httpStatusCode: 400 },
    });
    asgSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof StartInstanceRefreshCommand) throw refusal;
      return {};
    });
    const provider = asgProvider();
    const { inner } = await underDeadline(1_000, () => refresh(provider));
    const error = (await caught(inner)) as Error;
    expect(error.cause).toBe(refusal);
    expect(sent(asgSend, StartInstanceRefreshCommand)).toHaveLength(1);
  });
});

describe('subnet IPv6 change under --resource-timeout (#8837)', () => {
  const OLD = '2600:1f00:0:100::/64';
  const NEW = '2600:1f00:0:200::/64';

  /** One subnet holding `OLD` with DNS64 on; `slow` names the write answered late. */
  const arm = (slow?: 'dns64-off' | 'disassociate'): void => {
    let dns64 = true;
    let block: string | undefined = OLD;
    let associationId = 'a-1';
    ec2Send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof ModifySubnetAttributeCommand) {
        const value = cmd.input.EnableDns64?.Value as boolean;
        dns64 = value;
        return slow === 'dns64-off' && !value ? later(5_000, () => ({})) : {};
      }
      if (cmd instanceof DisassociateSubnetCidrBlockCommand) {
        block = undefined;
        return slow === 'disassociate' ? later(5_000, () => ({})) : {};
      }
      if (cmd instanceof AssociateSubnetCidrBlockCommand) {
        block = cmd.input.Ipv6CidrBlock;
        associationId = 'a-2';
        return { Ipv6CidrBlockAssociation: { AssociationId: 'a-2' } };
      }
      if (cmd instanceof DescribeSubnetsCommand) {
        return {
          Subnets: [
            {
              SubnetId: 'subnet-1',
              EnableDns64: dns64,
              Ipv6CidrBlockAssociationSet:
                block === undefined
                  ? []
                  : [
                      {
                        AssociationId: associationId,
                        Ipv6CidrBlock: block,
                        Ipv6CidrBlockState: { State: 'associated' },
                      },
                    ],
            },
          ],
        };
      }
      return {};
    });
  };

  const change = (): Promise<unknown> =>
    new EC2Provider().updateSubnetIpv6CidrBlock('Subnet', 'subnet-1', 'AWS::EC2::Subnet', NEW);

  const dns64Writes = () =>
    sent(ec2Send, ModifySubnetAttributeCommand).map(
      (c) => (c.input['EnableDns64'] as { Value: boolean }).Value
    );

  // runSwap: once the first write went out, the block change runs to its end
  // past the deadline; the caller turns the cleared attribute back on.
  it('finishes the block change once the attribute clear went out, past the deadline', async () => {
    arm('dns64-off');
    const { inner } = await underDeadline(1_000, change);
    expect(await caught(inner)).toBe('resolved');
    expect(sent(ec2Send, DisassociateSubnetCidrBlockCommand)).toHaveLength(1);
    expect(
      sent(ec2Send, AssociateSubnetCidrBlockCommand).map((c) => c.input['Ipv6CidrBlock'])
    ).toEqual([NEW]);
    expect(dns64Writes()).toEqual([false]);
  });

  it('attaches the new block past the deadline once the detach went out', async () => {
    arm('disassociate');
    const { inner } = await underDeadline(1_000, change);
    expect(await caught(inner)).toBe('resolved');
    expect(
      sent(ec2Send, AssociateSubnetCidrBlockCommand).map((c) => c.input['Ipv6CidrBlock'])
    ).toEqual([NEW]);
    expect(dns64Writes()).toEqual([false]);
  });

  // go-to-k/cdkd#8837 (S6-1): the recovery runs on Ctrl-C too, so the
  // attribute the swap cleared is turned back on, with nothing to warn about.
  it('turns the cleared attribute back on when an interrupt stops the swap', async () => {
    arm();
    const answer = ec2Send.getMockImplementation() as (cmd: unknown) => Promise<unknown>;
    const interrupt = new InterruptedWaitError('the wait');
    ec2Send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DisassociateSubnetCidrBlockCommand) throw interrupt;
      return answer(cmd);
    });
    const { inner } = await underDeadline(1_000, change);
    expect(await caught(inner)).toBe(interrupt);
    expect(dns64Writes()).toEqual([false, true]);
    expect(sent(ec2Send, AssociateSubnetCidrBlockCommand)).toHaveLength(0);
    expect(providerLogger.warn).not.toHaveBeenCalled();
  });
});

// go-to-k/cdkd#8837 (X7-6a/b): the IPv6 block change's own clear is put back
// first, inside the swap; the template's other enables come after the check.
describe('subnet update: restore what the block change cleared before other writes', () => {
  const OLD = '2600:1f00:0:100::/64';
  const NEW = '2600:1f00:0:200::/64';
  const armSubnet = (refuseDns64On: boolean, slowClear = false, dns64On = false): Array<[string, boolean]> => {
    const live: Record<string, boolean> = { AssignIpv6AddressOnCreation: true, EnableDns64: dns64On };
    let block: string | undefined = OLD;
    let associationId = 'a-1';
    const writes: Array<[string, boolean]> = [];
    ec2Send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof ModifySubnetAttributeCommand) {
        const [key, value] = Object.entries(cmd.input).find(([k]) => k !== 'SubnetId')!;
        const on = (value as { Value: boolean }).Value;
        writes.push([key, on]);
        if (key === 'EnableDns64' && on && refuseDns64On) {
          throw Object.assign(new Error('refused'), { name: 'InvalidParameterValue' });
        }
        live[key] = on;
        return slowClear && !on ? later(5_000, () => ({})) : {};
      }
      if (cmd instanceof DisassociateSubnetCidrBlockCommand) {
        block = undefined;
        return {};
      }
      if (cmd instanceof AssociateSubnetCidrBlockCommand) {
        block = cmd.input.Ipv6CidrBlock;
        associationId = 'a-2';
        return { Ipv6CidrBlockAssociation: { AssociationId: 'a-2' } };
      }
      if (cmd instanceof DescribeSubnetsCommand) {
        return {
          Subnets: [
            {
              SubnetId: 'subnet-1',
              ...live,
              Ipv6CidrBlockAssociationSet:
                block === undefined
                  ? []
                  : [{ AssociationId: associationId, Ipv6CidrBlock: block, Ipv6CidrBlockState: { State: 'associated' } }],
            },
          ],
        };
      }
      return {};
    });
    return writes;
  };
  const base = { VpcId: 'vpc-1', CidrBlock: '10.0.0.0/24', AssignIpv6AddressOnCreation: true };
  const update = (): Promise<unknown> =>
    new EC2Provider().update(
      'Subnet',
      'subnet-1',
      'AWS::EC2::Subnet',
      { ...base, Ipv6CidrBlock: NEW, EnableDns64: true },
      { ...base, Ipv6CidrBlock: OLD, EnableDns64: false }
    );

  it('puts auto-assign back on before the refused DNS64 enable', async () => {
    const writes = armSubnet(true);
    const { inner } = await underDeadline(10_000_000, update);
    const error = await caught(inner);
    expect(String((error as Error).message)).toContain('refused');
    expect(writes).toEqual([
      ['AssignIpv6AddressOnCreation', false],
      ['AssignIpv6AddressOnCreation', true],
      ['EnableDns64', true],
    ]);
  });

  it('puts each cleared attribute back once, then sends the other enables', async () => {
    const writes = armSubnet(false);
    const { inner } = await underDeadline(10_000_000, update);
    expect(await caught(inner)).not.toBeInstanceOf(Error);
    expect(writes).toEqual([
      ['AssignIpv6AddressOnCreation', false],
      ['AssignIpv6AddressOnCreation', true],
      ['EnableDns64', true],
    ]);
  });

  it('a refused restore of one cleared attribute still restores the next', async () => {
    const writes = armSubnet(true, false, true);
    const { inner } = await underDeadline(10_000_000, () =>
      new EC2Provider().update(
        'Subnet',
        'subnet-1',
        'AWS::EC2::Subnet',
        { ...base, Ipv6CidrBlock: NEW, EnableDns64: true },
        { ...base, Ipv6CidrBlock: OLD, EnableDns64: true }
      )
    );
    expect(String((await caught(inner)) as Error)).toContain('refused');
    expect(writes.filter(([, on]) => on)).toEqual([
      ['EnableDns64', true],
      ['AssignIpv6AddressOnCreation', true],
    ]);
  });

  it('with nothing cleared, stops past the deadline once the block change is whole (T7-2)', async () => {
    const writes = armSubnet(false);
    const answer = ec2Send.getMockImplementation() as (cmd: unknown) => Promise<unknown>;
    ec2Send.mockImplementation(async (cmd: unknown) =>
      cmd instanceof DisassociateSubnetCidrBlockCommand ? later(5_000, () => answer(cmd)) : answer(cmd)
    );
    const noAssign = { ...base, AssignIpv6AddressOnCreation: false };
    const { inner } = await underDeadline(1_000, () =>
      new EC2Provider().update(
        'Subnet',
        'subnet-1',
        'AWS::EC2::Subnet',
        { ...noAssign, Ipv6CidrBlock: NEW, EnableDns64: true },
        { ...noAssign, Ipv6CidrBlock: OLD, EnableDns64: false }
      )
    );
    const stop = await caught(inner);
    expect(writes.filter(([key]) => key === 'EnableDns64')).toEqual([]);
    expect(isResourceDeadlineStop(stop)).toBe(true);
  });

  it('sends no further enable once the deadline passed during an earlier one (X8-5)', async () => {
    const writes = armSubnet(false);
    const answer = ec2Send.getMockImplementation() as (cmd: unknown) => Promise<unknown>;
    ec2Send.mockImplementation(async (cmd: unknown) =>
      cmd instanceof ModifySubnetAttributeCommand && 'EnableDns64' in cmd.input
        ? later(5_000, () => answer(cmd))
        : answer(cmd)
    );
    const off = { ...base, Ipv6CidrBlock: OLD, AssignIpv6AddressOnCreation: false, EnableDns64: false };
    const { inner } = await underDeadline(1_000, () =>
      new EC2Provider().update(
        'Subnet',
        'subnet-1',
        'AWS::EC2::Subnet',
        { ...off, AssignIpv6AddressOnCreation: true, EnableDns64: true },
        off
      )
    );
    const stop = await caught(inner);
    expect(writes).toEqual([['EnableDns64', true]]);
    expect(isResourceDeadlineStop(stop)).toBe(true);
  });

  it('past the deadline, puts back what it cleared and stops before the other enables', async () => {
    const writes = armSubnet(false, true);
    const { inner } = await underDeadline(1_000, update);
    const stop = await caught(inner);
    expect(writes).toEqual([
      ['AssignIpv6AddressOnCreation', false],
      ['AssignIpv6AddressOnCreation', true],
    ]);
    expect(isResourceDeadlineStop(stop)).toBe(true);
  });
});

describe('RDS-family modify retry under --resource-timeout (#8837)', () => {
  it('does not resend when the deadline fired during the status read', async () => {
    const refusal = Object.assign(new Error('DB instance is not in available state.'), {
      name: 'InvalidDBInstanceStateFault',
    });
    const send = vi.fn(async () => {
      throw refusal;
    });
    const { inner } = await underDeadline(10_000, () =>
      modifyDbInstanceWhenAvailable({
        send,
        readStatus: () => later(20_000, () => 'available'),
        sleep: (ms) => later(ms, () => undefined),
        logger: providerLogger as never,
        label: 'RDS DBInstance',
        logicalId: 'Db',
        remainingMs: 10_000_000,
      })
    );
    expect(await caught(inner)).toBe(refusal);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('IAM policy case-only rename under --resource-timeout (#8837)', () => {
  // runSwap: the removal went out, so the new spelling is put past the deadline.
  const doc = (action: string) => ({
    Version: '2012-10-17',
    Statement: [{ Effect: 'Allow', Action: action, Resource: '*' }],
  });
  const respell = (desiredAction: string) => {
    iamSend.mockImplementation(async (cmd: unknown) =>
      cmd instanceof DeleteRolePolicyCommand ? later(5_000, () => ({})) : {}
    );
    return underDeadline(1_000, () =>
      new IAMPolicyProvider().update(
        'P',
        'CasePol',
        'AWS::IAM::Policy',
        { PolicyName: 'casepol', PolicyDocument: doc(desiredAction), Roles: ['r'] },
        { PolicyName: 'CasePol', PolicyDocument: doc('s3:GetObject'), Roles: ['r'] }
      )
    );
  };

  it('puts the new spelling once the old one was removed, past the deadline', async () => {
    const { inner } = await respell('s3:GetObject');
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(sent(iamSend, PutRolePolicyCommand).map((c) => c.input)).toEqual([
      { RoleName: 'r', PolicyName: 'casepol', PolicyDocument: JSON.stringify(doc('s3:GetObject')) },
    ]);
  });

  it('puts the old spelling and document back past the deadline when the new document grants something else (X6-6)', async () => {
    const { inner } = await respell('s3:PutObject');
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(sent(iamSend, PutRolePolicyCommand).map((c) => c.input)).toEqual([
      { RoleName: 'r', PolicyName: 'CasePol', PolicyDocument: JSON.stringify(doc('s3:GetObject')) },
    ]);
  });
});

describe('Budgets notification reconcile under --resource-timeout (#8837)', () => {
  const note = (threshold: number, ...addresses: string[]) => ({
    Notification: {
      NotificationType: 'ACTUAL' as const,
      ComparisonOperator: 'GREATER_THAN' as const,
      Threshold: threshold,
    },
    Subscribers: addresses.map((Address) => ({ SubscriptionType: 'EMAIL' as const, Address })),
  });

  const reconcile = (
    before: ReturnType<typeof note>[],
    after: ReturnType<typeof note>[]
  ): Promise<void> => {
    const provider = new BudgetsBudgetProvider();
    (provider as unknown as { client: unknown }).client = { send: budgetsSend };
    return provider.reconcileNotifications('123456789012', 'budget', before, after);
  };

  const removed = note(50, 'a@example.com');

  // Every case starts with a DeleteNotification that answers past the deadline.
  it.each([
    ['a second notification delete', [removed, note(60, 'a@example.com')], []],
    [
      'a subscriber create',
      [removed, note(80, 'a@example.com')],
      [note(80, 'a@example.com', 'b@example.com')]
    ],
    [
      'a subscriber delete',
      [removed, note(80, 'a@example.com', 'b@example.com')],
      [note(80, 'a@example.com')]
    ],
  ])('sends nothing more: %s', async (_name, before, after) => {
    budgetsSend.mockImplementation(async (cmd: unknown) =>
      cmd instanceof DeleteNotificationCommand ? later(5_000, () => ({})) : {}
    );
    const { inner } = await underDeadline(1_000, () => reconcile(before, after));
    expect(await caught(inner)).toBeInstanceOf(ResourceDeadlineStoppedError);
    expect(sent(budgetsSend, DeleteNotificationCommand)).toHaveLength(1);
    expect(sent(budgetsSend, CreateSubscriberCommand)).toHaveLength(0);
    expect(sent(budgetsSend, DeleteSubscriberCommand)).toHaveLength(0);
    expect(budgetsSend).toHaveBeenCalledTimes(1);
  });

  it('creates no subscriber when the duplicate-notification answer comes past the deadline', async () => {
    budgetsSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof CreateNotificationCommand) {
        return later(5_000, () => {
          throw new DuplicateRecordException({ message: 'exists', $metadata: {} });
        });
      }
      return {};
    });
    const { inner } = await underDeadline(1_000, () => reconcile([], [removed]));
    expect(await caught(inner)).toBeInstanceOf(ResourceDeadlineStoppedError);
    expect(sent(budgetsSend, CreateSubscriberCommand)).toHaveLength(0);
  });
});

describe('S3 directory bucket delete under --resource-timeout (#8837)', () => {
  it('sends no final DeleteBucket when the last emptying crossed the deadline', async () => {
    let listings = 0;
    s3Send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DeleteBucketCommand) {
        throw Object.assign(new Error('The bucket you tried to delete is not empty'), {
          name: 'BucketNotEmpty',
        });
      }
      if (cmd instanceof ListObjectsV2Command) {
        return ++listings < 3 ? {} : later(5_000, () => ({}));
      }
      return {};
    });
    const { inner } = await underDeadline(1_000, () =>
      new S3DirectoryBucketProvider().deleteBucketWithEmptyRetry(
        'Bucket',
        'b--use1-az4--x-s3',
        true,
        undefined
      )
    );
    expect(await caught(inner)).toBeInstanceOf(ResourceDeadlineStoppedError);
    expect(listings).toBe(3);
    // Without the guard after the loop this would be 4.
    expect(sent(s3Send, DeleteBucketCommand)).toHaveLength(3);
  });
});

describe('SNS inline subscriptions under --resource-timeout (#8837)', () => {
  it('sends no second Subscribe when the first answers past the deadline', async () => {
    stsSend.mockImplementation(async () => ({
      Account: '123456789012',
      Arn: 'arn:aws:iam::123456789012:user/u',
    }));
    snsSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof GetTopicAttributesCommand) {
        throw Object.assign(new Error('Topic does not exist'), { name: 'NotFoundException' });
      }
      if (cmd instanceof CreateTopicCommand) {
        return { TopicArn: 'arn:aws:sns:us-east-1:123456789012:t' };
      }
      if (cmd instanceof SubscribeCommand) {
        return later(5_000, () => ({ SubscriptionArn: 'pending confirmation' }));
      }
      return {};
    });
    const { inner } = await underDeadline(1_000, () =>
      new SNSTopicProvider().create('Topic', 'AWS::SNS::Topic', {
        TopicName: 't',
        Subscription: [
          { Protocol: 'email', Endpoint: 'a@example.com' },
          { Protocol: 'email', Endpoint: 'b@example.com' },
        ],
      })
    );
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    // The second entry would be subscribed without the check in the loop.
    expect(sent(snsSend, SubscribeCommand).map((c) => c.input['Endpoint'])).toEqual([
      'a@example.com',
    ]);
  });
});
