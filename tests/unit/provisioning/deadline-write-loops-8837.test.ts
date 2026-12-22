import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#8837: provider loops that WRITE again after a wait or a refusal
// send nothing once the per-resource deadline (`--resource-timeout`) fired,
// each driven through the real function under a real `withResourceDeadline`.

const { cloudWatchSend, ec2Send, iamSend, s3Send, providerLogger } = vi.hoisted(() => ({
  cloudWatchSend: vi.fn(),
  ec2Send: vi.fn(),
  iamSend: vi.fn(),
  s3Send: vi.fn(),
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
      cloudWatch: { send: cloudWatchSend, config },
      ec2: { send: ec2Send, config },
      iam: { send: iamSend, config },
      s3: { send: s3Send, config },
    }),
  };
});

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...providerLogger, child: () => providerLogger }),
}));

import { PutMetricAlarmCommand } from '@aws-sdk/client-cloudwatch';
import {
  DescribeAddressesCommand,
  DisassociateAddressCommand,
  ReleaseAddressCommand,
} from '@aws-sdk/client-ec2';
import {
  DeleteConflictException,
  DeleteRoleCommand,
  GetRoleCommand,
  ListAttachedRolePoliciesCommand,
  ListInstanceProfilesForRoleCommand,
  ListRolePoliciesCommand,
} from '@aws-sdk/client-iam';
import {
  DeleteBucketCommand,
  DeleteObjectsCommand,
  ListObjectVersionsCommand,
} from '@aws-sdk/client-s3';
import { CloudWatchAlarmProvider } from '../../../src/provisioning/providers/cloudwatch-alarm-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { IAMRoleProvider } from '../../../src/provisioning/providers/iam-role-provider.js';
import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';
import {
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
  mock.mock.calls.map((c) => c[0] as { input: Record<string, unknown> }).filter(
    (c) => c instanceof ctor
  );

const awsError = (name: string): Error => Object.assign(new Error(name), { name });

beforeEach(() => {
  providerLogger.child.mockReturnValue(providerLogger);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('loops that write past --resource-timeout (#8837 round 2)', () => {
  it('IAM role delete: DeleteRole is not re-sent once the deadline fired', async () => {
    let roleReads = 0;
    iamSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof GetRoleCommand) {
        const answer = () => ({ Role: { RoleId: 'AROAEXAMPLE' } });
        // The read before the re-send is what crosses the deadline.
        return ++roleReads === 1 ? answer() : later(5_000, answer);
      }
      if (cmd instanceof ListAttachedRolePoliciesCommand) return { AttachedPolicies: [] };
      if (cmd instanceof ListRolePoliciesCommand) return { PolicyNames: [] };
      if (cmd instanceof ListInstanceProfilesForRoleCommand) return { InstanceProfiles: [] };
      if (cmd instanceof DeleteRoleCommand) {
        throw new DeleteConflictException({ message: 'still attached', $metadata: {} });
      }
      return {};
    });
    const provider = new IAMRoleProvider();
    const { inner, outer } = await underDeadline(1_000, () =>
      provider.delete('Role', 'my-role', 'AWS::IAM::Role', undefined, {
        expectedRegion: 'us-east-1',
      })
    );
    await expect(outer).rejects.toThrow('deadline fired');
    const error = (await caught(inner)) as Error;
    expect(error.cause).toBeInstanceOf(ResourceDeadlineStoppedError);
    expect(roleReads).toBe(2);
    expect(sent(iamSend, DeleteRoleCommand)).toHaveLength(1);
  });

  it('S3 emptying: a page listed past the deadline is not deleted', async () => {
    s3Send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof ListObjectVersionsCommand) {
        return later(5_000, () => ({
          Versions: [{ Key: 'k', VersionId: 'v1' }],
          IsTruncated: true,
          NextKeyMarker: 'k',
          NextVersionIdMarker: 'v1',
        }));
      }
      return {};
    });
    const provider = new S3BucketProvider();
    const { inner } = await underDeadline(1_000, () => provider.emptyBucket('b'));
    expect(await caught(inner)).toBeInstanceOf(ResourceDeadlineStoppedError);
    expect(sent(s3Send, ListObjectVersionsCommand)).toHaveLength(1);
    expect(sent(s3Send, DeleteObjectsCommand)).toHaveLength(0);
  });

  it('S3 delete: the final DeleteBucket is not sent once the deadline fired', async () => {
    let listings = 0;
    s3Send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DeleteBucketCommand) throw awsError('BucketNotEmpty');
      if (cmd instanceof ListObjectVersionsCommand) {
        // Only the last attempt's emptying crosses the deadline, and it finds
        // nothing to delete, so only the post-loop send is left to stop.
        return ++listings < 3 ? {} : later(5_000, () => ({}));
      }
      return {};
    });
    const provider = new S3BucketProvider();
    const { inner } = await underDeadline(1_000, () =>
      provider.deleteBucketWithEmptyRetry('Bucket', 'b', true)
    );
    expect(await caught(inner)).toBeInstanceOf(ResourceDeadlineStoppedError);
    expect(listings).toBe(3);
    expect(sent(s3Send, DeleteBucketCommand)).toHaveLength(3);
  });

  it('EIP: an InUse refusal that arrives past the deadline disassociates nothing', async () => {
    const refusal = awsError('InvalidIPAddress.InUse');
    ec2Send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof ReleaseAddressCommand) {
        return later(5_000, () => {
          throw refusal;
        });
      }
      if (cmd instanceof DescribeAddressesCommand) {
        return { Addresses: [{ AssociationId: 'eipassoc-1', InstanceId: 'i-1' }] };
      }
      return {};
    });
    const provider = new EC2Provider();
    const { inner } = await underDeadline(1_000, () =>
      provider.delete(
        'Eip',
        '203.0.113.10|eipalloc-1',
        'AWS::EC2::EIP',
        { InstanceId: 'i-1' },
        { expectedRegion: 'us-east-1' }
      )
    );
    const error = (await caught(inner)) as Error;
    expect(error.cause).toBe(refusal);
    expect(sent(ec2Send, ReleaseAddressCommand)).toHaveLength(1);
    expect(sent(ec2Send, DisassociateAddressCommand)).toHaveLength(0);
  });

  it('EIP: a read that answers past the deadline disassociates nothing', async () => {
    // Without the check after the read, the disassociate would go out here.
    ec2Send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof ReleaseAddressCommand) throw awsError('InvalidIPAddress.InUse');
      if (cmd instanceof DescribeAddressesCommand) {
        return later(5_000, () => ({
          Addresses: [{ AssociationId: 'eipassoc-1', InstanceId: 'i-1' }],
        }));
      }
      return {};
    });
    const provider = new EC2Provider();
    const { inner } = await underDeadline(1_000, () =>
      provider.delete(
        'Eip',
        '203.0.113.10|eipalloc-1',
        'AWS::EC2::EIP',
        { InstanceId: 'i-1' },
        { expectedRegion: 'us-east-1' }
      )
    );
    expect(await caught(inner)).toBeInstanceOf(Error);
    expect(sent(ec2Send, DescribeAddressesCommand)).toHaveLength(1);
    expect(sent(ec2Send, DisassociateAddressCommand)).toHaveLength(0);
  });

  it('CloudWatch alarm: a deadline during the throttle backoff keeps the refusal', async () => {
    const throttle = Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });
    cloudWatchSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof PutMetricAlarmCommand) throw throttle;
      return {};
    });
    const provider = new CloudWatchAlarmProvider();
    provider.throttleDelaysMs = [10_000];
    provider.throttleJitter = () => 0;
    const { inner } = await underDeadline(1_000, () =>
      provider.create('Alarm', 'AWS::CloudWatch::Alarm', {
        AlarmName: 'a',
        ComparisonOperator: 'GreaterThanThreshold',
        EvaluationPeriods: 1,
        Threshold: 1,
        MetricName: 'm',
        Namespace: 'n',
        Period: 60,
        Statistic: 'Sum',
      })
    );
    const error = (await caught(inner)) as Error;
    expect(error.cause).toBe(throttle);
    expect(error.message).toContain('Rate exceeded');
    expect(sent(cloudWatchSend, PutMetricAlarmCommand)).toHaveLength(1);
  });
});
