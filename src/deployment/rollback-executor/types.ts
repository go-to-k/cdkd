import type { ReplacementAttempt } from '../../types/rollback-journal.js';
import type { OtherStackMembers } from '../other-stack-members.js';
import type { CcCreateHistory } from '../cc-create-keys.js';
import type { RolledBackCreate } from '../../state/name-generation.js';
import type { ForeignHolding } from './journaled-orphans.js';
import type { DeploymentEvent } from '../../types/deployment-events.js';
import type {
  ReferenceProvenance,
  ResourceState,
  StackOrphanRecord,
  SupersededResourceRecord,
} from '../../types/state.js';
import type { Logger } from '../../types/config.js';
import type { SurvivorIdentityRead } from '../../types/resource.js';
import type { ProviderRegistry } from '../../provisioning/provider-registry.js';
import { type PreDeleteSnapshotClients } from '../../provisioning/final-snapshot.js';
import { type RecordedSecretValues } from '../secret-redaction.js';
import type { NoEchoDeleteValues } from '../noecho-delete-reresolution.js';
import type { ReplayDeleteMarks } from './replay-delete-marks.js';

export interface CompletedOperation {
  logicalId: string;
  changeType: 'CREATE' | 'UPDATE' | 'DELETE';
  resourceType: string;
  /**
   * Rollback must delete via the layer the resource ran on (CC vs SDK); undefined means legacy SDK
   * semantics.
   */
  provisionedBy?: 'sdk' | 'cc-api' | undefined;
  previousState?: ResourceState | undefined;
  physicalId?: string | undefined;
  properties?: Record<string, unknown> | undefined;
  /**
   * The logical ids the op's new copy may read: its template dependencies at this deploy. ADDITIVE,
   * no `journalVersion` bump: absent (an older journal) or malformed means unknown.
   */
  reads?: readonly string[] | undefined;
  /**
   * Set on EVERY completed UPDATE, true only for deliberate Retain; absent means an older journal
   * (fall back to previousState's policy).
   */
  oldResourceRetained?: boolean | undefined;
  /**
   * 'kept'/'deferred': old resource is whole, may be re-adopted; 'unconfirmed': may still be
   * deleting, never re-adopt; absent: re-create.
   */
  oldResourceMaySurvive?: 'kept' | 'unconfirmed' | 'deferred' | undefined;
  oldResourceIdentity?: string | undefined;
  /**
   * Old type on a Type change; read through resolveReplacementOldType. Absent:
   * previousState.resourceType.
   */
  previousResourceType?: string | undefined;
  /**
   * false = updated in place even if physicalId changed (SQS QueuePolicy, SNS TopicPolicy);
   * absent: a changed id means replacement.
   */
  wasReplaced?: boolean | undefined;
  forwardUnsettledValues?: Record<string, unknown> | undefined;
  oldPhysicalIdLeftForCleanup?: true | undefined;
  /** The deploy sent the id this update moved off its `Delete` before it failed. */
  oldPhysicalIdDeleteSent?: true | undefined;
  /**
   * A rollback's delete of the copy this op made (`physicalId`) removed it or found it gone, so a
   * re-run seeds no copy left live for it. ADDITIVE, no `journalVersion` bump: absent says nothing.
   */
  copyDeleted?: true | undefined;
  updatePolicy?: Record<string, unknown> | undefined;
  /**
   * true: the old resource was deleted before the new create, so reversal deletes the new one
   * first (name/port collisions). Absent: create-first reversal.
   */
  oldDeletedBeforeCreate?: boolean | undefined;
  /**
   * The provider's re-create is an update to CloudFormation, so `UpdateReplacePolicy` keeps neither
   * copy. ADDITIVE, no `journalVersion` bump: absent is an older journal, reversed as before.
   */
  cfnUpdatesInPlace?: true | undefined;
  /**
   * The update called no provider, so a masked value its two records tell apart did not move.
   * ADDITIVE, no `journalVersion` bump: absent is an older journal, or an update that was sent.
   */
  nothingSent?: true | undefined;
  /**
   * This op's revert landed on a record with masked values: the unsettled marks it put there for
   * those it could not send back, which leave a re-run nothing to replay; empty for a revert on a copy
   * only an earlier run re-created (#9445). Dropped once a newer deploy
   * writes the resource. ADDITIVE, no `journalVersion` bump: absent says nothing.
   */
  maskedValuesLeft?: string[] | undefined;
  nameGeneration?: number | undefined;
  /**
   * On a credential rotation: whether anything may read the new copy's credential. ADDITIVE, no
   * `journalVersion` bump: absent is an older journal, whose rollback keeps the new copy.
   */
  readersPresent?: boolean | undefined;
  /**
   * Written `false` with `readersPresent`, set `true` (never cleared) when an op reading the new
   * copy's credential starts.
   */
  readerStarted?: boolean | undefined;
  /** The logical ids of those ops, for display only. */
  startedReaders?: string[] | undefined;
  /** This stack's Outputs that read the new copy's credential (a parent stack may hold it). */
  newCredentialOutputReads?: string[] | undefined;
  /**
   * A rollback reversed this replacement and a step save holding the restored record landed.
   * `newCopy` is `retained` once the reversal left the new copy live (its policy, a re-create
   * returning it, or a reader still using it), else `deleted`, a delete that fails included;
   * `newCopyDeleted` only once that delete landed or found the copy gone. `newCopyId` is that
   * copy's id when addressable, `oldCopy` whether it re-created or re-adopted the old one.
   * ADDITIVE, no `journalVersion` bump: absent is an older journal or an unstamped reversal,
   * which a re-run cannot tell from a deploy whose save never landed.
   */
  reversal?:
    | {
        newCopy: 'deleted' | 'retained';
        newCopyId?: string | undefined;
        oldCopy: 'recreated' | 'readopted';
        newCopyDeleted?: 'first' | 'after' | 'readopt' | 'gone' | undefined;
      }
    | undefined;
}

