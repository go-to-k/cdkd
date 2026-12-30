import { type OwnUnsettled } from './replay-failed-checks.js';
import { CLASSIC_ELB_RESOURCE_TYPE } from '../../provisioning/cloud-control/elb-classic-policy-detach.js';
import {
  takePreWriteAttachments,
  type ClassicElbAttachments,
} from '../../provisioning/cloud-control/elb-classic-pre-write.js';
import {
  attachedOnlyPorts,
  ownedForwardSide,
} from '../../provisioning/cloud-control/elb-classic-ownership.js';
import { withoutCreatedHeldBefore } from '../../provisioning/cloud-control/elb-classic-held-before.js';
import type { ResourceState } from '../../types/state.js';
import type { FailedOperation } from './types.js';
import {
  forwardUnsettledValuesFor,
  recordedUnsettledValues,
  unsettledItemsOf,
  unsettledPropertiesOf,
  withUnsettledItems,
  withUnsettledProperties,
} from '../../state/unsettled-properties.js';

/** Ownership needs ELB's read just before the update wrote: a saved observation can be stale. */
export function classicElbPreWrite(
  op: FailedOperation,
  fromRecord: boolean,
  region: string | undefined
): ClassicElbAttachments | undefined {
  return fromRecord && op.resourceType === CLASSIC_ELB_RESOURCE_TYPE && op.physicalId !== undefined
    ? takePreWriteAttachments(region, op.physicalId)
    : undefined;
}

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
function classicElbOwnedAttempt<T extends Record<string, unknown> | undefined>(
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

/** The unsettled values a revert sends: a Classic ELB's carry only what that update owned. */
export function revertUnsettledValues(revert: {
  op: FailedOperation;
  prev: ResourceState;
  attemptedBag: Record<string, unknown> | undefined;
  current: ResourceState;
  fromRecord: boolean;
  names: ReadonlySet<string> | undefined;
}): {
  unsettledRecordedValues: Readonly<Record<string, unknown>> | undefined;
  unsettledForwardValues?: Record<string, unknown> | undefined;
} {
  const { op, prev, attemptedBag, current, fromRecord, names } = revert;
  const recorded = recordedUnsettledValues(
    attemptedBag ?? current.properties,
    names,
    attemptedBag === undefined ? current.awsReadRecordedKeys : undefined
  );
  return {
    unsettledRecordedValues: classicElbOwnedAttempt(op, prev, attemptedBag, recorded),
    ...(fromRecord &&
      op.resourceType !== CLASSIC_ELB_RESOURCE_TYPE && {
        unsettledForwardValues: op.attemptedProperties,
      }),
  };
}

/** Puts back the marks an earlier failed deploy left on `prev`: this revert did not converge them. */
export function withEarlierUnsettled(
  reverted: ResourceState,
  op: FailedOperation,
  prev: ResourceState,
  preWrite: ClassicElbAttachments | undefined
): ResourceState {
  return withUnsettledItems(
    withUnsettledProperties(reverted, unsettledPropertiesOf(prev)),
    withoutCreatedHeldBefore(
      op.resourceType,
      unsettledItemsOf(prev),
      op.attemptedProperties,
      preWrite
    )
  );
}
