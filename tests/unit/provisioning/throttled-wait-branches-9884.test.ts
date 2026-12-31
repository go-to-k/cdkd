/**
 * go-to-k/cdkd#9884: waits whose read can find nothing, or that sit outside a create or update,
 * told a read that AWS did not answer apart from an answer.
 */
import { EC2Client } from '@aws-sdk/client-ec2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  isRetryableTransientError,
  retryClassificationText,
} from '../../../src/deployment/retryable-errors.js';
import { withFailedStopRestarted } from '../../../src/provisioning/cloud-control/ec2-instance-restart.js';
import { interruptWatchTestSeam, resetInterruptWatchLatch } from '../../../src/provisioning/interrupt-watch.js';
import { ConnectInstanceProvider } from '../../../src/provisioning/providers/connect-instance-provider.js';
import { deleteAfterProtectionFlipWithFinalSnapshot } from '../../../src/provisioning/providers/deletion-protection-compensation/final-snapshot-wait.js';
import { detachFromGlobalCluster as detachDocDB } from '../../../src/provisioning/providers/docdb/cluster-delete.js';
import { waitForApplied } from '../../../src/provisioning/providers/docdb/wait.js';
import { waitForContributorInsightsSettled } from '../../../src/provisioning/providers/dynamodb-settle-waits.js';
import { DocDBProvider } from '../../../src/provisioning/providers/docdb-provider.js';
import { waitForClusterSettled } from '../../../src/provisioning/providers/ecs/cluster-attachments.js';
import { waitForAccessPointAvailable } from '../../../src/provisioning/providers/efs/settle-waits.js';
import { waitForInstanceMonitoringSettled } from '../../../src/provisioning/providers/ec2/instance-settle-wait.js';
import { waitForMappingSettled } from '../../../src/provisioning/providers/lambda-eventsource/settle-wait.js';
import { waitForProxyTargetsAvailable } from '../../../src/provisioning/providers/rds-dbproxy-targetgroup/settle-wait.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { whileLaunchedInstanceNotVisible } from '../../../src/provisioning/providers/ec2/tags-errors.js';
import { allowUnscopedCreateTokensForTests } from '../../../src/provisioning/providers/idempotency-token.js';
import {
  putProvisionedConcurrency,
  waitForVersionSettled,
} from '../../../src/provisioning/providers/lambda-emulator-qualified.js';
import { detachFromGlobalCluster as detachRDS } from '../../../src/provisioning/providers/rds/cluster-delete.js';
import { RDSProvider } from '../../../src/provisioning/providers/rds-provider.js';
import { getLogger } from '../../../src/utils/logger.js';

type Bag = Record<string, unknown>;
type Step = Bag | Error | undefined;

const named = (name: string, httpStatusCode = 400): Error =>
  Object.assign(new Error('Rate exceeded'), { name, $metadata: { httpStatusCode } });
const throttle = (): Error => named('ThrottlingException');
const lost = (): Error => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
const NOTE = '(last status read failed: ThrottlingException)';

/** Answers with each step in turn, then with the last one for good. */
const script = (...steps: Step[]) => {
  let at = 0;
  return vi.fn(async (): Promise<never> => {
    const step = steps[Math.min(at++, steps.length - 1)];
    if (step instanceof Error) throw step;
    return step as never;
  });
};
/** A client whose commands each follow a script. */
const clientOf = (scripts: Record<string, ReturnType<typeof script>>) => {
  const sent: string[] = [];
  const send = vi.fn(async (command: object) => {
    const name = command.constructor.name.replace('Command', '');
    sent.push(name);
    return (await scripts[name]?.()) ?? {};
  });
  return { sent, client: { send } as never };
};
const engineSendsAgain = (error: unknown): boolean =>
  isRetryableTransientError(error, retryClassificationText(error));