export interface PendingCloudControlRequest {
  requestToken: string;
  abandonedAt: number;
  /** AWS's clock, when it accepted the request; absent in an older journal. */
  acceptedAt?: number;
}

export interface PendingReplacementOf {
  physicalId: string;
  resourceType: string;
  deleted?: true | undefined;
}

export interface FailedOperation {
  logicalId: string;
  changeType: 'CREATE' | 'UPDATE' | 'DELETE';
  resourceType: string;
  provisionedBy?: 'sdk' | 'cc-api' | undefined;
  previousState?: ResourceState | undefined;
  physicalId?: string | undefined;
  /**
   * The logical ids the op's new copy may read: its template dependencies at this deploy. ADDITIVE,
   * no `journalVersion` bump: absent (an older journal) or malformed means unknown.
   */
  reads?: readonly string[] | undefined;
  /**
   * true: orphan proven created by the failed CREATE; false: may be owned by later activity, never
   * delete; absent: older journal, skip.
   */
  physicalIdRecoveredFromError?: boolean | undefined;
  createdResourceIdentity?: string | undefined;
  /** What a custom resource's Create carried, as `ResourceState` records it: the Delete repeats it. */
  typedPayloadLeaves?: ResourceState['typedPayloadLeaves'];
  customResourceStackId?: ResourceState['customResourceStackId'];
  /** Prove that today's template still reads the NoEcho value the Create sent. */
  maskedPropertyFingerprints?: ResourceState['maskedPropertyFingerprints'];
  maskedPropertyInputFingerprints?: ResourceState['maskedPropertyInputFingerprints'];
  deletionPolicy?: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate' | undefined;
  pendingCloudControlRequest?: PendingCloudControlRequest | undefined;
  pendingReplacementOf?: PendingReplacementOf | undefined;
  createdIdentifierUnique?: boolean | undefined;
  replacedPhysicalId?: string | undefined;
  replacedResourceType?: string | undefined;
  replacedResourceDeleted?: boolean | undefined;
  replacementOrphaned?: 'create-first' | 'delete-first' | undefined;
  oldDeletedBeforeCreate?: boolean | undefined;
  /**
   * A rollback re-created the deleted old copy under this id, which is also `physicalId`: the record
   * alone cannot tell the copy from the deleted one. Written only after AWS returned the create.
   */
  recreatedPhysicalId?: string | undefined;
  /**
   * Whether the failed create left its own copy under `physicalId`, whose identity the record may
   * hold. Absent: unknown, so no record identity proves a rollback's re-create.
   */
  forwardCopyLeft?: boolean | undefined;
  /**
   * Random per op: a rollback's re-create of the deleted old copy carries it as a tag, so a re-run
   * can prove a copy no saved record names is that re-create's. Absent: an older journal.
   */
  recreateToken?: string | undefined;
  nameGeneration?: number | undefined;
  nameTakenAtCreate?: true | undefined;
  nameHeldBy?: string | undefined;
  ownUpdateMarked?: true | undefined;
  /** AWS accepted a write of this UPDATE, and no unsettled mark says which keys it reached. */
  acceptedWrite?: true | undefined;
  /**
   * An SDK provider made the UPDATE and sent no delete of its resource, so a missing one was deleted
   * outside cdkd. `provisionedBy` is the record's route, not always the update's. Absent: unknown.
   */
  updatedViaSdk?: true | undefined;
  /**
   * The properties this UPDATE sent as changed. Two values the journal and the record both mask
   * look equal, so only this tells whether one was sent. Absent: unknown.
   */
  sentAsChanged?: string[] | undefined;
  /**
   * What the provider marked when a force-quit cut the UPDATE off: the saved record may lack it, and
   * marks in `previousState` are an earlier deploy's.
   */
  cutOffMarks?: Pick<ResourceState, 'unsettledProperties' | 'unsettledItems'> | undefined;
  /**
   * Resolved desired properties; without them a Cloud Control revert patch (previous-vs-attempted)
   * is empty.
   */
  attemptedProperties?: Record<string, unknown> | undefined;
  /** Where attemptedProperties sent a reference's value trimmed. Absent: nowhere, or unknown. */
  attemptedReferenceProvenance?: Record<string, ReferenceProvenance> | undefined;
  /**
   * attemptedProperties were for a replacement copy: the resource physicalId names never got them,
   * so a revert must not read them as what AWS holds.
   */
  replacementAttempt?: ReplacementAttempt | undefined;
  updatePolicy?: Record<string, unknown> | undefined;
}

