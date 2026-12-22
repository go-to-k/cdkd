import type { EMRInstanceFleetConfigProvider } from '../emr-instance-fleet-config-provider.js';
import { deployReplaceCommand } from '../../../utils/pasteable-command.js';
import { ModifyInstanceFleetCommand, type InstanceFleetModifyConfig } from '@aws-sdk/client-emr';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { toSdkInstanceTypeConfigs } from '../../emr-configuration.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { unchangedBehindSecretReference } from '../../secret-reference-immutable.js';
import {
  CAPACITIES,
  type CapacityKey,
  LEFT_IN_PLACE_ON_REMOVAL,
  isCapacityValue,
  jsonEqual,
  keptCapacityWarning,
  leftInPlaceWarning,
  toNumber,
} from './shared.js';

export async function update(
  this: EMRInstanceFleetConfigProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const changed = (key: string): boolean => !jsonEqual(properties[key], previousProperties[key]);

  // Replacement handles createOnly changes; a secret-derived `Name` recorded as `{{resolve:...}}`
  // arrives resolved and is no change.
  const MUTABLE = new Set([
    'TargetOnDemandCapacity',
    'TargetSpotCapacity',
    'ResizeSpecifications',
    'InstanceTypeConfigs',
  ]);
  for (const key of Object.keys({ ...properties, ...previousProperties })) {
    if (!changed(key)) continue;
    if (
      !MUTABLE.has(key) &&
      // `ClusterId` addresses the calls by desired value, so it is never exempted: a rotated
      // secret would reach another cluster.
      (key === 'ClusterId' ||
        !(await unchangedBehindSecretReference({
          resourceType,
          key,
          desired: properties[key],
          previous: previousProperties[key],
          maskSecrets: context?.maskSecrets,
        })))
    ) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `AWS EMR InstanceFleetConfig ${key} is immutable on AWS — it is fixed when the instance fleet is created. Re-deploy with ${deployReplaceCommand()}, or destroy + redeploy the stack.`
      );
    }
  }

  const removed = context?.removedProperties;
  const leftInPlaceNames = LEFT_IN_PLACE_ON_REMOVAL.filter((key) =>
    removed !== undefined
      ? removed.has(key)
      : properties[key] === undefined && previousProperties[key] !== undefined
  );
  const warnLeftInPlace = (): void => {
    if (leftInPlaceNames.length === 0 || context?.desiredFromAwsReadback) return;
    this.logger.warn(
      leftInPlaceWarning(
        logicalId,
        leftInPlaceNames,
        context?.replayingState ? 'rollback' : 'deploy'
      )
    );
  };
  // A removed capacity keeps the live target; a rollback restores the record's observed reading;
  // `replayingState` alone never licenses a reset.
  const replaying = context?.replayingState === true;
  const capacityPlan = new Map<CapacityKey, number | 'keep'>();
  const keptOnRollback: CapacityKey[] = [];
  for (const key of CAPACITIES) {
    const declared = toNumber(properties[key]);
    if (declared !== undefined) {
      capacityPlan.set(key, declared);
      continue;
    }
    if (properties[key] !== undefined) {
      if (!changed(key)) {
        capacityPlan.set(key, 'keep');
        continue;
      }
      const why = safeMsg`${logicalId} (AWS::EMR::InstanceFleetConfig): ${key} is not a number, so cdkd cannot resize to it.`;
      if (!replaying) throw new ResourceUpdateNotSupportedError(resourceType, logicalId, why);
      this.logger.warn(safeMsg`${why} The rollback keeps the live target.`);
      capacityPlan.set(key, 'keep');
      continue;
    }
    if (replaying && previousProperties[key] !== undefined) {
      const observed = context?.restoredObservedProperties?.[key];
      if (isCapacityValue(observed)) {
        capacityPlan.set(key, observed);
        continue;
      }
      keptOnRollback.push(key);
    }
    capacityPlan.set(key, 'keep');
  }
  const keptOnDeploy = CAPACITIES.filter(
    (key) =>
      !replaying &&
      capacityPlan.get(key) === 'keep' &&
      (removed !== undefined ? removed.has(key) : previousProperties[key] !== undefined)
  );
  const warnKeptCapacities = (): void => {
    if (context?.desiredFromAwsReadback) return;
    if (keptOnDeploy.length > 0) {
      this.logger.warn(keptCapacityWarning(logicalId, keptOnDeploy, 'deploy'));
    }
    if (keptOnRollback.length > 0) {
      this.logger.warn(keptCapacityWarning(logicalId, keptOnRollback, 'rollback'));
    }
  };
  const capacityChanged = (key: CapacityKey): boolean => {
    const plan = capacityPlan.get(key);
    return plan !== 'keep' && plan !== toNumber(previousProperties[key]);
  };

  const leftInPlace = new Set<string>(LEFT_IN_PLACE_ON_REMOVAL);
  const capacityKeys = new Set<string>(CAPACITIES);
  const anyMutableChanged = [...MUTABLE].some((k) =>
    capacityKeys.has(k)
      ? capacityChanged(k as CapacityKey)
      : changed(k) && !(leftInPlace.has(k) && properties[k] === undefined)
  );
  if (!anyMutableChanged) {
    this.logger.debug(`No mutable diff for EMR instance fleet ${logicalId}, skipping update`);
    warnLeftInPlace();
    warnKeptCapacities();
    return {
      physicalId,
      wasReplaced: false,
      attributes: { Id: physicalId, InstanceFleetId: physicalId },
    };
  }

  const clusterId = properties['ClusterId'] as string | undefined;
  if (!clusterId) {
    throw new ProvisioningError(
      `EMR InstanceFleetConfig ${logicalId} update needs ClusterId (the cluster id), which is absent`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  this.logger.debug(`Updating EMR instance fleet ${logicalId}: ${physicalId}`);

  try {
    // ModifyInstanceFleet rejects a payload lacking either capacity; send a kept one as the live
    // target, never a constant 0.
    const readback = (key: CapacityKey): number | undefined =>
      context?.desiredFromAwsReadback ? toNumber(previousProperties[key]) : undefined;
    // Also read for a declared capacity the record lacks: the live target may not be 0, and the
    // resize wait's direction needs it.
    const needsRead = CAPACITIES.some(
      (key) =>
        readback(key) === undefined &&
        (capacityPlan.get(key) === 'keep' || toNumber(previousProperties[key]) === undefined)
    );
    const live = needsRead
      ? await this.findFleetForPoll(clusterId, physicalId, { count: 0 }, 0)
      : undefined;
    const liveTarget = (key: CapacityKey): number | undefined =>
      readback(key) ??
      (key === 'TargetOnDemandCapacity' ? live?.TargetOnDemandCapacity : live?.TargetSpotCapacity);
    const toSend = (key: CapacityKey): number => {
      const plan = capacityPlan.get(key)!;
      if (plan !== 'keep') return plan;
      const value = liveTarget(key);
      if (value === undefined) {
        const reading =
          live === undefined
            ? `ListInstanceFleets did not list fleet ${physicalId} in cluster ${clusterId}`
            : `ListInstanceFleets reported no live target for fleet ${physicalId}`;
        throw new ProvisioningError(
          `EMR InstanceFleetConfig ${logicalId}: ${key} is not declared as a number and ${reading}, so cdkd cannot keep it (ModifyInstanceFleet needs both capacities). Declare ${key} explicitly and re-run the deploy.`,
          resourceType,
          logicalId,
          physicalId
        );
      }
      return value;
    };
    const target = {
      onDemand: toSend('TargetOnDemandCapacity'),
      spot: toSend('TargetSpotCapacity'),
    };
    // Skip kept dimensions in the wait (0 -> 0): an unfulfilled Spot request must not hold the
    // update.
    const waitOn = (key: CapacityKey, sent: number): { want: number; had: number } =>
      capacityPlan.get(key) === 'keep'
        ? { want: 0, had: 0 }
        : { want: sent, had: toNumber(previousProperties[key]) ?? liveTarget(key) ?? 0 };
    const waitOnDemand = waitOn('TargetOnDemandCapacity', target.onDemand);
    const waitSpot = waitOn('TargetSpotCapacity', target.spot);
    const modify: InstanceFleetModifyConfig = {
      InstanceFleetId: physicalId,
      TargetOnDemandCapacity: target.onDemand,
      TargetSpotCapacity: target.spot,
      ResizeSpecifications: properties['ResizeSpecifications'] as
        | import('@aws-sdk/client-emr').InstanceFleetResizingSpecifications
        | undefined,
      InstanceTypeConfigs: toSdkInstanceTypeConfigs(properties['InstanceTypeConfigs']),
    };
    await this.getClient().send(
      new ModifyInstanceFleetCommand({ ClusterId: clusterId, InstanceFleet: modify })
    );
    await this.waitForFleetReady(
      clusterId,
      physicalId,
      logicalId,
      resourceType,
      { onDemand: waitOnDemand.want, spot: waitSpot.want },
      { onDemand: waitOnDemand.had, spot: waitSpot.had },
      true,
      context?.maskSecrets
    );

    this.logger.debug(`Successfully updated EMR instance fleet ${logicalId}`);
    warnLeftInPlace();
    warnKeptCapacities();
    return {
      physicalId,
      wasReplaced: false,
      attributes: { Id: physicalId, InstanceFleetId: physicalId },
    };
  } catch (error) {
    if (error instanceof ProvisioningError || error instanceof ResourceUpdateNotSupportedError) {
      throw error;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update EMR instance fleet ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}
