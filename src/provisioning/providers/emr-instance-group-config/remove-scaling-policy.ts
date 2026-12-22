import { RemoveAutoScalingPolicyCommand, type EMRClient } from '@aws-sdk/client-emr';

/**
 * Scale-to-0 leaves the scaling alarm and target alive, which could scale the group back out, so
 * remove the policy first.
 */
export async function removeScalingPolicyForDelete(
  client: EMRClient,
  clusterId: string,
  instanceGroupId: string
): Promise<boolean> {
  try {
    await client.send(
      new RemoveAutoScalingPolicyCommand({ ClusterId: clusterId, InstanceGroupId: instanceGroupId })
    );
    return true;
  } catch (error) {
    const e = error as { name?: unknown; message?: unknown } | null;
    if (
      e?.name === 'ValidationException' &&
      typeof e.message === 'string' &&
      /policy was not found/i.test(e.message)
    ) {
      return false;
    }
    throw error;
  }
}
