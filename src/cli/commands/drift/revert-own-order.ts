/**
 * AWS can answer a list a revert sent in an order of its own. The baseline takes that order, or the
 * next drift reports it, and a revert of the order alone changes nothing.
 */
import { isDeepStrictEqual } from 'node:util';
import { comparableRecordedValue } from '../../../deployment/deploy-engine/observed-capture-unapplied.js';
import type { Logger } from '../../../types/config.js';
import type { LockManager } from '../../../state/lock-manager.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import { stackInstanceIdCarriedFrom, type ResourceState } from '../../../types/state.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { displayIdent, safeMsg } from '../../../utils/display-safe.js';
import { defineOwnKey, hasOwnKey } from '../../../utils/own-keys.js';
import { inOrderOfSent, type RevertVerifyResult } from './revert-verify.js';

type Bag = Record<string, unknown>;

const topKeyOf = (path: string): string => path.split('.', 1)[0] ?? '';

/**
 * What AWS held before the revert at the keys of `paths` whose baseline can be reordered: a record
 * without one compares with the template, and a masked element cannot be matched with AWS's.
 */
export function orderableBefore(
  record: ResourceState,
  paths: readonly string[],
  awsBefore: Bag
): Bag | undefined {
  const baseline = record.observedProperties;
  if (baseline === undefined) return undefined;
  const out: Bag = {};
  for (const key of new Set(paths.map(topKeyOf))) {
    if (!hasOwnKey(baseline, key) || !comparableRecordedValue(baseline[key])) continue;
    defineOwnKey(out, key, awsBefore[key]);
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

/** `record` with its baseline in the order AWS shows; only recorded values are moved. */
export function withAwsOrder(record: ResourceState, live: Bag, before: Bag): ResourceState {
  const baseline = record.observedProperties;
  if (baseline === undefined) return record;
  const shown: Bag = {};
  for (const key of Object.keys(before)) {
    if (!hasOwnKey(live, key) || !hasOwnKey(baseline, key)) continue;
    if (comparableRecordedValue(baseline[key])) defineOwnKey(shown, key, live[key]);
  }
  const ordered = inOrderOfSent(record.resourceType, shown, baseline, before);
  return isDeepStrictEqual(ordered, baseline) ? record : { ...record, observedProperties: ordered };
}

/** Whether `now` still holds what `was` did when AWS was read, at the keys to reorder. */
function isAsRead(was: ResourceState, now: ResourceState, keys: Bag | undefined): boolean {
  const saved = (value: unknown): string | undefined => JSON.stringify(value);
  return (
    was.physicalId === now.physicalId &&
    Object.keys(keys ?? {}).every(
      (key) =>
        saved(was.properties?.[key]) === saved(now.properties?.[key]) &&
        saved(was.observedProperties?.[key]) === saved(now.observedProperties?.[key])
    )
  );
}

/** Saves the order AWS answered for what the revert sent. Answers why it could not, if it did not. */
export async function saveAwsOrder(
  stack: { stackName: string; region: string },
  asSent: NonNullable<RevertVerifyResult['asSent']>,
  deps: {
    stateBackend: Pick<S3StateBackend, 'getState' | 'saveState'>;
    lockManager: Pick<LockManager, 'acquireLock' | 'releaseLock'>;
    owner: string;
    logger: Pick<Logger, 'warn'>;
  },
  recorded: Readonly<Record<string, ResourceState>>
): Promise<string | undefined> {
  const { stackName, region } = stack;
  const reorder = (
    resources: Readonly<Record<string, ResourceState>>
  ): Record<string, ResourceState> => {
    const out: Record<string, ResourceState> = {};
    for (const { resource, live } of asSent) {
      const record = hasOwnKey(resources, resource.logicalId)
        ? resources[resource.logicalId]
        : undefined;
      if (record === undefined || resource.before === undefined) continue;
      const next = withAwsOrder(record, live, resource.before);
      if (next !== record) defineOwnKey(out, resource.logicalId, next);
    }
    return out;
  };
  // Most reverts change no order, and take no second lock.
  if (Object.keys(reorder(recorded)).length === 0) return undefined;
  if (!(await deps.lockManager.acquireLock(stackName, region, deps.owner, 'drift-revert'))) {
    return 'another run holds the lock of the stack';
  }
  try {
    const loaded = await deps.stateBackend.getState(stackName, region);
    const now = loaded?.state.resources;
    if (!loaded || !now) return undefined;
    // The read says nothing about a record another run has written since.
    const beforeOf = new Map(asSent.map(({ resource }) => [resource.logicalId, resource.before]));
    const own = Object.entries(now).filter(
      ([id, record]) => hasOwnKey(recorded, id) && isAsRead(recorded[id]!, record, beforeOf.get(id))
    );
    const reordered = reorder(Object.fromEntries(own));
    const skipped = Object.keys(reorder(now)).filter((id) => !hasOwnKey(reordered, id));
    const why =
      skipped.length === 0
        ? undefined
        : safeMsg`another run has changed the record of ${skipped.map((id) => displayIdent(id)).join(', ')} since`;
    if (Object.keys(reordered).length === 0) return why;
    // Every writer that rebuilds state outside a deploy drops `skippedOutputs`.
    const { skippedOutputs: _dropped, ...carried } = loaded.state;
    const newState = {
      ...carried,
      ...stackInstanceIdCarriedFrom(carried),
      resources: { ...carried.resources, ...reordered },
      lastModified: Date.now(),
    };
    await deps.stateBackend.saveState(stackName, region, newState, {
      expectedEtag: loaded.etag,
      ...(loaded.migrationPending && { migrateLegacy: true }),
    });
    return why;
  } finally {
    await deps.lockManager.releaseLock(stackName, region).catch((err: unknown) => {
      deps.logger.warn(
        safeMsg`Failed to release lock for ${stackName} (${region}): ${describeAwsFailure(err).detail}`
      );
    });
  }
}