export interface RollbackExecutorContext {
  ccCreateHistory?: CcCreateHistory;
  providerRegistry: ProviderRegistry;
  supersededResources?: readonly SupersededResourceRecord[] | undefined;
  survivorIdentities?: Map<string, SurvivorIdentityRead> | undefined;
  region: string;
  logger: Logger;
  recordEvent?: (event: Omit<DeploymentEvent, 'timestamp'>) => void;
  finalSnapshotClients?: PreDeleteSnapshotClients | undefined;
  /** Whether an older journal segment, not replayed yet, goes back to this copy. */
  restoredByOlderSegment?: ((copy: ResourceState) => boolean) | undefined;
  skipFinalSnapshot?: boolean | undefined;
  captureObservedState?: boolean | undefined;
  otherStacks?: OtherStackMembers | undefined;
  liveRecordsInMemory?: true | undefined;
  /** What the deploy wrote, as state saves it: its records in memory hold no mask or fingerprint. */
  forwardRecords?: Readonly<Record<string, ResourceState>> | undefined;
  /**
   * Whether this run made every attempt on the resource that is not settled yet. Set only by a
   * deploy's own rollback: a journal replayed later cannot name what a newer deploy sent.
   */
  ownsEveryAttempt?: ((logicalId: string) => boolean) | undefined;
  /** What this run's own update of a resource was sent; its record does not hold that yet. */
  sentReferences?: ((logicalId: string) => ReadonlyMap<string, string> | undefined) | undefined;
  /** The same for its input fingerprints. */
  sentInputs?: ((logicalId: string) => ReadonlyMap<string, string> | undefined) | undefined;
  deleteMarks?: ReplayDeleteMarks | undefined;
  beforeRevert?: ((logicalId: string) => Promise<void>) | undefined;
  afterSkip?: ((logicalId: string, sent: boolean) => Promise<void>) | undefined;
  noteSending?: ((logicalId: string) => void) | undefined;
  /** Set ONLY on an explicit --remove-protection flag, never by a deploy's automatic rollback. */
  removeProtection?: boolean | undefined;
  removeProtectionCommand?: 'destroy' | 'rollback' | undefined;
  /**
   * Set only when replaying an EARLIER run's journal; deletes of proven orphans then check holder
   * and identity first.
   */
  foreignHolder?:
    | ((resourceType: string, physicalId: string) => Promise<ForeignHolding>)
    | undefined;
  createdResourceHolder?:
    | ((resourceType: string, physicalId: string) => Promise<ForeignHolding>)
    | undefined;
  createdResourceRetryCommand?: string | undefined;
  orphanDeleteProven?: ReadonlySet<FailedOperation> | undefined;
  /** The logical id's record is another resource's: no remedy may name it. */
  recordNamesAnother?: boolean | undefined;
  /** The NoEcho values the journal holds only as a mask, for a custom resource's Delete. */
  noEchoDeleteValuesFor?:
    | ((logicalId: string, attempted: ResourceState) => Promise<NoEchoDeleteValues | undefined>)
    | undefined;
  /**
   * Replay re-resolves region-less {{resolve:...}} in `region`; refuse if it may come from one of
   * these producer regions.
   */
  importedProducerRegions?: readonly string[] | undefined;
  /** true: producer regions may be missing, so every region-less secret reference is refused. */
  producerRegionsIncomplete?: boolean | undefined;
  nestedChildRevert?: boolean | undefined;
  nestedChildStack?: string | undefined;
  logOnlyNeedlesFor?: ((logicalId: string) => RecordedSecretValues | undefined) | undefined;
  maskStackSecretNames?:
    | ((own: ReadonlyArray<RecordedSecretValues | undefined>) => (text: string) => string)
    | undefined;
  writtenThisRun?: readonly ResourceState[] | undefined;
}

