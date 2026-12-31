import type { EMRInstanceGroupConfigProvider } from '../emr-instance-group-config-provider.js';
import { ListInstanceGroupsCommand, type InstanceGroup } from '@aws-sdk/client-emr';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { type FailedReads, isTransientReadFailureByName } from '../../status-read-again.js';
import { endWaitIfInterrupted } from '../../interrupt-watch.js';

export async function findGroupForPoll(
  this: EMRInstanceGroupConfigProvider,
  clusterId: string,
  groupId: string,
  transientState: FailedReads,
  maxConsecutiveTransient = Number.POSITIVE_INFINITY
): Promise<InstanceGroup | undefined> {
  try {
    let marker: string | undefined;
    do {
      const resp = await this.getClient().send(
        new ListInstanceGroupsCommand({
          ClusterId: clusterId,
          ...(marker && { Marker: marker }),
        })
      );
      const found = (resp.InstanceGroups ?? []).find((g) => g.Id === groupId);
      if (found) {
        transientState.count = 0;
        transientState.error = undefined;
        return found;
      }
      marker = resp.Marker;
    } while (marker);
    transientState.count = 0;
    transientState.error = undefined;
    return undefined;
  } catch (error) {
    const msg = describeAwsFailure(error).detail;
    if (isTransientReadFailureByName(error) && transientState.count < maxConsecutiveTransient) {
      endWaitIfInterrupted('EMR instance group wait');
      transientState.count += 1;
      transientState.error = error;
      this.logger.debug(
        safeMsg`Transient ListInstanceGroups error while polling ${groupId} (${transientState.count} in a row): ${msg} — retrying`
      );
      return undefined;
    }
    throw error;
  }
}
