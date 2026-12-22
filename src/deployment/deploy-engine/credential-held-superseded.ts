import type { DeployEngine } from '../deploy-engine.js';
import type {
  HeldCredentialHolder,
  ResourceState,
  StackState,
  SupersededResourceRecord,
} from '../../types/state.js';
import { safeMsg } from '../../utils/display-safe.js';
import { shownLogicalId } from '../rollback-executor/messages.js';
import { HELD_COPY_REMEDY } from '../rollback-executor/credential-hold.js';
import { removeSuperseded } from '../superseded-resources.js';
import {
  credentialHolding,
  resourceGone,
  type CredentialHolding,
} from '../credential-holder-read.js';
import { sentAll } from './credential-sends.js';

/** The remedy when a holder cannot be checked (a nested stack's Output, an unreadable entry). */
const UNCHECKABLE_HOLDER_REMEDY =
  'cdkd keeps it in state and cannot check that reader. Once nothing reads the key, delete the ' +
  'kept key in IAM yourself, and the next deploy drops it';

function wellFormed(holder: unknown): holder is HeldCredentialHolder {
  if (holder === null || typeof holder !== 'object') return false;
  const { logicalId, attribute } = holder as Record<string, unknown>;
  return typeof logicalId === 'string' && typeof attribute === 'string';
}

async function holding(
  engine: Pick<DeployEngine, 'providerRegistry' | 'stackRegion' | 'logger' | 'replacementRun'>,
  holder: unknown,
  entry: SupersededResourceRecord,
  live: Record<string, ResourceState>
): Promise<CredentialHolding> {
  if (!wellFormed(holder)) return 'unknown';
  const physicalId = typeof holder.physicalId === 'string' ? holder.physicalId : undefined;
  const properties = Array.isArray(holder.properties)
    ? holder.properties.filter((key): key is string => typeof key === 'string')
    : undefined;
  // A value this deploy sent is never the superseded copy's credential.
  if (sentAll(engine, holder.logicalId, physicalId, properties)) return 'not-held';
  if (typeof holder.resourceType !== 'string' || physicalId === undefined) return 'unknown';
  const record = Object.hasOwn(live, holder.logicalId) ? live[holder.logicalId] : undefined;
  const handed = record?.physicalId === physicalId ? record.properties : undefined;
  const hold = entry.heldForCredentialReaders!;
  const verdict = await credentialHolding(
    {
      logicalId: holder.logicalId,
      physicalId,
      provisionedBy: holder.provisionedBy,
      attribute: holder.attribute,
      path: Array.isArray(holder.path) ? holder.path : undefined,
      resourceType: holder.resourceType,
      properties: handed,
    },
    {
      logicalId: entry.logicalId,
      physicalId: entry.state.physicalId,
      newCredentialMacs: hold.macs,
      newCredentialMacBinding: hold.binding,
    },
    { region: engine.stackRegion, providerRegistry: engine.providerRegistry, logger: engine.logger }
  ).catch(() => 'unknown' as const);
  if (verdict !== 'unknown') return verdict;
  const gone = await resourceGone(
    {
      logicalId: holder.logicalId,
      resourceType: holder.resourceType,
      physicalId,
      provisionedBy: holder.provisionedBy,
      properties: handed,
    },
    engine
  );
  return gone ? 'not-held' : 'unknown';
}

/**
 * The carried entries a rotated credential's holder may still read: kept unless every holder is
 * proven off the copy (a send this deploy, a verbatim read that differs twice, or AWS reporting the
 * holder gone). A copy AWS reports gone is dropped from `host` and never sent a delete: an
 * eventually consistent read can miss a live key. Reads nothing without a held entry.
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
      const names = [
        ...new Set(still.map((h) => (wellFormed(h) ? h.logicalId : undefined))),
      ].filter((id): id is string => id !== undefined);
      const shown =
        names.length > 0 ? names.map(shownLogicalId).join(', ') : 'a reader cdkd could not name';
      const uncheckable = still.some((h) => !wellFormed(h) || typeof h.resourceType !== 'string');
      engine.logger.warn(
        safeMsg`  ⚠ The replaced copy of ${shownLogicalId(entry.logicalId)} was not deleted: ` +
          safeMsg`${shown} may still read its credential. ` +
          safeMsg`${uncheckable ? UNCHECKABLE_HOLDER_REMEDY : HELD_COPY_REMEDY}.`
      );
    })
  );
  return kept;
}
