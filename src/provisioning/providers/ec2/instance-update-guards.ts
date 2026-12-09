/**
 * The pre-flight guards `updateInstance` runs on the desired bag before any
 * mutating call, split from `instance-update.ts` (go-to-k/cdkd#7946, size cap).
 */
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { UpdateContext } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import type { EC2Provider } from '../ec2-provider.js';
import { configStringRefusal } from '../../config-shape.js';
import { refusedBeforeApplying } from './instance-support.js';

/**
 * Issue #1160: a `DisableApiTermination` the previous template declared and
 * the desired one omits. CloudFormation FAILS that update, from `true` or
 * from `false`, with or without other changes in it, and rolls the whole
 * update back ("No attributes specified": its handler sends an empty
 * ModifyInstanceAttribute). An explicit `true` <-> `false` change is applied.
 * Real A/B, us-east-1: go-to-k/cdkd#1160 issuecomment-6281778130. So a
 * forward deploy REFUSES the removal before any AWS call, and the refusal
 * names the remedy CloudFormation accepts: keep the property and declare
 * `false`.
 *
 * A rollback revert arm (`replayingState`) is undoing a failed deploy that
 * ADDED the property. The user cannot edit a state record, so a refusal there
 * would only strand the rollback. Instead it keeps the live value, and warns
 * when that value was declared `true`. `cdkd drift --revert` names no removed
 * property (`removedProperties` is empty; its previous side is an AWS
 * readback), so neither arm fires there. A direct call with no context falls
 * back to comparing the two bags.
 */
export function guardTerminationProtectionRemoval(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): void {
  const removed =
    context?.removedProperties !== undefined
      ? context.removedProperties.has('DisableApiTermination')
      : previousProperties['DisableApiTermination'] !== undefined &&
        properties['DisableApiTermination'] === undefined;
  if (!removed) return;
  if (context?.replayingState === true) {
    if (this.coerceBool(previousProperties['DisableApiTermination']) === true) {
      this.logger.warn(
        safeMsg`${logicalId} (${resourceType}): the state being restored does not declare DisableApiTermination; the rollback leaves termination protection at its current AWS value. Set DisableApiTermination to false to turn termination protection off.`
      );
    }
    return;
  }
  throw markNonRetryable(
    new ProvisioningError(
      safeMsg`${logicalId} (${resourceType}): DisableApiTermination was removed from the template, and CloudFormation fails that update for an existing instance. Keep it declared, and set it to false to turn termination protection off. The instance was not updated.`,
      resourceType,
      logicalId,
      physicalId
    )
  );
}

/**
 * go-to-k/cdkd#7946: a `CreditSpecification` that is not an object, or whose
 * `CPUCredits` is not a string, has no credit option `readCpuCredits` can
 * read, so the update used to skip it silently. CloudFormation refuses such a
 * value at template validation. Refused before any call (the create's twin is
 * in `buildLaunchOnlyInstanceOptions`); a state replay, whose record the user
 * cannot edit, warns and leaves the live credit option as it is.
 *
 * Not refused: `CreditSpecification: {}` (no `CPUCredits`). CloudFormation
 * accepts it and leaves the credit option alone on an update (`standard`
 * kept, #7683 batch 8) and launches with the instance family's default on a
 * create (`unlimited` for a t3.nano, us-west-2, 2026-12-10) — exactly what
 * the request with no credit option does.
 */
export function guardCreditSpecificationShape(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context: UpdateContext | undefined
): void {
  const refusal = creditSpecificationRefusal(properties['CreditSpecification'], resourceType);
  if (refusal === undefined) return;
  if (context?.replayingState === true) {
    this.logger.warn(safeMsg`${refusal}. The rollback leaves the live credit option as it is.`);
    return;
  }
  throw refusedBeforeApplying(
    new ProvisioningError(
      refusal + safeMsg`. The instance ${logicalId} was not updated.`,
      resourceType,
      logicalId,
      physicalId
    )
  );
}

/** Why a present `CreditSpecification` has no readable credit option, or `undefined`. */
export function creditSpecificationRefusal(
  value: unknown,
  resourceType: string
): string | undefined {
  const path = `${resourceType} CreditSpecification`;
  return (
    configStringRefusal(value, 'CPUCredits', '', path) ??
    configStringRefusal(value, 'CpuCredits', '', path)
  );
}

/** The {@link EC2Provider} methods this module defines. */
export const instanceUpdateGuardMethods = {
  guardTerminationProtectionRemoval,
  guardCreditSpecificationShape,
};
