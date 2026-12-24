import {
  DescribeCapacityProvidersCommand,
  DescribeContainerInstancesCommand,
  DescribeTasksCommand,
  ECSClient,
  paginateListClusters,
  paginateListContainerInstances,
  paginateListTasks,
  type ContainerInstance,
} from '@aws-sdk/client-ecs';
import { SetInstanceProtectionCommand, type AutoScalingGroup } from '@aws-sdk/client-auto-scaling';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { isTransientReadFailure } from '../../status-read-again.js';
import type { ASGProvider } from '../asg-provider.js';

/** ECS puts this tag on a group when a capacity provider with managed scaling is created on it. */
const ECS_MANAGED_TAG = 'AmazonECSManaged';
/** The most `SetInstanceProtection` takes in one call. */
const INSTANCES_PER_CALL = 50;

interface Registration {
  cluster: string;
  instance: ContainerInstance;
}

export type EcsProtection =
  | { kind: 'not-ecs' }
  /** ECS set the protection and no instance runs or waits for a task, so it holds nothing. */
  | { kind: 'idle'; instanceIds: string[] }
  /** A deleted service's tasks count as not running while their containers still shut down. */
  | { kind: 'stopping'; instanceIds: string[]; explanation: string; agentGone: boolean }
  | { kind: 'held'; explanation: string; transient?: boolean };

function chunks(ids: readonly string[]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += INSTANCES_PER_CALL) {
    out.push(ids.slice(i, i + INSTANCES_PER_CALL));
  }
  return out;
}

/**
 * ECS turns the scale-in protection it manages off only through the capacity provider, which a stack
 * delete removes before the group. Only a group with such a provider is released. Reads only.
 */
export async function readEcsProtection(
  provider: ASGProvider,
  group: AutoScalingGroup,
  stuck: ReadonlyArray<{
    InstanceId?: string | undefined;
    LifecycleState?: string | undefined;
    ProtectedFromScaleIn?: boolean | undefined;
  }>
): Promise<EcsProtection> {
  if (!(group.Tags ?? []).some((tag) => tag.Key === ECS_MANAGED_TAG)) return { kind: 'not-ecs' };
  const instanceIds: string[] = [];
  for (const { InstanceId, LifecycleState, ProtectedFromScaleIn } of stuck) {
    // Another state would still hold the instance without the protection.
    if (!InstanceId || LifecycleState !== 'InService' || ProtectedFromScaleIn !== true) {
      return { kind: 'not-ecs' };
    }
    instanceIds.push(InstanceId);
  }
  const region = provider.providerRegion;
  const client = new ECSClient({ ...ambientClientDefaults(), ...(region ? { region } : {}) });
  try {
    const registered = await describeRegistered(client, instanceIds);
    if (instanceIds.some((id) => !registered.has(id))) return { kind: 'not-ecs' };
    const records = [...registered.values()].flat();
    const providers = new Set(records.map((r) => r.instance.capacityProviderName));
    if (!(await allProtect(client, providers, group.AutoScalingGroupARN))) {
      return { kind: 'not-ecs' };
    }
    const busy = instanceIds.filter((id) =>
      registered
        .get(id)!
        .some(({ instance: i }) => i.runningTasksCount !== 0 || i.pendingTasksCount !== 0)
    );
    if (busy.length > 0) {
      return {
        kind: 'held',
        explanation: `ECS still runs tasks on ${busy.join(', ')} (stop them first)`,
      };
    }
    const stopping: Registration[] = [];
    for (const id of instanceIds) {
      for (const registration of registered.get(id)!) {
        if (await hasStoppingTask(client, registration)) stopping.push(registration);
      }
    }
    return stopping.length > 0
      ? {
          kind: 'stopping',
          instanceIds,
          explanation: `tasks are still stopping on ${[...new Set(stopping.map((r) => r.instance.ec2InstanceId))].join(', ')}, or ECS could not describe them`,
          agentGone: stopping.every((r) => r.instance.agentConnected === false),
        }
      : { kind: 'idle', instanceIds };
  } catch (error) {
    throwIfDeadlineExpired();
    return {
      kind: 'held',
      explanation: `cdkd could not ask ECS whether they run tasks: ${describeAwsFailure(error).summary}`,
      transient: isTransientReadFailure(error),
    };
  } finally {
    client.destroy();
  }
}

/** An agent that lost its state registers again, so one instance can have several records. */
async function describeRegistered(
  client: ECSClient,
  instanceIds: readonly string[]
): Promise<Map<string, Registration[]>> {
  const found = new Map<string, Registration[]>();
  for await (const { clusterArns } of paginateListClusters({ client }, {})) {
    for (const cluster of clusterArns ?? []) {
      throwIfDeadlineExpired();
      for (const ids of chunks(instanceIds)) {
        const filter = `ec2InstanceId in [${ids.join(', ')}]`;
        for await (const page of paginateListContainerInstances({ client }, { cluster, filter })) {
          const containerInstances = page.containerInstanceArns ?? [];
          if (containerInstances.length === 0) continue;
          const described = await client.send(
            new DescribeContainerInstancesCommand({ cluster, containerInstances })
          );
          for (const instance of described.containerInstances ?? []) {
            const id = instance.ec2InstanceId;
            if (id) found.set(id, [...(found.get(id) ?? []), { cluster, instance }]);
          }
        }
      }
    }
  }
  return found;
}

async function hasStoppingTask(
  client: ECSClient,
  { cluster, instance }: Registration
): Promise<boolean> {
  const containerInstance = instance.containerInstanceArn;
  // Unknown is not idle: the caller waits, then refuses.
  if (!containerInstance) return true;
  const pages = paginateListTasks(
    { client },
    { cluster, containerInstance, desiredStatus: 'STOPPED' }
  );
  for await (const { taskArns } of pages) {
    throwIfDeadlineExpired();
    if (!taskArns?.length) continue;
    const { tasks, failures } = await client.send(
      new DescribeTasksCommand({ cluster, tasks: taskArns })
    );
    if (failures?.length || (tasks ?? []).some((task) => task.lastStatus !== 'STOPPED'))
      return true;
  }
  return false;
}

/** ECS still describes a deleted capacity provider by name. */
async function allProtect(
  client: ECSClient,
  names: ReadonlySet<string | undefined>,
  groupArn: string | undefined
): Promise<boolean> {
  for (const name of names) {
    if (!name || !groupArn) return false;
    const { capacityProviders } = await client.send(
      new DescribeCapacityProvidersCommand({ capacityProviders: [name] })
    );
    const managed = capacityProviders?.[0]?.autoScalingGroupProvider;
    if (
      managed?.managedTerminationProtection !== 'ENABLED' ||
      managed.autoScalingGroupArn !== groupArn
    ) {
      return false;
    }
  }
  return true;
}

export async function releaseScaleInProtection(
  provider: ASGProvider,
  groupName: string,
  instanceIds: readonly string[],
  onReleased: (count: number) => void
): Promise<void> {
  for (const InstanceIds of chunks(instanceIds)) {
    throwIfDeadlineExpired();
    await provider.getClient().send(
      new SetInstanceProtectionCommand({
        AutoScalingGroupName: groupName,
        InstanceIds,
        ProtectedFromScaleIn: false,
      })
    );
    onReleased(InstanceIds.length);
  }
}
