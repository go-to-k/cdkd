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

const isNames = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((item) => typeof item === 'string' && item !== '');
const isOptionalId = (value: unknown): boolean =>
  value === undefined || (typeof value === 'string' && value !== '');

/** A holder this check can read: anything malformed or partial is left to keep the copy. */
function wellFormed(holder: unknown): holder is HeldCredentialHolder {
  if (holder === null || typeof holder !== 'object') return false;
  const {
    logicalId,
    attribute,
    path,
    properties,
    mayStillApply,
    physicalId,
    resourceType,
    tainted,
  } = holder as Record<string, unknown>;
  const provisionedBy = (holder as Record<string, unknown>)['provisionedBy'];
  return (
    typeof logicalId === 'string' &&
    logicalId !== '' &&
    typeof attribute === 'string' &&
    attribute !== '' &&
    isOptionalId(physicalId) &&
    isOptionalId(resourceType) &&
    (provisionedBy === undefined || provisionedBy === 'sdk' || provisionedBy === 'cc-api') &&
    (path === undefined || isNames(path)) &&
    (properties === undefined || isNames(properties)) &&
    // A position outside its recorded keys contradicts itself.
    (path === undefined || properties === undefined || properties.includes(path[0]!)) &&
    (mayStillApply === undefined || mayStillApply === true) &&
    (tainted === undefined || tainted === true)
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
  // A completed write whose value at the holder's position MACs unequal also settles an earlier
  // update that might still have landed.
  const identity = { logicalId: holder.logicalId, physicalId, resourceType: holder.resourceType };
  if (await sentOver(engine, holder, identity)) return 'not-held';
  // A failed update still landing, or a value that may embed the credential, defeats any read.
  if (holder.mayStillApply === true || holder.tainted === true) {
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

/** Narrows `entry`'s holders in `host` to `remaining`, so a later deploy keeps the proof. */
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

export interface HeldCopies {
  kept: Set<SupersededResourceRecord>;
  /** Each entry whose every holder was proven off, mapped to the row now in `host` without its hold. */
  released: Map<SupersededResourceRecord, SupersededResourceRecord>;
}

function releaseHold(
  host: Pick<StackState, 'supersededResources'>,
  entry: SupersededResourceRecord
): SupersededResourceRecord {
  if (!Array.isArray(host.supersededResources) || !host.supersededResources.includes(entry)) {
    return entry;
  }
  const { heldForCredentialReaders: _proven, ...rest } = entry;
  const released: SupersededResourceRecord = rest;
  host.supersededResources = host.supersededResources.map((row) =>
    row === entry ? released : row
  );
  return released;
}

// Kept unless every holder is proven off the copy; a copy AWS reports gone twice leaves `host`
// without a delete, since an eventually consistent read can miss a live key.
export async function credentialHeldCopies(
  engine: Pick<DeployEngine, 'providerRegistry' | 'stackRegion' | 'logger' | 'replacementRun'>,
  carried: readonly SupersededResourceRecord[],
  live: Record<string, ResourceState>,
  host?: Pick<StackState, 'supersededResources'>
): Promise<HeldCopies> {
  const held = carried.filter((entry) => entry.heldForCredentialReaders !== undefined);
  const kept = new Set<SupersededResourceRecord>();
  const released = new Map<SupersededResourceRecord, SupersededResourceRecord>();
  if (held.length === 0) return { kept, released };
  await Promise.all(
    held.map(async (entry) => {
      const field = entry.heldForCredentialReaders as { holders?: unknown } | null;
      const holders: unknown[] = Array.isArray(field?.holders) ? field.holders : [];
      const verdicts = await Promise.all(
        holders.map((holder) => holding(engine, holder, entry, live))
      );
      if (holders.length > 0 && verdicts.every((verdict) => verdict === 'not-held')) {
        // Saved even if the delete then fails: a later deploy cannot prove an unreadable holder again.
        if (host !== undefined) released.set(entry, releaseHold(host, entry));
        return;
      }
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
          safeMsg`  The replaced copy of ${shownLogicalId(entry.logicalId)} is gone from AWS; ` +
            'cdkd no longer tracks it'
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
          safeMsg`${uncheckable ? UNCHECKABLE_HOLDER_REMEDY : heldCopyRemedy(still)}.`
      );
    })
  );
  return { kept, released };
}
