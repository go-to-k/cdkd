import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#8837: each bounded settle wait whose sleep the per-resource
// deadline ends keeps its own deadline outcome (its own error, or a warning
// and a return) and sends no further read once the deadline has fired.

const { logger } = vi.hoisted(() => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() },
}));

vi.mock('../../../src/utils/aws-clients.js', () => {
  const client = { send: vi.fn(), config: { region: () => Promise.resolve('us-east-1') } };
  return { getAwsClients: () => new Proxy({}, { get: () => client }) };
});

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...logger, child: () => logger }),
}));

import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { waitForContributorInsightsSettled } from '../../../src/provisioning/providers/dynamodb-settle-waits.js';
import { DynamoDBTableProvider } from '../../../src/provisioning/providers/dynamodb-table-provider.js';
import { waitForAccessPointAvailable } from '../../../src/provisioning/providers/efs/settle-waits.js';
import { waitForMappingSettled } from '../../../src/provisioning/providers/lambda-eventsource/settle-wait.js';
import { waitForProxyTargetsAvailable } from '../../../src/provisioning/providers/rds-dbproxy-targetgroup/settle-wait.js';
import { waitForRoute53ChangeInsync } from '../../../src/provisioning/providers/route53/change-wait.js';
import { waitForSubnetIpv6Association } from '../../../src/provisioning/providers/ec2/subnet-attributes.js';
import { waitForClusterSettled } from '../../../src/provisioning/providers/ecs/cluster-attachments.js';
import { waitForAutoScalingPolicySettled } from '../../../src/provisioning/providers/emr-instance-group-config/scaling-policy-wait.js';
import { waitForEncryption } from '../../../src/provisioning/providers/firehose/encryption.js';

const sinks = { debug: logger.debug, warn: logger.warn, mask: (t: string) => t } as never;
const mask = (t: string): string => t;
const TIMEOUT_MS = 8_000;

type Send = ReturnType<typeof vi.fn<(command: unknown) => Promise<unknown>>>;

function tableProvider(send: Send): DynamoDBTableProvider {
  const provider = new DynamoDBTableProvider();
  (provider as unknown as Record<string, unknown>)['dynamoDBClient'] = { send };
  return provider;
}

/** Run `work` under the deadline; report what the read mock saw when it fired. */
async function underDeadline(
  work: () => Promise<unknown>,
  reads: () => number
): Promise<{ inner: Promise<unknown>; readsAtFire: number }> {
  let readsAtFire = -1;
  let inner!: Promise<unknown>;
  const outer = withResourceDeadline(
    () => {
      inner = work();
      return inner;
    },
    {
      warnAfterMs: 1,
      timeoutMs: TIMEOUT_MS,
      onTimeout: () => {
        readsAtFire = reads();
        return new Error('deadline fired');
      },
    }
  );
  const settled = Promise.allSettled([outer, Promise.resolve().then(() => inner)]);
  await vi.advanceTimersByTimeAsync(3_600_000);
  await settled;
  await expect(outer).rejects.toThrow('deadline fired');
  return { inner, readsAtFire };
}

interface Row {
  name: string;
  /** What every read answers: always "not settled yet". */
  read: unknown;
  wait: (send: Send) => Promise<unknown>;
  /** The wait's own error, or the warning it returns after. */
  outcome: { throws: RegExp } | { warns: RegExp };
}

