/**
 * Deleting an Auto Scaling group whose instances ECS protected from scale in (issue #9123). The
 * capacity provider that would turn the protection off is deleted before the group, so cdkd turns
 * it off, and only where ECS set it and no instance runs a task.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const asgSend = vi.hoisted(() => vi.fn());
const ecsSend = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-auto-scaling', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  AutoScalingClient: vi.fn(() => ({
    send: asgSend,
    config: { region: () => Promise.resolve('us-east-1') },
  })),
}));
vi.mock('@aws-sdk/client-ecs', async (importOriginal) => {
  const orig = (await importOriginal()) as { ECSClient: new (...args: unknown[]) => object };
  // The paginators accept only an instance of the real client.
  return {
    ...orig,
    ECSClient: class extends orig.ECSClient {
      send = ecsSend;
      destroy = (): void => undefined;
    },
  };
});

import {
  beginCommandInterruptScope,
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
  isInterruptedWaitError,
} from '../../../../src/provisioning/interrupt-watch.js';
import { ASGProvider } from '../../../../src/provisioning/providers/asg-provider.js';
import { ScaleInRefusal } from '../../../../src/provisioning/providers/asg/delete.js';

type Cmd = { constructor: { name: string }; input: Record<string, unknown> };

const TYPE = 'AWS::AutoScaling::AutoScalingGroup';
const ARN = 'arn:aws:autoscaling:us-east-1:123456789012:autoScalingGroup:u:autoScalingGroupName/g';
const I1 = 'i-0aaaaaaaaaaaaaaa1';
const I2 = 'i-0bbbbbbbbbbbbbbb2';

interface Setup {
  tagged: boolean;
  /** Per instance: the lifecycle state, and whether it is protected. */
  states: Record<string, { state: string; protected: boolean }>;
  /** Per instance: what ECS reports; absent means not registered in any cluster. */
  registered: Record<string, { provider?: string; running: number; pending: number }>;
  protection: 'ENABLED' | 'DISABLED';
  providerGroup: string;
  ecsError?: Error;
  /** A task starts once the group is at 0. */
  taskAfterScale?: boolean;
  releaseError?: Error;
  /** The read after the scale to 0 fails this many times. */
  throttledReads?: number;
  /** The group read after the scale to 0 fails this many times. */
  throttledDescribes?: number;
  /** This instance leaves the group while the group is scaled to 0. */
  leaves?: string;
  /** Reads in which ECS could not describe a listed task. */
  missingReads?: number;
  /** The ECS agent of every instance is disconnected. */
  agentGone?: boolean;
  /** Reads in which a task is still shutting down. */
  stoppingReads?: number;
  /** A second, idle record of each instance, listed last. */
  staleRecord?: boolean;
  /** Describes after the release that still answer the old protection. */
  staleReads: number;
}

const IDLE: Setup = {
  tagged: true,
  states: { [I1]: { state: 'InService', protected: true }, [I2]: { state: 'InService', protected: true } },
  registered: {
    [I1]: { provider: 'cp', running: 0, pending: 0 },
    [I2]: { provider: 'cp', running: 0, pending: 0 },
  },
  protection: 'ENABLED',
  providerGroup: ARN,
  staleReads: 0,
};

