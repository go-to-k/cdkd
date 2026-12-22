import type { DeployEngine } from '../deploy-engine.js';
import type {
  HeldCredentialHolder,
  ResourceState,
  StackState,
  SupersededResourceRecord,
} from '../../types/state.js';
import { displayStackName, safeMsg } from '../../utils/display-safe.js';
import { shownLogicalId } from '../rollback-executor/messages.js';
import { heldCopyReaderNames, heldCopyRemedy } from '../rollback-executor/credential-hold.js';
import { removeSuperseded } from '../superseded-resources.js';
import { resourceGone } from '../credential-holder-read.js';

const isNames = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((item) => typeof item === 'string' && item !== '');
const isOptionalId = (value: unknown): boolean =>
  value === undefined || (typeof value === 'string' && value !== '');

/** A holder this check can read: anything malformed or partial is left to keep the copy. */
function wellFormed(holder: unknown): holder is HeldCredentialHolder {
  if (holder === null || typeof holder !== 'object') return false;
  const { logicalId, attribute, path, properties, mayStillApply, physicalId, resourceType } =
    holder as Record<string, unknown>;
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
    (mayStillApply === undefined || mayStillApply === true)
  );
}

/**
 * Whether `holder` no longer exists: two NotFound reads of its recorded identity. Only a stack
 * resource with no recorded physical id may count as gone by its absence from `live`, which after
 * a successful deploy holds every template resource; a recorded one may be a retained removal.
 */
async function holderGone(
  engine: Pick<DeployEngine, 'providerRegistry'>,
  holder: unknown,
  live: Record<string, ResourceState>
): Promise<boolean> {
  if (!wellFormed(holder) || typeof holder.resourceType !== 'string') return false;
  const record = Object.hasOwn(live, holder.logicalId) ? live[holder.logicalId] : undefined;
  if (holder.physicalId === undefined) return record === undefined;
  return resourceGone(
    {
      logicalId: holder.logicalId,
      resourceType: holder.resourceType,
      physicalId: holder.physicalId,
      provisionedBy: holder.provisionedBy,
      properties: record?.physicalId === holder.physicalId ? record.properties : undefined,
    },
    engine
  );
}

/** Narrows `entry`'s holders in `host` to `remaining`: a deleted holder cannot be read again. */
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
  /** Each entry with every holder gone, mapped to its row now in `host`, hold dropped. */
  released: Map<SupersededResourceRecord, SupersededResourceRecord>;
}

function releaseHold(
  host: Pick<StackState, 'supersededResources'>,
  entry: SupersededResourceRecord
): SupersededResourceRecord {
  if (!Array.isArray(host.supersededResources) || !host.supersededResources.includes(entry)) {
    return entry;
  }
  const { heldForCredentialReaders: _gone, ...rest } = entry;
  const released: SupersededResourceRecord = rest;
  host.supersededResources = host.supersededResources.map((row) =>
    row === entry ? released : row
  );
  return released;
}

// Kept unless AWS reports every holder gone; a copy AWS reports gone twice leaves `host` without a
// delete, since an eventually consistent read can miss a live key.
export async function credentialHeldCopies(
  engine: Pick<DeployEngine, 'providerRegistry' | 'logger'>,
  stackName: string,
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
      const gone = await Promise.all(holders.map((holder) => holderGone(engine, holder, live)));
      if (holders.length > 0 && gone.every(Boolean)) {
        // Saved even if the delete fails: a later deploy cannot read a deleted holder again.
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
      const still = holders.filter((_, k) => !gone[k]);
      if (host !== undefined && still.length < holders.length) narrowHolders(host, entry, still);
      engine.logger.warn(
        safeMsg`  ⚠ ${displayStackName(stackName)}: the replaced copy of ${shownLogicalId(entry.logicalId)} ` +
          safeMsg`(access key id ${entry.state.physicalId}) was kept: ` +
          safeMsg`${heldCopyReaderNames(still)} may still read its secret. ` +
          safeMsg`${heldCopyRemedy(entry.state)}.`
      );
    })
  );
  return { kept, released };
}
