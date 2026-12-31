import type { EMRInstanceFleetConfigProvider } from '../emr-instance-fleet-config-provider.js';
import {
  ListInstanceFleetsCommand,
  type InstanceFleet,
  type InstanceFleetState,
} from '@aws-sdk/client-emr';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { FAILED_STATES, READY_STATES, toNumber } from './shared.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';
import {
  failedReadNote,
  isTransientReadFailure,
  type FailedReads,
} from '../../status-read-again.js';

/**
 * Never sum dimensions: swapping On-Demand and Spot at a constant total would pass on the stale
 * pre-resize reading.
 */
export function targetCapacities(
  this: EMRInstanceFleetConfigProvider,
  properties: Record<string, unknown>
): {
  onDemand: number;
  spot: number;
} {
  return {
    onDemand: toNumber(properties['TargetOnDemandCapacity']) ?? 0,
    spot: toNumber(properties['TargetSpotCapacity']) ?? 0,
  };
}

/**
 * A resize's first polls show stale RUNNING/SUSPENDED: ignore failed states until the state
 * changes; enforce them on create.
 */
export async function waitForFleetReady(
  this: EMRInstanceFleetConfigProvider,
  clusterId: string,
  fleetId: string,
  logicalId: string,
  resourceType: string,
  target: { onDemand: number; spot: number },
  previous: { onDemand: number; spot: number },
  toleratesStaleFailedState = false,
  mask?: MaskerFn
): Promise<void> {
  const startTime = Date.now();
  const transientState: FailedReads = { count: 0 };
  let initialState: InstanceFleetState | undefined;
  let hasLeftInitialState = false;

  const settled = (provisioned: number, want: number, had: number): boolean =>
    want >= had ? provisioned >= want : provisioned <= want;

  while (Date.now() - startTime < sdkWaitCapMs('AWS::EMR::InstanceFleetConfig', this.maxWaitMs)) {
    const fleet = await this.findFleetForPoll(clusterId, fleetId, transientState);
    const state = fleet?.Status?.State;
    const onDemand = fleet?.ProvisionedOnDemandCapacity ?? 0;
    const spot = fleet?.ProvisionedSpotCapacity ?? 0;
    const provisioned = onDemand + spot;
    const capacityReady =
      settled(onDemand, target.onDemand, previous.onDemand) &&
      settled(spot, target.spot, previous.spot);

    if (state) {
      if (initialState === undefined) initialState = state;
      else if (state !== initialState) hasLeftInitialState = true;
    }

    if (state && READY_STATES.has(state) && capacityReady) return;

    const enforceFailedStates = !toleratesStaleFailedState || hasLeftInitialState;
    if (state && enforceFailedStates && FAILED_STATES.has(state)) {
      const reason = fleet?.Status?.StateChangeReason;
      throw this.wrapStatusReasonError(
        mask,
        { code: reason?.Code, message: reason?.Message },
        'no state-change reason reported',
        (text, cause) =>
          new ProvisioningError(
            `EMR instance fleet ${fleetId} entered failed state ${state}: ${text}`,
            resourceType,
            logicalId,
            fleetId,
            cause
          )
      );
    }

    if (state && !enforceFailedStates && FAILED_STATES.has(state)) {
      this.logger.debug(
        `EMR instance fleet ${fleetId} still reads ${state} from before the resize; ` +
          `waiting for it to leave that state before treating it as failed`
      );
    }

    this.logger.debug(
      `EMR instance fleet ${fleetId} state: ${state ?? 'unknown'}, provisioned ` +
        `${onDemand}/${target.onDemand} on-demand + ${spot}/${target.spot} spot ` +
        `(${provisioned} total), waiting...`
    );
    await deadlineSleep(this.pollIntervalMs);
  }

  throw new ProvisioningError(
    `Timed out waiting for EMR instance fleet ${fleetId} to reach RUNNING with capacity ` +
      `${target.onDemand} on-demand / ${target.spot} spot (${Math.round(sdkWaitCapMs('AWS::EMR::InstanceFleetConfig', this.maxWaitMs) / 60000)} min)${failedReadNote(transientState.error)}`,
    resourceType,
    logicalId,
    fleetId
  );
}

export async function findFleetForPoll(
  this: EMRInstanceFleetConfigProvider,
  clusterId: string,
  fleetId: string,
  transientState: FailedReads,
  maxConsecutiveTransient = Number.POSITIVE_INFINITY
): Promise<InstanceFleet | undefined> {
  try {
    let marker: string | undefined;
    do {
      const resp = await this.getClient().send(
        new ListInstanceFleetsCommand({
          ClusterId: clusterId,
          ...(marker && { Marker: marker }),
        })
      );
      const found = (resp.InstanceFleets ?? []).find((f) => f.Id === fleetId);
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
    const name = error instanceof Error ? error.name : '';
    // Use `.detail`, not `.summary`: the substring test matches AWS's own wording.
    const msg = describeAwsFailure(error).detail;
    const transient =
      isTransientReadFailure(error) ||
      name === 'ThrottlingException' ||
      name === 'InternalServerException' ||
      name === 'InternalServerError' ||
      name === 'TimeoutError' ||
      /rate exceeded|too many requests|throttl|timed? ?out|ECONNRESET|EPIPE|socket hang up/i.test(
        msg
      );
    if (transient && transientState.count < maxConsecutiveTransient) {
      transientState.count += 1;
      transientState.error = error;
      this.logger.debug(
        `Transient ListInstanceFleets error while polling ${fleetId} (${transientState.count} in a row): ${msg} — retrying`
      );
      return undefined;
    }
    throw error;
  }
}