function run(setup: Setup): Promise<unknown> {
  let gone = false;
  let zero = false;
  let stale = setup.staleReads;
  let stopping = setup.stoppingReads ?? 0;
  let missing = setup.missingReads ?? 0;
  let throttled = setup.throttledReads ?? 0;
  let throttledDescribes = setup.throttledDescribes ?? 0;
  const states = structuredClone(setup.states);
  asgSend.mockImplementation((command: Cmd) => {
    switch (command.constructor.name) {
      case 'DeleteAutoScalingGroupCommand': {
        if (Object.keys(states).length > 0) {
          const refusal = new Error(
            'You cannot delete an AutoScalingGroup while there are instances or pending Spot instance request(s) still in the group.'
          );
          refusal.name = 'ResourceInUseFault';
          return Promise.reject(refusal);
        }
        gone = true;
        return Promise.resolve({});
      }
      case 'UpdateAutoScalingGroupCommand':
        zero = true;
        if (setup.leaves) delete states[setup.leaves];
        return Promise.resolve({});
      case 'SetInstanceProtectionCommand':
        if (setup.releaseError) return Promise.reject(setup.releaseError);
        for (const id of command.input['InstanceIds'] as string[]) states[id]!.protected = false;
        return Promise.resolve({});
      case 'DescribeAutoScalingGroupsCommand': {
        if (gone) return Promise.resolve({ AutoScalingGroups: [] });
        if (zero && throttledDescribes > 0) {
          throttledDescribes--;
          const error = new Error('Rate exceeded');
          error.name = 'ThrottlingException';
          return Promise.reject(error);
        }
        const released = Object.values(states).some((s) => !s.protected);
        const lagging = released && stale > 0 && stale-- > 0;
        const Instances = Object.entries(states).map(([InstanceId, s]) => ({
          InstanceId,
          LifecycleState: s.state,
          ProtectedFromScaleIn: lagging || s.protected,
        }));
        if (zero && !lagging) {
          for (const [id, s] of Object.entries(states)) {
            if (!s.protected && s.state === 'InService') delete states[id];
          }
        }
        const size = zero ? 0 : 1;
        return Promise.resolve({
          AutoScalingGroups: [
            {
              AutoScalingGroupARN: ARN,
              DeletionProtection: 'none',
              MinSize: 0,
              MaxSize: zero ? 0 : 2,
              DesiredCapacity: size,
              Instances,
              Tags: setup.tagged ? [{ Key: 'AmazonECSManaged', Value: '' }] : [],
            },
          ],
        });
      }
      default:
        return Promise.resolve({});
    }
  });
  ecsSend.mockImplementation((command: Cmd) => {
    if (setup.ecsError) return Promise.reject(setup.ecsError);
    if (zero && throttled > 0) {
      throttled--;
      const error = Object.assign(new Error('Rate exceeded'), {
        $metadata: { httpStatusCode: 400 },
      });
      error.name = 'ThrottlingException';
      return Promise.reject(error);
    }
    const { input } = command;
    switch (command.constructor.name) {
      case 'ListClustersCommand':
        return Promise.resolve(
          input['nextToken'] ? { clusterArns: ['mine'] } : { clusterArns: ['other'], nextToken: 'n' }
        );
      case 'ListContainerInstancesCommand':
        return Promise.resolve({
          containerInstanceArns:
            input['cluster'] === 'mine'
              ? Object.keys(setup.registered).filter((id) => String(input['filter']).includes(id))
              : [],
        });
      case 'DescribeContainerInstancesCommand':
        return Promise.resolve({
          containerInstances: (input['containerInstances'] as string[]).flatMap((id) => {
            const record = {
              ec2InstanceId: id,
              containerInstanceArn: `ci-${id}`,
              agentConnected: !setup.agentGone,
              capacityProviderName: setup.registered[id]!.provider,
              runningTasksCount: zero && setup.taskAfterScale ? 1 : setup.registered[id]!.running,
              pendingTasksCount: setup.registered[id]!.pending,
            };
            return setup.staleRecord ? [record, { ...record, runningTasksCount: 0 }] : [record];
          }),
        });
      case 'ListTasksCommand':
        return Promise.resolve({ taskArns: ['old', 'last'] });
      case 'DescribeTasksCommand':
        if (missing > 0 && missing-- > 0) {
          return Promise.resolve({ tasks: [], failures: [{ reason: 'MISSING' }] });
        }
        return Promise.resolve({
          tasks: [
            { lastStatus: 'STOPPED' },
            { lastStatus: stopping > 0 && stopping-- > 0 ? 'STOPPING' : 'STOPPED' },
          ],
        });
      case 'DescribeCapacityProvidersCommand':
        return Promise.resolve({
          capacityProviders: [
            {
              name: 'cp',
              status: 'INACTIVE',
              autoScalingGroupProvider: {
                autoScalingGroupArn: setup.providerGroup,
                managedTerminationProtection: setup.protection,
              },
            },
          ],
        });
      default:
        throw new Error(`unexpected ${command.constructor.name}`);
    }
  });
  return new ASGProvider().delete('Asg', 'g', TYPE).then(
    () => undefined,
    (error: unknown) => error
  );
}

const sent = (): string[] =>
  asgSend.mock.calls.map((c) => (c[0] as Cmd).constructor.name.replace(/Command$/, ''));
const input = (name: string): Record<string, unknown>[] =>
  asgSend.mock.calls
    .map((c) => c[0] as Cmd)
    .filter((c) => c.constructor.name === `${name}Command`)
    .map((c) => c.input);

