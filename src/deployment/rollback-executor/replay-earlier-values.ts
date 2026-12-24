/**
 * A removal AWS refuses can still be undone by sending the value AWS held before the failed deploy.
 * The restored record never declares it: the template did not.
 */
import type { ResourceUpdateResult } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { getCreateOnlyPropertyPaths } from '../../provisioning/create-only-properties.js';
import { isCapturedEmpty } from '../../provisioning/cc-unset-at-capture.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../provisioning/read-only-snapshot.generated.js';
import { getSettledWriteOnlyPropertyPaths } from '../../provisioning/write-only-properties.js';
import { keyOrderFreeJson } from '../deploy-value-equality.js';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../secret-redaction/recorded-secrecy.js';
import { unsettledPropertiesOf } from '../../state/unsettled-properties.js';
import { ownValue } from '../../utils/own-keys.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../utils/display-safe.js';
import { sendableLeftovers } from './forward-leftovers.js';
import { classifyCcRemovals } from './replay-cc-removal-keep.js';

type Bag = Record<string, unknown>;

const heldBy = (bag: Bag | undefined, key: string): unknown =>
  bag === undefined ? undefined : ownValue(bag, key);

const plain = (value: unknown): string =>
  typeof value === 'object' && value !== null ? keyOrderFreeJson(value) : String(value);

/** What AWS held at each property whose removal it refuses, where the snapshot can prove it. */
export async function earlierValuesOfRefusedRemovals(input: {
  resourceType: string;
  restored: ResourceState;
  current: ResourceState;
  /** What the failed deploy sent. */
  removedFrom: Bag | undefined;
  revertVia: string | undefined;
}): Promise<ReadonlyMap<string, unknown>> {
  const { resourceType, restored, current, removedFrom, revertVia } = input;
  const snapshot = restored.observedProperties;
  if (
    snapshot === undefined ||
    restored.observedBaselineRefused === true ||
    // Another route can spell the value otherwise.
    (restored.provisionedBy ?? revertVia) !== revertVia
  ) {
    return new Map();
  }
  const { keep, secret, readbackOmitted } = classifyCcRemovals(
    resourceType,
    restored.properties,
    removedFrom,
    undefined,
    [restored, current],
    revertVia !== undefined && revertVia !== 'sdk',
    current
  );
  const unreadable = [
    ...(READ_ONLY_PATHS_SNAPSHOT.get(resourceType) ?? []),
    ...getSettledWriteOnlyPropertyPaths(resourceType),
  ];
  const marked = [
    restored.noEchoLeaves,
    restored.derivedSecretLeaves,
    restored.observedMaskedLeaves,
  ];
  // The snapshot does not show what an unfinished update was still changing.
  const unsettled = unsettledPropertiesOf(restored);
  const usable = [...keep, ...secret].filter((property) => {
    const earlier = heldBy(snapshot, property);
    return (
      !readbackOmitted.includes(property) &&
      !unsettled.has(property) &&
      !isCapturedEmpty(earlier) &&
      earlier !== '' &&
      !mentionsMask(earlier) &&
      !valueMentionsDynamicReference(earlier) &&
      !marked.some(
        (leaves) => Array.isArray(leaves) && leaves.some((at) => at?.[0] === property)
      ) &&
      !unreadable.some((path) => path[0] === property) &&
      !wasAccepted(property, input)
    );
  });
  if (usable.length === 0) return new Map();
  const createOnly = await getCreateOnlyPropertyPaths(resourceType);
  const found = usable.map((property) => ({
    path: [property],
    live: heldBy(removedFrom, property),
    earlier: heldBy(snapshot, property),
    sendable: true,
    secret: false,
  }));
  return new Map(
    sendableLeftovers(resourceType, found, createOnly).map(({ path, earlier }) => [
      path[0] as string,
      structuredClone(earlier),
    ])
  );
}

/** Whether the current snapshot holds a third value: a change accepted since the failed deploy. */
function wasAccepted(
  property: string,
  { restored, current, removedFrom }: Parameters<typeof earlierValuesOfRefusedRemovals>[0]
): boolean {
  const now = heldBy(current.observedProperties, property);
  return (
    now !== undefined &&
    ![restored.observedProperties, removedFrom].some(
      (bag) => plain(heldBy(bag, property)) === plain(now)
    )
  );
}

