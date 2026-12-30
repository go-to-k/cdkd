import {
  failedNewerEntries,
  withFailedNewerReads,
  type FailedNewerReads,
} from '../../types/rollback-journal.js';
import { NoSuchKey } from '@aws-sdk/client-s3';
import type { RollbackJournalSegment, RestoredRecords } from '../../types/rollback-journal.js';
import { displaySafe } from '../../utils/display-safe.js';
import { UNRENDERABLE } from '../lock-contention-message.js';
import { carriedRestoredRecords } from '../newer-ids.js';

export function errorDetail(error: unknown): string {
  return (
    displaySafe(error instanceof Error ? error.message : error, { asciiOnly: true }) || UNRENDERABLE
  );
}

export function withoutFinalPeriod(text: string): string {
  return text.endsWith('.') ? text.slice(0, -1) : text;
}

export interface StackStateRef {
  stackName: string;
  region?: string;
}

/** Must not drift from the layout classification in `state-file-keys.ts`. */
export const LEGACY_KEY_DEPTH = 2;

export const NEW_KEY_DEPTH = 3;

export interface S3ClientOptions {
  region?: string;
  profile?: string;
  credentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
}

export interface VerifyBucketExistsOptions {
  /** Never set for an explicitly specified bucket: it was never probed. */
  existenceAlreadyProbed?: boolean;
}

/**
 * Without `s3:ListBucket` S3 reports a missing object as AccessDenied, so it reads as
 * `unreadable`, not `absent`.
 */
export type LegacyStateProbe =
  | { kind: 'absent' }
  | { kind: 'no-region' }
  | { kind: 'region'; region: string }
  | { kind: 'unreadable'; reason: string };

export function legacyProbeBelongsTo(probe: LegacyStateProbe, region: string): boolean {
  switch (probe.kind) {
    case 'region':
      return probe.region === region;
    case 'no-region':
      return true;
    case 'absent':
    case 'unreadable':
      return false;
  }
}

export const KEPT_AT_CLOCK_TOLERANCE_MS = 2_000;

export const ROLLBACK_JOURNAL_OBJECT_DESCRIPTION =
  'the rollback journal, whose `failedOperations[].attemptedProperties` records the properties of the failed write verbatim';

export const STACK_INSTANCE_OBJECT_DESCRIPTION =
  "the write-ahead stack instance id, from which a stack's generated resource names derive";

export const STATE_RECORD_OBJECT_DESCRIPTION =
  "the stack's state record, which carries every resource's recorded properties and attributes";

/** What tells apart two copies one physical id can name (`deployment/retained-copy-identity.ts`). */
export interface RetainedCopyIdentity {
  properties: Record<string, unknown>;
  provisionedBy?: 'sdk' | 'cc-api';
}

export interface RetainedResource {
  logicalId: string;
  resourceType: string;
  physicalId: string;
  /** Epoch ms. An entry without it is trusted by name alone. */
  keptAt?: number;
  /** An access key kept for readers when its stack's record went (an export). */
  heldForCredentialReaders?: true;
  /** Only on a type whose equal ids can name two copies; an entry without it is never proven one. */
  identity?: RetainedCopyIdentity;
}

function parseCopyIdentity(value: unknown): RetainedCopyIdentity | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { properties, provisionedBy } = value as Record<string, unknown>;
  if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) {
    return undefined;
  }
  return {
    properties: properties as Record<string, unknown>,
    ...((provisionedBy === 'sdk' || provisionedBy === 'cc-api') && { provisionedBy }),
  };
}