beforeEach(() => {
  asgSend.mockReset();
  ecsSend.mockReset();
  vi.spyOn(ASGProvider.prototype, 'sleep').mockResolvedValue(undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('deleting a group whose instances ECS protected (#9123)', () => {
  it('scales the group to 0, turns the protection of its idle instances off, then deletes it', async () => {
    expect(await run(IDLE)).toBeUndefined();
    const order = sent();
    expect(order.indexOf('UpdateAutoScalingGroup')).toBeLessThan(order.indexOf('SetInstanceProtection'));
    expect(order.indexOf('SetInstanceProtection')).toBeLessThan(
      order.lastIndexOf('DeleteAutoScalingGroup')
    );
    expect(input('SetInstanceProtection')).toEqual([
      { AutoScalingGroupName: 'g', InstanceIds: [I1, I2], ProtectedFromScaleIn: false },
    ]);
    expect(input('DeleteAutoScalingGroup').every((i) => i['ForceDelete'] === false)).toBe(true);
  });

  it('keeps waiting while a read still shows the released protection', async () => {
    expect(await run({ ...IDLE, staleReads: 2 })).toBeUndefined();
    expect(input('DeleteAutoScalingGroup')).toHaveLength(2);
  });

  it('releases more than 50 instances in calls of at most 50', async () => {
    const ids = Array.from({ length: 51 }, (_, i) => `i-${i.toString(16).padStart(17, '0')}`);
    expect(
      await run({
        ...IDLE,
        states: Object.fromEntries(ids.map((id) => [id, { state: 'InService', protected: true }])),
        registered: Object.fromEntries(ids.map((id) => [id, IDLE.registered[I1]!])),
      })
    ).toBeUndefined();
    expect(input('SetInstanceProtection').map((i) => (i['InstanceIds'] as string[]).length)).toEqual([50, 1]);
  });

  it.each<[string, Partial<Setup>, string | undefined]>([
    ['a running task', { registered: { ...IDLE.registered, [I2]: { provider: 'cp', running: 1, pending: 0 } } }, `ECS still runs tasks on ${I2}`],
    ['a pending task', { registered: { ...IDLE.registered, [I2]: { provider: 'cp', running: 0, pending: 1 } } }, `ECS still runs tasks on ${I2}`],
    ['a running task on the older of two records', { staleRecord: true, registered: { ...IDLE.registered, [I2]: { provider: 'cp', running: 1, pending: 0 } } }, `ECS still runs tasks on ${I2}`],
    ['an instance in no cluster', { registered: { [I1]: IDLE.registered[I1]! } }, undefined],
    ['an instance no capacity provider launched', { registered: { ...IDLE.registered, [I2]: { running: 0, pending: 0 } } }, undefined],
    ['managed termination protection off, so someone else protected it', { protection: 'DISABLED' }, undefined],
    ['a provider of another group', { providerGroup: `${ARN}-other` }, undefined],
    ['an instance in Standby beside it', { states: { ...IDLE.states, [I2]: { state: 'Standby', protected: true } } }, undefined],
    ['a group ECS does not manage', { tagged: false }, undefined],
    ['ECS that cannot be asked', { ecsError: new Error('no route') }, 'cdkd could not ask ECS whether they run tasks'],
  ])('changes nothing and refuses: %s', async (_label, change, reason) => {
    const error = await run({ ...IDLE, ...change });
    expect(error).toBeInstanceOf(ScaleInRefusal);
    expect(sent()).not.toContain('SetInstanceProtection');
    expect(sent()).not.toContain('UpdateAutoScalingGroup');
    if (reason === undefined) expect((error as Error).message).not.toContain('ECS manages');
    else expect((error as Error).message).toContain(reason);
  });

  it('asks ECS again after the scale to 0, and releases nothing once a task started', async () => {
    const error = await run({ ...IDLE, taskAfterScale: true });
    expect(error).toBeInstanceOf(ScaleInRefusal);
    expect((error as Error).message).toContain(`ECS still runs tasks on ${I1}, ${I2}`);
    expect((error as Error).message).toContain('MaxSize 2');
    expect(sent()).not.toContain('SetInstanceProtection');
  });

  it('waits for a task that is still stopping before it releases the instance', async () => {
    expect(await run({ ...IDLE, stoppingReads: 4 })).toBeUndefined();
    const lastTaskRead = Math.max(
      ...ecsSend.mock.calls.flatMap((c, i) =>
        (c[0] as Cmd).constructor.name === 'DescribeTasksCommand'
          ? [ecsSend.mock.invocationCallOrder[i]!]
          : []
      )
    );
    const release = asgSend.mock.calls.findIndex(
      (c) => (c[0] as Cmd).constructor.name === 'SetInstanceProtectionCommand'
    );
    expect(asgSend.mock.invocationCallOrder[release]!).toBeGreaterThan(lastTaskRead);
  });

  it('asks ECS again after a throttled read once the group is at 0', async () => {
    expect(await run({ ...IDLE, throttledReads: 2 })).toBeUndefined();
    expect(input('SetInstanceProtection')).toHaveLength(1);
  });

  it('reads the group again after a throttled read once it is at 0', async () => {
    expect(await run({ ...IDLE, throttledDescribes: 2 })).toBeUndefined();
    expect(input('SetInstanceProtection')).toHaveLength(1);
  });

  it.each(['throttledReads', 'throttledDescribes'] as const)(
    'reports the old capacity when a Ctrl-C ends the read of the protection (%s, #9884)',
    async (which) => {
      beginCommandInterruptScope();
      interruptWatchTestSeam.forceQuit = () => {};
      try {
        process.emit('SIGINT');
        const error = await run({ ...IDLE, [which]: 1 });
        expect(error).toBeInstanceOf(ScaleInRefusal);
        expect(isInterruptedWaitError(error)).toBe(true);
        expect((error as Error).message).toMatch(
          /a Ctrl-C ended the scale-in .*stays at capacity 0; before cdkd scaled it in it had .*MaxSize 2/
        );
        expect(input('SetInstanceProtection')).toHaveLength(0);
      } finally {
        delete interruptWatchTestSeam.forceQuit;
        disarmInterruptWatchForTests();
      }
    }
  );

  it('releases only the instances still in the group', async () => {
    expect(await run({ ...IDLE, leaves: I2 })).toBeUndefined();
    expect(input('SetInstanceProtection').map((i) => i['InstanceIds'])).toEqual([[I1]]);
  });

  it('asks again while ECS cannot describe a listed task', async () => {
    expect(await run({ ...IDLE, missingReads: 3 })).toBeUndefined();
    expect(input('SetInstanceProtection')).toHaveLength(1);
    expect(ecsSend.mock.calls.filter((c) => (c[0] as Cmd).constructor.name === 'DescribeTasksCommand').length).toBeGreaterThan(3);
  });

  it('stops waiting for a task whose agent is disconnected', async () => {
    expect(
      await run({ ...IDLE, agentGone: true, stoppingReads: Number.POSITIVE_INFINITY })
    ).toBeUndefined();
    expect(input('SetInstanceProtection')).toHaveLength(1);
    const reads = ecsSend.mock.calls.filter(
      (c) => (c[0] as Cmd).constructor.name === 'DescribeTasksCommand'
    );
    expect(reads.length).toBeGreaterThan(6);
  });

  it('refuses when a task never finishes stopping', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 30_000));
    const error = await run({ ...IDLE, stoppingReads: Number.POSITIVE_INFINITY });
    expect(error).toBeInstanceOf(ScaleInRefusal);
    expect((error as Error).message).toContain('tasks are still stopping on');
    expect(sent()).not.toContain('SetInstanceProtection');
  });

  it('never reads a release refused over a missing instance as a deleted group', async () => {
    const releaseError = new Error('Instance Id not found - No managed instance found');
    releaseError.name = 'ValidationError';
    const error = await run({ ...IDLE, releaseError });
    expect(error).toBeInstanceOf(ScaleInRefusal);
    expect((error as Error).message).toContain('MaxSize 2');
  });

  it('refuses when the protection comes back after the release', async () => {
    const error = await run({ ...IDLE, staleReads: 100 });
    expect(error).toBeInstanceOf(ScaleInRefusal);
    expect((error as Error).message).toContain('cdkd also turned off the scale-in protection of 2');
  });

  it('reports the old capacity when AWS refuses the release', async () => {
    const releaseError = new Error('not authorized');
    releaseError.name = 'AccessDenied';
    const error = await run({ ...IDLE, releaseError });
    expect(error).toBeInstanceOf(ScaleInRefusal);
    expect((error as Error).message).toContain('could not turn off the scale-in protection');
    expect((error as Error).message).toContain('MaxSize 2');
    expect((error as Error).message).not.toContain('cdkd also turned off');
  });

  it('asks ECS nothing about a group without its tag', async () => {
    await run({ ...IDLE, tagged: false });
    expect(ecsSend).not.toHaveBeenCalled();
  });
});
