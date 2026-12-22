import type { StateSchemaVersion } from '../state.js';
import type { ResourceState } from './resource-state.js';

export interface StateImportEntry {
  sourceStack: string;
  sourceRegion: string;
  /** Redacted at persist: may hold a `{{resolve:...}}` expression or `***`. */
  exportName: string;
}

/**
 * Weak references: informational only, never block destroy. Cross-account RoleArn reads are not
 * recorded.
 */
export interface StateOutputReadEntry {
  /**
   * Redacted at persist, so it may match no live stack name; consumers must report such an entry,
   * not skip it.
   */
  sourceStack: string;
  sourceRegion: string;
  /** Redacted at persist. */
  outputName: string;
}

export interface StackState {
  /** A read-only loaded record can carry a newer version than the type allows. */
  version: StateSchemaVersion;

  /**
   * Oldest schema version that can safely read this record; absent = `version`, and writers omit
   * it when equal.
   */
  minReaderVersion?: StateSchemaVersion;

  stackName: string;

  region?: string;

  resources: Record<string, ResourceState>;

  outputs: Record<string, unknown>;

  imports?: StateImportEntry[];

  outputReads?: StateOutputReadEntry[];

  /**
   * Names `Fn::ImportValue` may bind. Undefined = unknown (every key); `[]` = none, so
   * re-resolving writers must emit it even when empty.
   */
  exportNames?: string[];

  /**
   * Unresolved output keys with input digests. State writers outside deploy must drop it (partial
   * destroy keeps it).
   */
  skippedOutputs?: Record<string, string>;

  parentStack?: string;

  parentLogicalId?: string;

  parentRegion?: string;

  /**
   * Retain-orphaned resources to re-adopt, state verbatim (not an AWS readback); every writer must
   * carry it forward. Secret-bearing: redact on persist.
   */
  orphans?: StackOrphanRecord[];

  /** Replaced resources still to delete. Secret-bearing: redact on persist. */
  supersededResources?: SupersededResourceRecord[];

  /**
   * Condition verdicts for `cdkd diff`. Only final and no-change saves write it, so a failed
   * deploy never leaves a stale verdict.
   */
  conditionVerdicts?: Record<string, RecordedConditionVerdict>;

  outputReferenceProvenance?: Record<string, Record<string, ReferenceProvenance>>;

  /**
   * Random id of this stack lifetime; absent = legacy, never mint one for an existing record.
   * Never log it.
   */
  stackInstanceId?: string;

  /**
   * Set only when the id is first minted: changing an existing stack's `AWS::StackId` tail
   * replaces every resource named from it.
   */
  stackIdFromInstance?: true;

  retiredNameGenerations?: Record<string, number>;

  /**
   * In-flight `cdkd refactor` moves; deploy and destroy refuse while present. Write the source
   * record first. Ids only.
   */
  pendingMovesOut?: PendingMoveOut[];

  terminationProtection?: true;

  nestedSsmNamesChecked?: true;

  nestedStackTags?: Record<string, Record<string, string>>;

  signalReceiverStackId?: string;

  /**
   * Journal segments a successful deploy superseded; written in the same save as the new baseline.
   * A failed deploy must never stamp.
   */
  supersededJournalSegments?: SupersededJournalSegment[];

  lastModified: number;
}

/** Metadata only: never store a secret value or a hash of one. */
export interface ReferenceProvenance {
  region?: string;
  versions?: string[];
  /**
   * Subset of `versions` that arrived through a read (GetAtt, Ref, cross-stack); literal spellings
   * never enter it.
   */
  readVersions?: string[];
  /**
   * `versions` was sent to AWS; persist the entry without its version arm BEFORE sending any other
   * version (schema v18).
   */
  versionsSent?: true;
}

export interface PendingMoveOut {
  from: string;
  toStack: string;
  toRegion: string;
  to: string;
  startedAt: number;
}

export interface RecordedConditionVerdict {
  verdict: boolean;
  fingerprint: string;
}

export interface StackOrphanRecord {
  logicalId: string;

  orphanedAt: number;

  state: ResourceState;
}

/** Only the copy's KMS keyed MAC and where each holder reads it: never a value or a hash. */
export interface HeldCredentialReaders {
  /** attribute -> `kms-hmac-sha256:<keyArn>:<base64>` */
  macs: Record<string, string>;
  /** The stack, region and producer logical id at the MAC (kept across a rename). */
  binding?: { stackName: string; region: string; logicalId: string };
  holders: HeldCredentialHolder[];
}

export interface HeldCredentialHolder {
  logicalId: string;
  resourceType?: string;
  physicalId?: string;
  provisionedBy?: 'sdk' | 'cc-api';
  attribute: string;
  /** The leaf holding exactly the credential; absent when composed, in a list, or unknown. */
  path?: string[];
  /** The top-level properties that may hold it; absent when unknown (no write can prove it off). */
  properties?: string[];
  /** Its failed update may still land the credential: a read proves nothing; a later write or gone does. */
  mayStillApply?: true;
  /** A write may have embedded the credential: only a clean audited write or gone proves it off. */
  tainted?: true;
}

export interface SupersededResourceRecord {
  logicalId: string;

  supersededAt: number;

  state: ResourceState;

  updateReplacePolicy?: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate';

  finalSnapshotIdentifier?: string;

  /**
   * Old resource's generation, without physical id (S3: `<region>|<CreationDate ISO>`), to avoid
   * deleting a new holder of the name.
   */
  identity?: string;

  /** Delete only once no stack importing this stack's outputs names it in its records. */
  heldForConsumers?: true;

  /**
   * v19+: a rotated credential copy a failed reader may hold. Deleted only once every holder is
   * proven to hold another value; an older binary ignoring it would delete the copy under them.
   */
  heldForCredentialReaders?: HeldCredentialReaders;

  forceDataDelete?: true;

  /** Only this recorded consent skips the snapshot; a later run's flag must not. */
  skipFinalSnapshot?: true;
}

export interface SupersededJournalSegment {
  timestamp: number;
  runId?: string;
}
