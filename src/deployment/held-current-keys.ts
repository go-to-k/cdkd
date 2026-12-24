import { heldRotationKey } from './credential-rotation-marks.js';

const ACCESS_KEY = 'AWS::IAM::AccessKey';

type State = { physicalId?: unknown } | null;
type Row = { state?: State; heldForCredentialReaders?: unknown } | null;

export function isHeldRow(row: unknown): boolean {
  return (row as Row)?.heldForCredentialReaders !== undefined;
}

/**
 * The access keys `state` records both as a row's current key and as held for readers: a rollback
 * saved the hold before its first step and never saved its result. Reads a malformed state
 * leniently.
 */
export function heldAndCurrentKeyIds(state: unknown): Set<string> {
  const { resources, supersededResources } = (state ?? {}) as Record<string, unknown>;
  const both = new Set<string>();
  if (!Array.isArray(supersededResources)) return both;
  const held = new Set<unknown>(
    supersededResources.filter(isHeldRow).map((row) => (row as Row)?.state?.physicalId)
  );
  if (held.size === 0 || resources === null || typeof resources !== 'object') return both;
  for (const record of Object.values(resources as Record<string, unknown>)) {
    const r = record as { resourceType?: unknown; physicalId?: unknown } | null | undefined;
    if (r?.resourceType !== ACCESS_KEY || typeof r.physicalId !== 'string') continue;
    if (held.has(r.physicalId)) both.add(r.physicalId);
  }
  return both;
}

/**
 * The held keys of `state` that say a rollback of `ops` never saved its result: each current one,
 * and each that a later journaled rotation, still current, replaced.
 */
export function unsavedHoldKeyIds(state: unknown, ops: readonly unknown[]): Set<string> {
  const { resources, supersededResources } = (state ?? {}) as Record<string, unknown>;
  const started = new Set(ops.map(heldRotationKey).filter((id) => id !== undefined));
  const ids = new Set([...heldAndCurrentKeyIds(state)].filter((id) => started.has(id)));
  if (!Array.isArray(supersededResources) || resources === null || typeof resources !== 'object') {
    return ids;
  }
  const held = new Set(
    supersededResources.filter(isHeldRow).map((row) => (row as Row)?.state?.physicalId)
  );
  const current = new Set(
    Object.values((resources ?? {}) as Record<string, State | undefined>).map((r) => r?.physicalId)
  );
  for (const op of ops as Array<{
    physicalId?: unknown;
    previousState?: { physicalId?: unknown };
  }>) {
    const old = op?.previousState?.physicalId;
    if (typeof old !== 'string' || old === op.physicalId || !current.has(op.physicalId)) continue;
    if (held.has(old) && started.has(old)) ids.add(old);
  }
  return ids;
}
