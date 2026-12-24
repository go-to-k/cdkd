import {
  DescribeCapacityProvidersCommand,
  DescribeContainerInstancesCommand,
  ECSClient,
  paginateListClusters,
  paginateListContainerInstances,
  type ContainerInstance,
} from '@aws-sdk/client-ecs';
import { SetInstanceProtectionCommand, type AutoScalingGroup } from '@aws-sdk/client-auto-scaling';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { ASGProvider } from '../asg-provider.js';

/** ECS puts this tag on a group when a capacity provider with managed scaling is created on it. */
const ECS_MANAGED_TAG = 'AmazonECSManaged';
/** The most `SetInstanceProtection` takes in one call. */
const INSTANCES_PER_CALL = 50;

export type EcsProtection =
  | { kind: 'not-ecs' }
  /** ECS set the protection and no instance runs or waits for a task, so it holds nothing. */
  | { kind: 'idle'; instanceIds: string[] }
  | { kind: 'held'; reason: string };

function chunks(ids: readonly string[]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += INSTANCES_PER_CALL) {
    out.push(ids.slice(i, i + INSTANCES_PER_CALL));
  }
  return out;
}

/**
 * ECS turns the scale-in protection it manages off only through the capacity provider, which a stack
 * delete removes before the group. A protection set by anyone else is never released. Reads only.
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
    const providers = new Set([...registered.values()].map((i) => i.capacityProviderName));
    if (!(await allProtect(client, providers, group.AutoScalingGroupARN))) {
      return { kind: 'not-ecs' };
    }
    const busy = instanceIds.filter((id) => {
      const instance = registered.get(id)!;
      return instance.runningTasksCount !== 0 || instance.pendingTasksCount !== 0;
    });
    return busy.length > 0
      ? { kind: 'held', reason: `ECS still runs tasks on ${busy.join(', ')} (stop them first)` }
      : { kind: 'idle', instanceIds };
  } catch (error) {
    throwIfDeadlineExpired();
    return {
      kind: 'held',
      reason: `cdkd could not ask ECS whether they run tasks: ${describeAwsFailure(error).summary}`,
    };
  } finally {
    client.destroy();
  }
}

async function describeRegistered(
  client: ECSClient,
  instanceIds: readonly string[]
): Promise<Map<string, ContainerInstance>> {
  const found = new Map<string, ContainerInstance>();
  for await (const { clusterArns } of paginateListClusters({ client }, {})) {
    for (const cluster of clusterArns ?? []) {
      for (const ids of chunks(instanceIds)) {
        const filter = `ec2InstanceId in [${ids.join(', ')}]`;
        for await (const page of paginateListContainerInstances({ client }, { cluster, filter })) {
          const containerInstances = page.containerInstanceArns ?? [];
          if (containerInstances.length === 0) continue;
          const described = await client.send(
            new DescribeContainerInstancesCommand({ cluster, containerInstances })
          );
          for (const instance of described.containerInstances ?? []) {
            if (instance.ec2InstanceId) found.set(instance.ec2InstanceId, instance);
          }
        }
        if (found.size === instanceIds.length) return found;
      }
    }
  }
  return found;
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
  instanceIds: readonly string[]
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
  }
}
