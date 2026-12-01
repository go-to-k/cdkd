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

  // Only the ModifyInstanceFleet surface is mutable on AWS. Every other
  // property is registry-createOnly (routed through DELETE+CREATE before
  // reaching here); a createOnly change that arrives anyway means the
  // replacement layer was bypassed — refuse it with a --replace pointer.
  // A secret-derived `Name` is recorded as its `{{resolve:...}}` reference
  // and handed here resolved, which is no change (go-to-k/cdkd#4275).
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
      // `ClusterId` ADDRESSES the calls below by its desired value, so a secret
      // rotated under an unchanged reference would reach another cluster:
      // never exempted.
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

  // Issue #1160: a LEFT_IN_PLACE_ON_REMOVAL property removed from the
  // desired side has nothing to send — ModifyInstanceFleet keeps a field it
  // is not sent, and cdkd sends no reset, as CloudFormation leaves it
  // (LEFT_IN_PLACE_ON_REMOVAL). Counting it as a change only
  // issued a ModifyInstanceFleet (and a resize wait) changing nothing. Named
  // once, and only after the update SUCCEEDED (the shared caller's warning
  // has the same timing): a retried attempt would repeat it. Not on
  // `drift --revert`: its previous side is an AWS readback, so a key the
  // desired side lacks was never removed from a template.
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
  // go-to-k/cdkd#7506: what each capacity sends. A declared one is sent as
  // declared. One the desired side lacks KEEPS its live target ('keep'), as
  // CloudFormation keeps a removed capacity (CAPACITIES) — on a template
  // removal and on `drift --revert` alike. A rollback revert whose restored
  // record lacks a capacity the failed deploy's record held puts back the
  // restored record's own reading (`restoredObservedProperties`, what AWS held
  // after that deploy), the #7507 pattern: with no usable reading it keeps the
  // live target and says so. `replayingState` alone never licenses a reset.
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
      // Declared but not a number (a masked or unresolved value): a change to
      // it is refused, as the cluster's inline fleets refuse it, and a rollback
      // keeps the live target. Unchanged, it is kept silently.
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
    // BOTH capacities must be present, even when the template declares only
    // one. `AddInstanceFleet` tolerates an absent capacity (AWS defaults it to
    // 0), but `ModifyInstanceFleet` rejects the same payload with
    //   "The instance fleet (if-...) should have both
    //    targetOnDemandCapacity and targetSpotCapacity specified."
    // (the SDK v3 serializer omits `undefined` members; issue #1400). A kept
    // capacity therefore sends the fleet's LIVE target, read here — never a
    // constant `0`, which scaled a removed capacity to zero where
    // CloudFormation keeps it (#7506), and which the record cannot replace:
    // after a kept removal it no longer holds the live value. The read happens
    // only when a capacity is undeclared AND a ModifyInstanceFleet follows,
    // whose resize wait polls this same call for minutes.
    // `drift --revert`'s previous side IS a live reading, so it needs no read.
    const readback = (key: CapacityKey): number | undefined =>
      context?.desiredFromAwsReadback ? toNumber(previousProperties[key]) : undefined;
    // Also read for a declared capacity the record lacks: after a kept removal
    // the live target is not 0, and the resize wait's direction needs it.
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
    // The resize wait skips a kept dimension (0 -> 0 settles on any reading):
    // nothing changes there, and a target AWS has not fully provisioned (an
    // unfulfilled Spot request) must not hold the update.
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
    // The resize is async; poll until the fleet has actually reached the new
    // target capacity. Waiting on fleet State alone is NOT enough: right
    // after ModifyInstanceFleet the fleet is still in the PRE-resize RUNNING
    // state, so a State-only wait returns instantly. Wait on provisioned
    // capacity meeting the target instead — and on a scale-DOWN wait for
    // provisioned to DRAIN to the target (a State-only or `>=`-only wait would
    // return immediately because the stale pre-resize provisioned capacity is
    // still ABOVE the new lower target). Direction is derived PER DIMENSION
    // from prev vs new target inside waitForFleetReady — a swap between
    // On-Demand and Spot at a constant total would make a summed check
    // vacuous (see its docstring).
    await this.waitForFleetReady(
      clusterId,
      physicalId,
      logicalId,
      resourceType,
      { onDemand: waitOnDemand.want, spot: waitSpot.want },
      { onDemand: waitOnDemand.had, spot: waitSpot.had },
      // Resize path: tolerate a stale pre-modify failed state so a deploy
      // that RECOVERS a SUSPENDED fleet is not aborted by the read lag.
      // See waitForFleetReady's docstring.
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
