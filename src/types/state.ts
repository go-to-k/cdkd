/** Bump the version when an older binary ignoring or dropping a new field would be unsafe. */
export type StateSchemaVersion =
  | 1
  | 2
  | 3
  | 4
  | 5
  | 6
  | 7
  | 8
  | 9
  | 10
  | 11
  | 12
  | 13
  | 14
  | 15
  | 16
  | 17
  | 18
  | 19;
export const STATE_SCHEMA_VERSION_LEGACY: StateSchemaVersion = 1;
export const STATE_SCHEMA_VERSION_CURRENT: StateSchemaVersion = 19;
export const STATE_SCHEMA_VERSION_WITH_VERSION_ATTESTATION: StateSchemaVersion = 18;
export const STATE_SCHEMA_VERSION_WITH_NOECHO_MACS: StateSchemaVersion = 17;
export const STATE_SCHEMA_VERSION_WITHOUT_NOECHO_MACS: StateSchemaVersion = 16;

function carriesNoEchoValueMacs(record: unknown): boolean {
  return (
    record !== null &&
    typeof record === 'object' &&
    (record as { noEchoValueMacs?: unknown }).noEchoValueMacs !== undefined
  );
}

function carriesVersionAttestation(record: unknown): boolean {
  if (record === null || typeof record !== 'object') return false;
  const field = (record as { referenceProvenance?: unknown }).referenceProvenance;
  if (field === null || typeof field !== 'object') return false;
  return Object.values(field as object).some(
    (entry) =>
      entry !== null &&
      typeof entry === 'object' &&
      (entry as { versionsSent?: unknown }).versionsSent !== undefined
  );
}

export function stateSchemaVersionFor(state: StoredRecordHolder): StateSchemaVersion {
  let holdsCredentialCopy = false;
  const records = storedRecordsOf(state, (entry) => {
    holdsCredentialCopy ||=
      entry !== null &&
      typeof entry === 'object' &&
      (entry as { heldForCredentialReaders?: unknown }).heldForCredentialReaders !== undefined;
  });
  holdsCredentialCopy ||= records.some(
    (record) =>
      record !== null &&
      typeof record === 'object' &&
      (record as { heldForCredentialReaders?: unknown }).heldForCredentialReaders !== undefined
  );
  holdsCredentialCopy ||= Array.isArray(state.heldAccessKeys) && state.heldAccessKeys.length > 0;
  if (holdsCredentialCopy) return STATE_SCHEMA_VERSION_CURRENT;
  if (records.some(carriesVersionAttestation)) return STATE_SCHEMA_VERSION_WITH_VERSION_ATTESTATION;
  return records.some(carriesNoEchoValueMacs)
    ? STATE_SCHEMA_VERSION_WITH_NOECHO_MACS
    : STATE_SCHEMA_VERSION_WITHOUT_NOECHO_MACS;
}

export interface StoredRecordHolder {
  resources?: unknown;
  orphans?: unknown;
  supersededResources?: unknown;
  heldAccessKeys?: unknown;
}

export function storedRecordsOf(
  state: StoredRecordHolder,
  onSupersededEntry?: (entry: unknown) => void
): unknown[] {
  const records: unknown[] = [];
  if (state.resources !== null && typeof state.resources === 'object') {
    records.push(...Object.values(state.resources as object));
  }
  if (Array.isArray(state.orphans)) {
    for (const orphan of state.orphans as unknown[]) {
      records.push((orphan as { state?: unknown } | null)?.state);
    }
  }
  if (Array.isArray(state.supersededResources)) {
    for (const entry of state.supersededResources as unknown[]) {
      onSupersededEntry?.(entry);
      records.push((entry as { state?: unknown } | null)?.state);
    }
  }
  return records;
}

export const STATE_SCHEMA_VERSIONS_READABLE: readonly StateSchemaVersion[] = [
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19,
];

/**
 * read-only: a newer schema that only added ignorable fields; it must never be saved, or they are
 * dropped.
 */
export type StateRecordAccess =
  | { kind: 'writable' }
  | { kind: 'read-only'; version: number }
  | { kind: 'unsupported' };

export function classifyStateRecordAccess(
  version: unknown,
  minReaderVersion: unknown
): StateRecordAccess {
  if (version === undefined) return { kind: 'writable' };
  if ((STATE_SCHEMA_VERSIONS_READABLE as readonly unknown[]).includes(version)) {
    return { kind: 'writable' };
  }
  if (
    typeof version === 'number' &&
    Number.isSafeInteger(version) &&
    version > STATE_SCHEMA_VERSION_CURRENT &&
    (STATE_SCHEMA_VERSIONS_READABLE as readonly unknown[]).includes(minReaderVersion)
  ) {
    return { kind: 'read-only', version };
  }
  return { kind: 'unsupported' };
}

/** Enumerable symbol so `{ ...state }` carries it to saveState; JSON.stringify skips it. */
export const READ_ONLY_STATE_MARK: unique symbol = Symbol('cdkd.readOnlyStateVersion');

export function markReadOnlyState<T extends object>(state: T, version: number): T {
  Object.defineProperty(state, READ_ONLY_STATE_MARK, {
    value: version,
    enumerable: true,
    configurable: true,
    writable: false,
  });
  return state;
}

/** The version check also catches copies that lost the mark (structuredClone). */
export function readOnlyStateVersionOf(state: object): number | undefined {
  const marked = (state as { [READ_ONLY_STATE_MARK]?: unknown })[READ_ONLY_STATE_MARK];
  if (typeof marked === 'number') return marked;
  const version = (state as { version?: unknown }).version;
  if (typeof version === 'number' && version > STATE_SCHEMA_VERSION_CURRENT) return version;
  return undefined;
}

export type {
  StateImportEntry,
  StateOutputReadEntry,
  StackState,
  ReferenceProvenance,
  PendingMoveOut,
  RecordedConditionVerdict,
  StackOrphanRecord,
  SupersededResourceRecord,
  SupersededJournalSegment,
  HeldCredentialReaders,
  HeldCredentialHolder,
  HeldAccessKey,
} from './state/stack-state.js';
export type { ResourceState } from './state/resource-state.js';
export {
  hasUnverifiableParameterRefusal,
  hasReasonlessBaselineRefusal,
} from './state/resource-state.js';
export type {
  ChangeType,
  ResourceChange,
  AttributeChange,
  PropertyChange,
  PrefixRenameDirection,
} from './state/changes.js';
export {
  shouldRetainResource,
  isReadableBag,
  describeRegionValueKind,
  importableOutputKeys,
  acceptedCreateOnlyDropsOf,
  hasReadableExportSet,
  importableOutputs,
  exportNamesCarriedFrom,
  stackInstanceIdCarriedFrom,
  skippedOutputsCarriedFrom,
  orphansCarriedFrom,
  orphansAfterRollback,
} from './state/helpers.js';

export interface LockInfo {
  owner: string;

  timestamp: number;

  expiresAt: number;

  operation?: string;
}
