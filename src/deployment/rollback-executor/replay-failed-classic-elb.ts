import { type OwnUnsettled } from './replay-failed-checks.js';
import { CLASSIC_ELB_RESOURCE_TYPE } from '../../provisioning/cloud-control/elb-classic-policy-detach.js';
import { type ClassicElbAttachments } from '../../provisioning/cloud-control/elb-classic-pre-write.js';
import {
  attachedOnlyPorts,
  ownedForwardSide,
} from '../../provisioning/cloud-control/elb-classic-ownership.js';
import type { ResourceState } from '../../types/state.js';
import type { FailedOperation } from './types.js';
import {
  forwardUnsettledValuesFor,
  unsettledPropertiesOf,
} from '../../state/unsettled-properties.js';

/** What a failed Classic ELB update sent, so the revert also deletes the policies it added. */
export function classicElbForwardValues(
  op: FailedOperation,
  own: OwnUnsettled,
  preWrite: ClassicElbAttachments | undefined
): {
  unsettledForwardValues?: Record<string, unknown>;
  classicElbAttachedPorts?: Map<string, Set<string>>;
} {
  if (op.resourceType !== CLASSIC_ELB_RESOURCE_TYPE) return {};
  // A key an earlier failed deploy left unsettled stays as AWS holds it.
  const earlier = own.lateSuccess ? unsettledPropertiesOf(op.previousState) : new Set<string>();
  const sent = forwardUnsettledValuesFor(
    op.attemptedProperties,
    [...own.names].filter((name) => !earlier.has(name))
  ).unsettledForwardValues;
  if (sent === undefined) return {};
  const recorded = op.previousState?.properties ?? {};
  const ports = attachedOnlyPorts(sent, recorded, preWrite);
  return {
    unsettledForwardValues: ownedForwardSide(sent, recorded, preWrite),
    ...(ports.size > 0 && { classicElbAttachedPorts: ports }),
  };
}

/** `--revert-failed` sends the attempted bag as a recorded side: keep only what that update owned. */
export function classicElbOwnedAttempt<T extends Record<string, unknown> | undefined>(
  op: FailedOperation,
  previous: ResourceState,
  attempted: Record<string, unknown> | undefined,
  values: T
): T {
  if (
    op.resourceType !== CLASSIC_ELB_RESOURCE_TYPE ||
    attempted === undefined ||
    values === undefined
  )
    return values;
  return ownedForwardSide(values, previous.properties ?? {}, undefined) as T;
}
