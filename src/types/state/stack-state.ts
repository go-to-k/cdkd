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

  /**
   * A nested child migrated from CloudFormation: its CloudFormation stack name, which stays its
   * `AWS::StackName` because its resources were named from it.
   */
  migratedStackName?: string;

  /**
   * A stack migrated from CloudFormation: its CloudFormation StackId, which stays its
   * `AWS::StackId`, whole, because its resources were built from it.
   */
  migratedStackId?: string;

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

  /**
   * A destroy, or a deploy's removal or replacement deletes, that has not finished: its records may name resources it deleted. Malformed = every
   * record suspect; only a deploy whose reads settle every suspect clears it.
   */
  destroyUnsettled?: DestroyUnsettledMarker;

  lastModified: number;
}

export interface DestroyUnsettledMarker {
  since: number;
  /** Deletes sent and not settled at a force-quit; absent = every record is suspect. */
  inFlight?: string[];
  /** Set by a deploy that read every suspect: the ones left were read present. */
  checkedAt?: number;
  /** Only a deploy's deletes of resources removed from its template are suspect. */
  by?: 'deploy';
  /** Per suspect, when a delete of it was last sent; absent or partial = unknown for those ids. */
  markedAt?: Record<string, number>;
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
  /**
   * The token was resolved out of a parameter or a mapping. Absent where the template reads it
   * that way: the record is from a cdkd that sent the reference text itself.
   */
  throughParameter?: true;
  /**
   * Where a parameter's binding cut the secret's own edge whitespace: JSON pointer from the record
   * (from the output's value for an output) to the side cut. Absent = resolved as the secret holds it.
   */
  trimmedAt?: Record<string, TrimmedEdge>;
}

export type TrimmedEdge = 'lead' | 'trail' | 'both';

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

/** Who may still hold a kept rotated key's secret: names only, never a value or a hash. */
export interface HeldCredentialReaders {
  /** Informational: the readers whose operation started in the failed deploy. */
  holders: HeldCredentialHolder[];
  /** The IAM user a rollback kept because it owns this key: deleted only once the key is gone. */
  user?: { logicalId: string; userName: string };
  /** The key's owner's IAM UserId when held: only that user's listing proves the key deleted. */
  ownerUserId?: string;
}

export interface HeldCredentialHolder {
  logicalId: string;
  resourceType?: string;
  physicalId?: string;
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
   * v19+: a rotated access key a reader of the failed deploy may hold. Never deleted by cdkd but
   * by `cdkd destroy`; dropped once IAM reports the key gone. An older binary would delete it.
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