export const withValues = (
  record: ResourceState,
  values: ReadonlyMap<string, unknown>
): ResourceState =>
  values.size === 0
    ? record
    : { ...record, properties: { ...record.properties, ...Object.fromEntries(values) } };

function withoutKeys(bag: Bag | undefined, keys: ReadonlyMap<string, unknown>): Bag | undefined {
  if (bag === undefined || keys.size === 0) return bag;
  return Object.fromEntries(Object.entries(bag).filter(([key]) => !keys.has(key)));
}

/** The record of a revert that sent `values`, which its template does not declare. */
export const withoutValues = (
  record: ResourceState,
  values: ReadonlyMap<string, unknown>
): ResourceState =>
  values.size === 0
    ? record
    : { ...record, properties: withoutKeys(record.properties, values) ?? {} };

/**
 * What the failed update may have applied: a key a call accepted, or all of a late success. A value
 * live at any other key is not that deploy's, so the revert must not overwrite it.
 */
export function sentByFailedUpdate(
  current: ResourceState,
  op: { readonly attemptedProperties?: Bag | undefined },
  own: { readonly names: ReadonlySet<string>; readonly lateSuccess: boolean } | undefined
): Bag {
  const accepted = own?.names ?? unsettledPropertiesOf(current);
  const sent = Object.entries(op.attemptedProperties ?? {}).filter(
    ([key]) => own?.lateSuccess === true || accepted.has(key)
  );
  return { ...current.properties, ...Object.fromEntries(sent) };
}

interface RevertSend {
  readonly logicalId: string;
  readonly earlier: ReadonlyMap<string, unknown>;
  /** The record to restore, without `earlier`. */
  readonly record: ResourceState;
  readonly desired: Bag | undefined;
  readonly send: (desired: Bag) => Promise<ResourceUpdateResult | undefined>;
  /** Copies onto the record what AWS keeps of the failed deploy's. */
  readonly keep: (record: ResourceState) => Promise<ResourceState> | ResourceState;
  readonly refuseSecrets?: ((desired: Bag) => void) | undefined;
  readonly isInterrupted: (() => boolean) | undefined;
  readonly mask: (text: string) => string;
  readonly logger: { debug(message: string): void };
}

/** Sends the revert with `earlier`, or, where that fails, with what the record keeps instead. */
export async function sendEarlierOrKeep(revert: RevertSend): Promise<{
  result: ResourceUpdateResult | undefined;
  record: ResourceState;
  desired: Bag;
  /** `desired` as the record declares it. */
  template: Bag;
  /** What AWS took that the record does not declare. */
  beside: Bag;
  /** Properties the refused update may have moved. */
  unproven: ReadonlySet<string>;
}> {
  const { earlier, record, send, mask } = revert;
  const desired = revert.desired ?? {};
  try {
    const result = await send(desired);
    const effective = result?.effectiveProperties;
    return {
      result:
        result === undefined || effective === undefined || earlier.size === 0
          ? result
          : { ...result, effectiveProperties: withoutKeys(effective, earlier)! },
      record,
      desired,
      template: withoutKeys(desired, earlier)!,
      beside: Object.fromEntries(earlier),
      unproven: new Set(),
    };
  } catch (error) {
    if (earlier.size === 0 || revert.isInterrupted?.() === true) throw error;
    revert.logger.debug(
      safeMsg`Rollback: ${mask(revert.logicalId)}: the update sending the earlier ${mask([...earlier.keys()].join(', '))} failed: ${asIsMessage(mask(describeAwsFailure(error).detail))}.`
    );
    const kept = await revert.keep(record);
    const held = Object.entries(kept.properties ?? {}).filter(([key]) => earlier.has(key));
    const instead = { ...withoutKeys(desired, earlier), ...Object.fromEntries(held) };
    revert.refuseSecrets?.(instead);
    const result = await send(instead);
    return {
      result,
      record: kept,
      desired: instead,
      template: instead,
      beside: {},
      unproven: new Set(earlier.keys()),
    };
  }
}