/** Sleeps move the clock, so a wait that never settles reaches its limit at once. */
const sleep = async (ms: number): Promise<void> => {
  vi.setSystemTime(Date.now() + ms);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  for (const sink of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, sink).mockImplementation(() => {});
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each([
  ['DocDB', () => new DocDBProvider(), detachDocDB],
  ['RDS', () => new RDSProvider(), detachRDS],
] as const)('%s global cluster detach', (_name, provider, detach) => {
  const ARN = 'arn:aws:rds:us-east-1:<ACCOUNT_ID>:cluster:one';
  const cluster = (Status: string): Bag => ({ DBClusterArn: ARN, Status });
  const members = (...arns: string[]): Bag => ({
    GlobalClusters: [{ GlobalClusterMembers: arns.map((DBClusterArn) => ({ DBClusterArn })) }],
  });
  const run = (global: ReturnType<typeof script>, reads: ReturnType<typeof script>) => {
    const { client, sent } = clientOf({ DescribeGlobalClusters: global });
    const self = Object.assign(provider(), {
      getClient: () => client,
      describeDBCluster: reads,
      sleep,
    });
    const done = (detach as typeof detachDocDB).call(
      self as never,
      'Thing',
      'one',
      'global',
      { beforeDelete: false, removeProtection: false, confirm: async () => undefined } as never,
      {} as never,
      (text) => text
    );
    return { done, sent };
  };

  it('polls on after a lost connection, a 5xx and a throttle', async () => {
    const reads = script(
      cluster('available'),
      throttle(),
      cluster('modifying'),
      cluster('available')
    );
    const { done, sent } = run(
      script(lost(), members(ARN), named('InternalFailure', 500), members()),
      reads
    );
    await expect(done).resolves.toBe(true);
    expect(sent.filter((name) => name.startsWith('Remove'))).toHaveLength(1);
    expect(reads).toHaveBeenCalledTimes(4);
  });

  it('names the failed read when it runs out of time', async () => {
    const { done } = run(script(throttle()), script(cluster('available')));
    await expect(done).rejects.toThrow(NOTE);
  });
});

describe('the final snapshot of a delete', () => {
  const state = (deletionProtection: boolean, status: string): Bag => ({
    deletionProtection,
    status,
  });
  const refusal = Object.assign(new Error('Cluster is not currently in the available state'), {
    name: 'StateFault',
  });
  const run = (read: ReturnType<typeof script>, send = script({})) =>
    deleteAfterProtectionFlipWithFinalSnapshot({
      noun: 'cluster',
      label: 'DBCluster',
      logicalId: 'Thing',
      logger: getLogger(),
      read,
      sleep,
      stateFault: 'StateFault',
      remainingMs: 3_600_000,
      send,
    });

  it('waits on through unanswered reads, before the delete and after its refusal', async () => {
    const read = script(
      throttle(),
      state(false, 'modifying'),
      state(false, 'available'),
      throttle(),
      state(false, 'modifying'),
      state(false, 'available')
    );
    const send = script(refusal, {});
    await expect(run(read, send)).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does not take an unanswered read for the change under way', async () => {
    const read = script(state(false, 'available'), throttle(), state(false, 'available'));
    const start = Date.now();
    await run(read);
    const withThrottle = Date.now() - start;
    const plain = Date.now();
    await run(script(state(false, 'available')));
    expect(withThrottle).toBe(Date.now() - plain);
  });

  it('names the failed read when it runs out of time', async () => {
    const send = script({});
    await expect(run(script(throttle()), send)).rejects.toThrow(NOTE);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('DocDB waitForApplied', () => {
  const run = (read: ReturnType<typeof script>) => {
    const warn = vi.fn();
    const self = { sleep, logger: { warn, debug: vi.fn() } };
    // Gone counts as applied; an unanswered read must not.
    const applied = new Map([['Port', (live: unknown) => live === undefined]]);
    return { warn, done: waitForApplied.call(self as never, 'Thing', applied, read, 60_000) };
  };

  it('compares only an answered read', async () => {
    const read = script(throttle(), { port: 1 }, undefined);
    const { warn, done } = run(read);
    await done;
    expect(read).toHaveBeenCalledTimes(3);
    expect(warn).not.toHaveBeenCalled();
  });

  it('names the failed read when it gives up', async () => {
    const { warn, done } = run(script(throttle()));
    await done;
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(NOTE));
  });
});

describe('the qualified Lambda waits of an emulator', () => {
  const waits = [
    [
      'provisioned concurrency',
      'GetProvisionedConcurrencyConfig',
      { Status: 'IN_PROGRESS' },
      { Status: 'READY' },
      (client: never) => putProvisionedConcurrency(client, 'fn', '1', 1, (t) => t, sleep),
    ],
    [
      'version',
      'GetFunctionConfiguration',
      { State: 'Pending' },
      { State: 'Active' },
      (client: never) =>
        waitForVersionSettled(client, 'arn:aws:lambda:r:a:function:fn:1', (t) => t, sleep),
    ],
  ] as const;

  it.each(waits)('%s: reads again until it is ready', async (_what, read, busy, ready, wait) => {
    const { client, sent } = clientOf({ [read]: script(throttle(), busy, lost(), ready) });
    await wait(client);
    expect(sent.filter((name) => name === read)).toHaveLength(4);
  });

  it.each(waits)('%s: its timeout is not worth a resend', async (_what, read, _busy, _r, wait) => {
    const { client } = clientOf({ [read]: script(throttle()) });
    const error = await wait(client).catch((e: unknown) => e as Error);
    expect((error as Error).message).toContain(NOTE);
    expect(engineSendsAgain(error)).toBe(false);
  });
});

describe('the restart of an instance a failed update stopped', () => {
  const state = (Name?: string): Bag =>
    Name === undefined ? { Reservations: [] } : { Reservations: [{ Instances: [{ State: { Name } }] }] };
  const run = async (...reads: Step[]) => {
    const { client, sent } = clientOf({ DescribeInstances: script(state('running'), ...reads) });
    const warn = vi.fn();
    const failed = new Error('update failed');
    const site = {
      logicalId: 'Thing',
      physicalId: 'i-1',
      ec2: async () => client as EC2Client,
      debug: vi.fn(),
      warn,
      sleep,
    };
    await expect(
      withFailedStopRestarted(site as never, () => Promise.reject(failed))
    ).rejects.toBe(failed);
    return { warn: warn.mock.calls.flat().join('\n'), started: sent.includes('StartInstances') };
  };

  it('starts it once an answered read says it is stopped', async () => {
    const { warn, started } = await run(
      ...[throttle(), state('stopping'), state('stopped')],
      ...[throttle(), state('pending'), state('running')]
    );
    expect(started).toBe(true);
    expect(warn).toContain('cdkd started it again, as CloudFormation');
  });

  it('says its state could not be read, not that it is stopping', async () => {
    const { warn, started } = await run(throttle());
    expect(started).toBe(false);
    expect(warn).toContain(`could not read its state ${NOTE}`);
    expect(warn).not.toContain('is stopping');
  });

  it('leaves alone an instance that is gone', async () => {
    expect(await run(throttle(), state())).toEqual({ warn: '', started: false });
  });
});

describe('a call on an EC2 instance just launched', () => {
  const run = (call: ReturnType<typeof script>, isRead: boolean) => {
    const self = Object.assign(new EC2Provider(), { sleep });
    return whileLaunchedInstanceNotVisible.call(
      self as never,
      ...([...callArgs, call, isRead] as unknown as [never, never, never, never])
    );
  };
  const callArgs = ['Thing', 'i-1'] as const;

  it('repeats a read that AWS did not answer, and no write', async () => {
    const read = script(lost(), { ok: true });
    await expect(run(read, true)).resolves.toEqual({ ok: true });
    const write = script(lost(), { ok: true });
    await expect(run(write, false)).rejects.toThrow('ECONNRESET');
    expect(write).toHaveBeenCalledTimes(1);
  });
});

describe('the settle waits after an update', () => {
  const identity = (text: string): string => text;
  const debug = (): void => {};
  const opts = { pollMs: 0, maxPolls: 3 };
  const site = { ...opts, debug, maskSecrets: identity as never };
  const log = { mask: identity, value: identity, debug, warn: debug } as never;
  it.each<[string, (client: never) => Promise<unknown>]>([
    ['EFS', (c) => waitForAccessPointAvailable(c, 'Thing', 'fsap-1', log, opts)],
    [
      'EC2',
      (client) =>
        waitForInstanceMonitoringSettled(
          { ...site, client, logicalId: 'Thing', instanceId: 'i-1' },
          true
        ),
    ],
    ['event source mapping', (c) => waitForMappingSettled(c, 'Thing', 'uuid', true, log, opts)],
    [
      'proxy targets',
      (c) =>
        waitForProxyTargetsAvailable(
          c,
          ...(['Thing', 'proxy', 'default'] as const),
          { clusters: [], instances: ['db-1'] },
          log,
          (error) => error as Error,
          opts
        ),
    ],
    [
      'DynamoDB',
      (c) => waitForContributorInsightsSettled(c, 'one', undefined, 'ENABLE', 'one', site),
    ],
    ['ECS', (c) => waitForClusterSettled(c, 'Thing', 'one', log, undefined, opts)],
  ])('%s: names the failed read when it runs out of polls', async (_what, wait) => {
    const client = { send: script(throttle()) };
    const error = await wait(client as never).catch((e: unknown) => e as Error);
    expect((error as Error).message).toContain(NOTE);
    expect(engineSendsAgain(error)).toBe(false);
    expect(client.send).toHaveBeenCalledTimes(3);
  });
});

describe('an interrupt during a read that fails', () => {
  beforeEach(() => {
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
  });
  afterEach(() => {
    delete interruptWatchTestSeam.commandOwnsInterrupts;
    resetInterruptWatchLatch();
  });
  const volume = { VolumeId: 'vol-1', Device: '/dev/sdf' };
  it.each<[string, (provider: never) => Promise<unknown>]>([
    [
      'instance state',
      (p) => EC2Provider.prototype['waitForInstanceState'].call(p, 'T', 'i-1', 'type', 'running'),
    ],
    [
      'volume attachment',
      (p) =>
        EC2Provider.prototype['waitForVolumeAttachment'].call(
          p,
          ...(['T', 'i-1', 'type'] as const),
          volume as never,
          'attached'
        ),
    ],
  ])('ends the EC2 %s wait without another pause', async (_what, wait) => {
    const pause = vi.fn(sleep);
    const read = vi.fn(async () => {
      process.emit('SIGINT');
      throw throttle();
    });
    const provider = Object.assign(new EC2Provider(), {
      sleep: pause,
      readInstanceState: read,
      readVolumeAttachment: read,
    });
    await expect(wait(provider as never)).rejects.toThrow('interrupted by user');
    expect(pause).not.toHaveBeenCalled();
  });
});

describe('Connect instance attributes', () => {
  const ARN = 'arn:aws:connect:us-east-1:<ACCOUNT_ID>:instance/i-1';
  const create = (over: Record<string, ReturnType<typeof script>>) => {
    const { client, sent } = clientOf({
      CreateInstance: script({ Id: 'i-1', Arn: ARN }),
      DescribeInstance: script({ Instance: { Id: 'i-1', Arn: ARN, InstanceStatus: 'ACTIVE' } }),
      ListInstanceAttributes: script({ Attributes: [{ AttributeType: 'CONTACT_LENS', Value: 'true' }] }),
      ...over,
    });
    const provider = new ConnectInstanceProvider();
    Object.assign(provider, {
      getClient: () => client,
      getCreateClient: async () => client,
      retryWait: async () => sleep(1_000),
    });
    provider.instanceWait.sleep = sleep;
    const done = provider.create('Thing', 'AWS::Connect::Instance', {
      IdentityManagementType: 'CONNECT_MANAGED',
      InstanceAlias: 'one',
      Attributes: { InboundCalls: true, OutboundCalls: true, ContactLens: true },
    });
    return { done, sent };
  };

  beforeEach(() => allowUnscopedCreateTokensForTests(true));
  afterEach(() => allowUnscopedCreateTokensForTests(false));

  it('reads them back again after a throttle, and keeps the instance', async () => {
    const { done, sent } = create({
      ListInstanceAttributes: script(throttle(), lost(), { Attributes: [] }),
    });
    await expect(done).resolves.toMatchObject({ physicalId: ARN });
    expect(sent.filter((name) => name === 'ListInstanceAttributes')).toHaveLength(3);
    expect(sent).not.toContain('DeleteInstance');
  });

  it('sends a throttled write again, and none whose connection was lost', async () => {
    const throttled = create({ UpdateInstanceAttribute: script(throttle(), {}) });
    await throttled.done;
    expect(throttled.sent.filter((name) => name === 'UpdateInstanceAttribute')).toHaveLength(2);

    const cut = create({ UpdateInstanceAttribute: script(lost()) });
    await cut.done.catch(() => undefined);
    expect(cut.sent.filter((name) => name === 'UpdateInstanceAttribute')).toHaveLength(1);
  });
});
