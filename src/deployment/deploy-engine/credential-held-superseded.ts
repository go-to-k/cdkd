import type { DeployEngine } from '../deploy-engine.js';
import type {
  HeldCredentialHolder,
  ResourceState,
  StackState,
  SupersededResourceRecord,
} from '../../types/state.js';
import { safeMsg } from '../../utils/display-safe.js';
import { shownLogicalId } from '../rollback-executor/messages.js';
import { heldCopyRemedy } from '../rollback-executor/credential-hold.js';
import { removeSuperseded } from '../superseded-resources.js';
import {
  credentialHolding,
  resourceGone,
  type CredentialHolding,
} from '../credential-holder-read.js';
import { sentOver } from './credential-sends.js';

/** The remedy when a holder cannot be checked (a nested stack's Output, an unreadable entry). */
const UNCHECKABLE_HOLDER_REMEDY =
  'cdkd keeps it in state and cannot check that reader. Once nothing reads the key, delete the ' +
  'kept key in IAM yourself, and the next deploy drops it';

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

/** A holder this check can read: anything malformed or partial is left to keep the copy. */
function wellFormed(holder: unknown): holder is HeldCredentialHolder {
  if (holder === null || typeof holder !== 'object') return false;
  const { logicalId, attribute, path, properties, mayStillApply } = holder as Record<
    string,
    unknown
  >;
  return (
    typeof logicalId === 'string' &&
    typeof attribute === 'string' &&
    (path === undefined || isStrings(path)) &&
    (properties === undefined || isStrings(properties)) &&
    (mayStillApply === undefined || mayStillApply === true)
  );
}

const checkable = (holder: unknown): boolean =>
  wellFormed(holder) && typeof holder.resourceType === 'string';

async function holding(
  engine: Pick<DeployEngine, 'providerRegistry' | 'stackRegion' | 'logger' | 'replacementRun'>,
  holder: unknown,
  entry: SupersededResourceRecord,
  live: Record<string, ResourceState>
): Promise<CredentialHolding> {
  if (!wellFormed(holder)) return 'unknown';
  const physicalId = typeof holder.physicalId === 'string' ? holder.physicalId : undefined;
  if (typeof holder.resourceType !== 'string' || physicalId === undefined) return 'unknown';
  const record = Object.hasOwn(live, holder.logicalId) ? live[holder.logicalId] : undefined;
  const handed = record?.physicalId === physicalId ? record.properties : undefined;
  const target = {
    logicalId: holder.logicalId,
    resourceType: holder.resourceType,
    physicalId,
    provisionedBy: holder.provisionedBy,
    properties: handed,
  };
  // A value this deploy wrote whole over the holder's position is never the copy's credential; a
  // completed write also settles an earlier update that might still have landed.
  if (sentOver(engine, { ...holder, physicalId })) return 'not-held';
  // A failed update still landing can write the credential after any read.
  if (holder.mayStillApply === true) {
    return (await resourceGone(target, engine)) ? 'not-held' : 'unknown';
  }
  const hold = entry.heldForCredentialReaders!;
  const verdict = await credentialHolding(
    { ...target, attribute: holder.attribute, path: holder.path },
    {
      logicalId: entry.logicalId,
      physicalId: entry.state.physicalId,
      newCredentialMacs: hold.macs,
      newCredentialMacBinding: hold.binding,
    },
    { region: engine.stackRegion, providerRegistry: engine.providerRegistry, logger: engine.logger }
  ).catch(() => 'unknown' as const);
  if (verdict !== 'unknown') return verdict;
  return (await resourceGone(target, engine)) ? 'not-held' : 'unknown';
}

/** Swaps `entry` in `host` for a copy whose holders are `remaining`, so a later deploy keeps the proof. */
function narrowHolders(
  host: Pick<StackState, 'supersededResources'>,
  entry: SupersededResourceRecord,
  remaining: unknown[]
): void {
  if (!Array.isArray(host.supersededResources)) return;
  const narrowed: SupersededResourceRecord = {
    ...entry,
    heldForCredentialReaders: {
      ...entry.heldForCredentialReaders!,
      holders: remaining as HeldCredentialHolder[],
    },
  };
  host.supersededResources = host.supersededResources.map((row) =>
    row === entry ? narrowed : row
  );
}

/**
 * The carried entries a rotated credential's holder may still read: kept unless every holder is
 * proven off the copy (a write this deploy declared over its value, a verbatim read that differs
 * twice unless its failed update may still land, or AWS reporting the holder gone twice). A holder proven off leaves the entry in `host`, so
 * the proof outlives this deploy. A copy AWS reports gone is dropped from `host` and never sent a
 * delete: an eventually consistent read can miss a live key. Reads nothing without a held entry.
 */
export async function credentialHeldCopies(
  engine: Pick<DeployEngine, 'providerRegistry' | 'stackRegion' | 'logger' | 'replacementRun'>,
  carried: readonly SupersededResourceRecord[],
  live: Record<string, ResourceState>,
  host?: Pick<StackState, 'supersededResources'>
): Promise<Set<SupersededResourceRecord>> {
  const held = carried.filter((entry) => entry.heldForCredentialReaders !== undefined);
  const kept = new Set<SupersededResourceRecord>();
  if (held.length === 0) return kept;
  await Promise.all(
    held.map(async (entry) => {
      const field = entry.heldForCredentialReaders as { holders?: unknown } | null;
      const holders: unknown[] = Array.isArray(field?.holders) ? field.holders : [];
      const verdicts = await Promise.all(
        holders.map((holder) => holding(engine, holder, entry, live))
      );
      if (holders.length > 0 && verdicts.every((verdict) => verdict === 'not-held')) return;
      kept.add(entry);
      const copyGone = await resourceGone(
        {
          logicalId: entry.logicalId,
          resourceType: entry.state.resourceType,
          physicalId: entry.state.physicalId,
          provisionedBy: entry.state.provisionedBy,
          properties: entry.state.properties,
        },
        engine
      );
      if (copyGone) {
        if (host !== undefined) removeSuperseded(host, entry);
        engine.logger.info(
          safeMsg`  The replaced copy of ${shownLogicalId(entry.logicalId)} is gone from AWS; cdkd no longer tracks it`
        );
        return;
      }
      const still = holders.filter((_, k) => verdicts[k] !== 'not-held');
      if (host !== undefined && still.length < holders.length) narrowHolders(host, entry, still);
      const names = [
        ...new Set(still.map((h) => (wellFormed(h) ? h.logicalId : undefined))),
      ].filter((id): id is string => id !== undefined);
      const shown =
        names.length > 0 ? names.map(shownLogicalId).join(', ') : 'a reader cdkd could not name';
      const uncheckable = still.length === 0 || still.some((h) => !checkable(h));
      engine.logger.warn(
        safeMsg`  ⚠ The replaced copy of ${shownLogicalId(entry.logicalId)} was not deleted: ` +
          safeMsg`${shown} may still read its credential. ` +
          safeMsg`${uncheckable ? UNCHECKABLE_HOLDER_REMEDY : heldCopyRemedy()}.`
      );
    })
  );
  return kept;
}