export function parseRetainedResources(body: string): RetainedResource[] | undefined {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const doc = value as { retainedVersion?: unknown; resources?: unknown };
  if (doc.retainedVersion !== 1 || !Array.isArray(doc.resources)) return undefined;
  const out: RetainedResource[] = [];
  for (const entry of doc.resources) {
    const e = entry as Partial<RetainedResource> | null;
    if (
      typeof e?.logicalId === 'string' &&
      typeof e.resourceType === 'string' &&
      typeof e.physicalId === 'string' &&
      e.physicalId !== ''
    ) {
      const identity = parseCopyIdentity(e.identity);
      out.push({
        logicalId: e.logicalId,
        resourceType: e.resourceType,
        physicalId: e.physicalId,
        ...(typeof e.keptAt === 'number' && Number.isFinite(e.keptAt) && { keptAt: e.keptAt }),
        ...(e.heldForCredentialReaders === true && { heldForCredentialReaders: true as const }),
        ...(identity !== undefined && { identity }),
      });
    }
  }
  return out;
}

export { REGISTRY_ROOT } from '../state-key-layout.js';

export function registryMarkerPrefix(body: string | undefined): string | undefined {
  if (body === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const prefix = (value as { prefix?: unknown }).prefix;
  if (typeof prefix !== 'string' || prefix.length > 1024) return undefined;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f<>]/.test(prefix)) return undefined;
  return prefix;
}

export function isConditionalConflict(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata
    ?.httpStatusCode;
  return name === 'ConditionalRequestConflict' || (status === 409 && name !== 'PreconditionFailed');
}

export function isConditionFailure(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata
    ?.httpStatusCode;
  return (
    name === 'PreconditionFailed' ||
    name === 'ConditionalRequestConflict' ||
    status === 412 ||
    status === 409
  );
}

export function isNoSuchKey(error: unknown): boolean {
  if (error instanceof NoSuchKey) return true;
  const name = (error as { name?: string } | null)?.name;
  return name === 'NoSuchKey';
}

/** Without this, removing a segment lets the attempts it superseded count as evidence again. */
export function carrySupersededIds(
  removed: RollbackJournalSegment,
  older: RollbackJournalSegment | undefined,
  /** The records of its ops the removed segment's rollback put back. */
  restored: RestoredRecords = removed.ownRestoredRecords ?? {},
  /** The ids of its failed ops left as AWS holds them (#9838): a drop, which replays none, leaves all. */
  leftFailed: Readonly<FailedNewerReads> = withFailedNewerReads({}, removed.failedOperations ?? [])
): void {
  if (older === undefined) return;
  const putBack = carriedRestoredRecords(removed, older, restored);
  addSupersededIds(older, [
    ...removed.operations.map((op) => op.logicalId),
    ...(removed.supersededLogicalIds ?? []),
  ]);
  const failed = [
    older.failedNewerReads,
    removed.failedNewerReads,
    leftFailed,
  ].reduce<FailedNewerReads>(
    (into, reads) => withFailedNewerReads(into, failedNewerEntries(reads)),
    {}
  );
  if (Object.keys(failed).length > 0) older.failedNewerReads = failed;
  if (Object.keys(putBack).length > 0) older.restoredRecords = putBack;
  else delete older.restoredRecords;
  const deleted = { ...older.deletedNewCopies, ...removed.deletedNewCopies };
  for (const op of removed.operations) {
    const when = op.reversal?.newCopy === 'deleted' ? op.reversal.newCopyDeleted : undefined;
    if (when !== undefined) deleted[op.logicalId] = when;
  }
  if (Object.keys(deleted).length > 0) older.deletedNewCopies = deleted;
}

export function addSupersededIds(segment: RollbackJournalSegment, ids: readonly string[]): void {
  const merged = new Set([...(segment.supersededLogicalIds ?? []), ...ids]);
  if (merged.size > 0) segment.supersededLogicalIds = [...merged];
  // A later write to an id voids the proof that it was put back.
  if (segment.restoredRecords === undefined) return;
  const added = new Set(ids);
  segment.restoredRecords = Object.fromEntries(
    Object.entries(segment.restoredRecords).filter(([id]) => !added.has(id))
  );
  if (Object.keys(segment.restoredRecords).length === 0) delete segment.restoredRecords;
}