const rows: Row[] = [
  {
    name: 'DynamoDB Contributor Insights (dynamodb-settle-waits)',
    read: { ContributorInsightsStatus: 'ENABLING' },
    wait: (send) =>
      waitForContributorInsightsSettled({ send } as never, 't', undefined, 'ENABLE', 't', {
        maskSecrets: mask,
        debug: logger.debug,
      }),
    outcome: { throws: /resource timeout expired while waiting for Contributor Insights/ },
  },
  {
    name: 'DynamoDB table SSE change (dynamodb-table/waits)',
    read: { Table: { TableStatus: 'UPDATING' } },
    wait: (send) => tableProvider(send).waitForTableSseSettled('t', mask),
    outcome: { throws: /resource timeout expired while waiting for DynamoDB table t/ },
  },
  {
    name: 'DynamoDB Kinesis destination (dynamodb-table/kinesis)',
    read: {
      KinesisDataStreamDestinations: [{ StreamArn: 's', DestinationStatus: 'UPDATING' }],
    },
    wait: (send) =>
      tableProvider(send).waitForKinesisDestinationSettled('t', 's', undefined, mask, 100),
    outcome: { throws: /resource timeout expired while waiting for Kinesis streaming/ },
  },
  {
    name: 'DynamoDB Kinesis disable (dynamodb-table/kinesis)',
    read: {
      KinesisDataStreamDestinations: [{ StreamArn: 's', DestinationStatus: 'DISABLING' }],
    },
    wait: (send) => tableProvider(send).waitForKinesisDisableSettled('t', 's', mask),
    outcome: { warns: /still read as DISABLING when the resource timeout expired/ },
  },
  {
    name: 'EFS access point',
    read: { AccessPoints: [{ LifeCycleState: 'creating' }] },
    wait: (send) => waitForAccessPointAvailable({ send } as never, 'Ap', 'fsap-1', sinks),
    outcome: { throws: /resource timeout expired while waiting for EFS AccessPoint/ },
  },
  {
    name: 'Lambda event source mapping',
    read: { State: 'Creating' },
    wait: (send) => waitForMappingSettled({ send } as never, 'Esm', 'uuid', true, sinks),
    outcome: { throws: /resource timeout expired while waiting for event source mapping/ },
  },
  {
    name: 'RDS proxy targets',
    read: { Targets: [] },
    wait: (send) =>
      waitForProxyTargetsAvailable(
        { send } as never,
        'Tg',
        'proxy',
        'default',
        { clusters: [], instances: ['db-1'] },
        { ...(sinks as object), value: mask } as never,
        (e) => e as Error
      ),
    outcome: { throws: /resource timeout expired while waiting for the targets/ },
  },
  {
    name: 'Route 53 change',
    read: { ChangeInfo: { Status: 'PENDING' } },
    wait: (send) => waitForRoute53ChangeInsync({ send } as never, '/change/C1', 'record', sinks),
    outcome: { warns: /did not reach INSYNC before the resource timeout/ },
  },
  {
    name: 'EC2 subnet IPv6 association',
    read: {
      Subnets: [
        {
          Ipv6CidrBlockAssociationSet: [
            { AssociationId: 'a', Ipv6CidrBlockState: { State: 'associating' } },
          ],
        },
      ],
    },
    wait: (send) =>
      waitForSubnetIpv6Association.call(
        {
          ec2Client: { send },
          sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
        } as never,
        'Subnet',
        'subnet-1',
        'AWS::EC2::Subnet',
        'a',
        'associated'
      ),
    outcome: { throws: /Timed out waiting for Subnet Subnet IPv6 association/ },
  },
  {
    name: 'ECS cluster',
    read: { clusters: [{ status: 'PROVISIONING' }] },
    wait: (send) => waitForClusterSettled({ send } as never, 'C', 'c', sinks, undefined),
    outcome: { throws: /resource timeout expired while waiting for ECS cluster/ },
  },
  {
    name: 'EMR instance group scaling policy',
    read: { AutoScalingPolicy: { Status: { State: 'ATTACHING' } } },
    wait: (send) =>
      waitForAutoScalingPolicySettled.call(
        { findGroupForPoll: () => send(undefined), logger } as never,
        'j-1',
        'ig-1',
        'Ig',
        'AWS::EMR::InstanceGroupConfig',
        undefined
      ),
    outcome: { throws: /resource timeout expired while waiting for the automatic scaling/ },
  },
  {
    name: 'Firehose encryption',
    read: {
      DeliveryStreamDescription: {
        DeliveryStreamEncryptionConfiguration: { Status: 'ENABLING' },
      },
    },
    wait: (send) =>
      waitForEncryption.call(
        { getClient: () => ({ send }), logger } as never,
        'S',
        'stream',
        'AWS::KinesisFirehose::DeliveryStream',
        mask,
        { what: 'enable', done: () => false }
      ),
    outcome: { throws: /resource timeout expired while waiting to enable encryption/ },
  },
];

describe('bounded settle waits at --resource-timeout (#8837)', () => {
  beforeEach(() => {
    logger.child.mockReturnValue(logger);
    vi.stubEnv('CDKD_NO_WAIT', '');
    vi.stubEnv('CDKD_FULL_WAIT', 'true');
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each(rows)('$name', async (row) => {
    const send: Send = vi.fn(async (_command: unknown) => row.read);
    const { inner, readsAtFire } = await underDeadline(
      () => row.wait(send),
      () => send.mock.calls.length
    );
    if ('throws' in row.outcome) {
      await expect(inner).rejects.toThrow(row.outcome.throws);
    } else {
      await inner;
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(row.outcome.warns));
    }
    expect(readsAtFire).toBeGreaterThan(0);
    expect(send).toHaveBeenCalledTimes(readsAtFire);
  });

  // runSwap: the disable went out, so its settle wait runs on its own bound
  // past the deadline, and the new stream is enabled after it.
  it('a Kinesis stream swap waits out the disable on its own bound, then enables', async () => {
    const send: Send = vi.fn(async (command: unknown) =>
      (command as object).constructor.name === 'DescribeKinesisStreamingDestinationCommand'
        ? { KinesisDataStreamDestinations: [{ StreamArn: 'old', DestinationStatus: 'DISABLING' }] }
        : {}
    );
    const { inner } = await underDeadline(
      () =>
        tableProvider(send).applyKinesisStreamingDestination(
          't',
          { StreamArn: 'new' },
          { StreamArn: 'old' },
          mask
        ),
      () => send.mock.calls.length
    );
    await expect(inner).rejects.toThrow();
    const names = send.mock.calls.map((c) => (c[0] as object).constructor.name);
    expect(names[0]).toBe('DisableKinesisStreamingDestinationCommand');
    expect(names.filter((n) => n === 'EnableKinesisStreamingDestinationCommand')).toHaveLength(1);
    expect(names.indexOf('EnableKinesisStreamingDestinationCommand')).toBeGreaterThan(
      names.indexOf('DescribeKinesisStreamingDestinationCommand')
    );
  });
});