export type RollbackActionKind =
  | 'delete'
  | 'delete-with-final-snapshot'
  | 'orphan-retain'
  | 'orphan-flag'
  | 'revert'
  | 'restore-policies'
  | 'reverse-replacement'
  | 'reverse-replacement-readopt'
  | 'skip-already-done'
  | 'skip-mismatch'
  | 'skip-absent'
  | 'refuse-replacement-routing'
  | 'refuse-stale-update'
  | 'unrecoverable-delete';

export type FailedOpActionKind =
  | 'revert-failed-update'
  | 'delete-failed-create'
  | 'delete-failed-create-with-final-snapshot'
  | 'orphan-failed-create-retain'
  | 'skip-failed-unknown'
  | 'skip-failed-noop'
  | 'skip-failed-replaced-deleted'
  | 'recreate-failed-replaced-deleted'
  | 'skip-failed-superseded'
  | 'skip-failed-mismatch'
  | 'skip-failed-absent'
  | 'skip-failed-type-change';

type PlannedRoute = {
  effectiveProvisionedBy: 'sdk' | 'cc-api' | undefined;
};

export interface FailedOpPlanItem extends PlannedRoute {
  op: FailedOperation;
  action: FailedOpActionKind;
}

export interface RollbackPlanItem extends PlannedRoute {
  op: CompletedOperation;
  action: RollbackActionKind;
  replacement: boolean;
  retainsNewResource: boolean;
  /** Set when a reader's op of the failed deploy started: the new key is kept, never deleted. */
  keptNewKeyCommand?: string;
  /** Readers whose revert is refused for the new key's secret: the new key stays the record. */
  keyStaysForReaders?: string[];
}

/**
 * Persist remainingFailedOps: a reverted op must never be re-issued, or its patch would undo
 * changes that no longer exist.
 */
export interface FailedOpReplayResult extends RollbackReplayResult {
  remainingFailedOps: FailedOperation[];
  /** Reverts sent that did not land whole: AWS may still hold part of the attempt. */
  unprovenReverts?: FailedOperation[];
  leftInPlace: number;
  skippedOps?: FailedOperation[];
  deletedOutsideOps?: FailedOperation[];
  movedUpstreams?: string[];
  /** Re-created ops the `destroyUnsettled` marker still names: journaled until the segment's settle. */
  settleAwaits?: FailedOperation[];
  /** Ops held unsent behind a replacement not restored: never re-created from their old record. */
  heldOps?: FailedOperation[];
  newCopyOf?: (op: FailedOperation) => 'none' | 'pending' | 'left';
}

export interface RollbackReplayResult {
  failures: number;
  /** The held set the run closed over its own replay order: a superset of the one it was given. */
  heldForNewer?: ReadonlySet<string>;
  /** Replacements whose record stays on the new copy: `failed` retried on a re-run, `left` kept. */
  unrestoredReplacements?: ReadonlyMap<string, 'failed' | 'left'>;
  warnings: number;
  /** Non-zero must keep the journal segment, else the record of never-reverted ops is lost. */
  skipped: number;
  interrupted: boolean;
  /** Callers must persist these onto StackState.orphans so the next deploy re-adopts them. */
  orphaned: StackOrphanRecord[];
  rolledBackCreates: RolledBackCreate[];
  /** Addresses of secrets whose regenerating restore failed. */
  unrestoredSecrets?: ReadonlySet<string>;
  revisionMoves?: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

/** Spelled locally: importing the CLI's copy would invert the layer direction. */
export const NESTED_STACK_RESOURCE_TYPE = 'AWS::CloudFormation::Stack';

export const nonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

export type OldTypeSources = Pick<
  CompletedOperation,
  'resourceType' | 'previousResourceType' | 'previousState'
>;
