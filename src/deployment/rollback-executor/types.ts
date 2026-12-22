import type { CcCreateHistory } from '../cc-create-keys.js';
import type { RolledBackCreate } from '../../state/name-generation.js';
import type { ForeignHolding } from './journaled-orphans.js';
import type { DeploymentEvent } from '../../types/deployment-events.js';
import type {
  ResourceState,
  StackOrphanRecord,
  SupersededResourceRecord,
} from '../../types/state.js';
import type { CredentialRead } from '../credential-reads.js';
import type { CredentialMacBinding } from '../rotated-credential-macs.js';
import type { Logger } from '../../types/config.js';
import type { SurvivorIdentityRead } from '../../types/resource.js';
import type { ProviderRegistry } from '../../provisioning/provider-registry.js';
import { type PreDeleteSnapshotClients } from '../../provisioning/final-snapshot.js';
import { type RecordedSecretValues } from '../secret-redaction.js';

/**
 * Completed operation record for rollback tracking. Pushed by the deploy
 * engine in completion order, only after the operation succeeded, and
 * serialized verbatim into the rollback journal (issue #1183). Because
 * `ResourceState.properties` are post-intrinsic resolved values, replay
 * needs neither the template nor a synth.
 */
export interface CompletedOperation {
  /** Logical ID of the resource */
  logicalId: string;
  /** Type of change that was applied */
  changeType: 'CREATE' | 'UPDATE' | 'DELETE';
  /** Resource type (e.g., "AWS::S3::Bucket") */
  resourceType: string;
  /**
   * Provisioning layer the resource ran on. Load-bearing for rollback
   * dispatch — a CC-routed CREATE must roll back via the CC provider's
   * delete, NOT the SDK provider's (#614). Populated from the routing
   * decision (CREATE) or from the previous state (UPDATE / DELETE).
   * `undefined` falls back to legacy SDK semantics for legacy state.
   */
  provisionedBy?: 'sdk' | 'cc-api' | undefined;
  /** Previous resource state (for UPDATE rollback) */
  previousState?: ResourceState | undefined;
  /** Physical ID of newly created resource (for CREATE rollback) */
  physicalId?: string | undefined;
  /** Properties used for creation (for CREATE rollback / delete) */
  properties?: Record<string, unknown> | undefined;
  /**
   * Whether the deploy deliberately left the OLD physical resource alive
   * (`UpdateReplacePolicy: Retain`) instead of deleting it on a replacement
   * (issue [#2603](https://github.com/go-to-k/cdkd/issues/2603)).
   *
   * Stamped on EVERY completed UPDATE, not only a replacement: a plain
   * in-place update records `false`, leaving no old copy for the rollback
   * classifier to re-adopt or for Cloud Control to protect. Recording it
   * unconditionally is what keeps ABSENT meaning "written by a binary that
   * predates this field" and nothing else.
   *
   * The verdict the engine ACTED ON, recorded at the moment it acted, rather
   * than something `classifyRollbackOp` re-derives. The engine reads
   * `UpdateReplacePolicy` from the TEMPLATE being applied ("what is the user
   * applying now?"); the classifier used to read it from
   * `previousState.updateReplacePolicy` ("what did the last deploy record?"),
   * and those two answers differ on precisely the deploy that CHANGES the
   * attribute — in both directions, and the second is the worse one:
   *
   *   - ADDING `Retain`: old resource orphaned, previous state carries no
   *     policy → the classifier picked `reverse-replacement` and re-CREATED a
   *     resource that was still alive.
   *   - DROPPING `Retain`: old resource correctly deleted, previous state
   *     still carries `Retain` → the classifier picked
   *     `reverse-replacement-readopt` and pointed state at a physical id that
   *     no longer exists, with no re-create and nothing downstream to notice.
   *
   * ADDITIVE field, no `journalVersion` bump — same precedent as
   * `RollbackJournalSegment.failedOperations`. `undefined` means a journal
   * written by a pre-#2603 binary, where the old previous-state read is the
   * only information available and stays the fallback; every op a current
   * binary writes carries an explicit `true` / `false`, so the fallback is
   * unreachable for them.
   *
   * Set only for a DELIBERATE retention. A cleanup delete that failed, was
   * skipped, or was blocked by a failed final snapshot may also leave the old
   * resource alive, but the deploy cannot vouch for that — those record
   * `false` here and {@link oldResourceMaySurvive} beside it.
   */
  oldResourceRetained?: boolean | undefined;
  /**
   * go-to-k/cdkd#2631: the replacement's cleanup delete of the OLD resource
   * did not confirm it gone, so it may still exist. The reverse-replacement
   * replay then reads AWS for it before re-creating: reported gone, it is
   * re-created; still there, it is re-adopted only on `'kept'`; anything else
   * is refused (journal kept) rather than re-created blind, which would
   * duplicate it or collide with it. CloudFormation never reaches this
   * state: it deletes old resources only after the stack update succeeds.
   *
   * - `'kept'`: the delete was never sent (a failed final snapshot blocked
   *   it), or AWS refused it outright (`replacedDeleteFailureVerdict`): the resource
   *   is whole and is not being deleted.
   * - `'unconfirmed'`: any other failure or a provider skip. The delete may
   *   have been accepted and still be running (a waiter that gave up), so a
   *   live read cannot license re-adopting a resource about to disappear. So
   *   is a refusal after the provider's delete stripped the resource
   *   (`markDeleteStarted`, go-to-k/cdkd#4946): the survivor is not whole.
   * - `'deferred'` (go-to-k/cdkd#6374): the delete was not sent yet: a
   *   create-first replacement deletes the old resource in the deploy's
   *   cleanup phase, after every other change succeeded, as CloudFormation
   *   does. A deploy failing first leaves it whole, so a live read re-adopts
   *   it, like `'kept'`, without a warning.
   *
   * ADDITIVE, no `journalVersion` bump: absent (an older binary's journal,
   * or a delete that succeeded) keeps the re-create.
   */
  oldResourceMaySurvive?: 'kept' | 'unconfirmed' | 'deferred' | undefined;
  /**
   * go-to-k/cdkd#6621: beside a `'deferred'` verdict, the old resource's
   * generation as its provider's `replacedSurvivorIdentity` read it when the
   * deploy deferred its delete (an S3 bucket's `<region>|<CreationDate>`, no
   * name). The rollback re-adopts only a survivor reading the same. ADDITIVE:
   * absent (an older binary, an unanswered read) keeps the re-adopt.
   */
  oldResourceIdentity?: string | undefined;
  /**
   * The type of the resource that existed BEFORE this UPDATE — the state
   * record's `resourceType` (issue
   * [#2668](https://github.com/go-to-k/cdkd/issues/2668)).
   *
   * {@link resourceType} is the TEMPLATE's type, so on a `Type` change it names
   * only the NEW resource. A replacement has two halves with two types: the
   * replay re-creates the OLD resource through THIS type's provider and deletes
   * the new one through {@link resourceType}'s. Read through
   * `resolveReplacementOldType`, never directly.
   *
   * ADDITIVE, no `journalVersion` bump — same precedent as
   * {@link oldResourceRetained}: an older binary ignores it, and an ABSENT
   * value means a journal written before this field, for which
   * `previousState.resourceType` (the same value, journaled all along inside
   * the previous record) is the fallback.
   */
  previousResourceType?: string | undefined;
  /**
   * go-to-k/cdkd#4615: the provider's `wasReplaced` answer for an UPDATE that
   * ran through its `update()`. `false` means the resource was updated in
   * place even if its physical id changed (an SQS QueuePolicy's id is its
   * first queue, an SNS TopicPolicy's its topic list), so the rollback reverts
   * it in place. Absent (a replacement arm, or an older binary's journal):
   * a changed physical id still reads as a replacement.
   */
  wasReplaced?: boolean | undefined;
  /**
   * go-to-k/cdkd#8726: on an in-place UPDATE whose record left keys
   * unsettled, the resolved TEMPLATE value of each such key, redacted as
   * `attemptedProperties` is. The record holds the PREVIOUS value at a path
   * the update left unapplied (go-to-k/cdkd#7099), so a nested member only
   * this template declared is missing from it; the revert removes such a
   * member from what AWS holds once the forward write lands (go-to-k/cdkd#8724).
   * ADDITIVE, no `journalVersion` bump: absent (an older binary's journal,
   * or nothing left unsettled) leaves the record's values alone.
   */
  forwardUnsettledValues?: Record<string, unknown> | undefined;
  /**
   * go-to-k/cdkd#6120: the provider's `oldPhysicalIdLeftForCleanup` answer for
   * an UPDATE whose `update()` moved the resource to a new physical id and
   * left the old one live for the deploy's cleanup phase (a custom resource
   * whose handler answered a new `PhysicalResourceId`, #6117). The old id is
   * then still live when a rollback runs, so the reversal sends `update()` to
   * the NEW id with the old properties, as CloudFormation does, instead of
   * re-creating the old resource. ADDITIVE, no `journalVersion` bump: absent
   * (an older binary's journal) keeps the reverse-replacement arm.
   */
  oldPhysicalIdLeftForCleanup?: true | undefined;
  /**
   * go-to-k/cdkd#6457, on an UPDATE the deploy ran under `--update-policy`:
   * the template's `UpdatePolicy` handed to that update, so the revert of it
   * honors the same rollout (`revertUpdatePolicy` drops
   * `AutoScalingScheduledAction`, which CloudFormation ignores on a
   * rollback). Template values, never resolved. ADDITIVE, no
   * `journalVersion` bump: an older binary ignores it and reverts as before.
   */
  updatePolicy?: Record<string, unknown> | undefined;
  /**
   * go-to-k/cdkd#4690: the deploy deleted the OLD resource BEFORE it created
   * the new one (`--recreate-via-cc-api` / `--recreate-via-sdk-provider`, the
   * UPDATE-unsupported fallback, `--replace`'s delete-first fallback, or a
   * child lost with its re-created parent). The reversal then deletes the new
   * resource before re-creating the old one, mirroring that order: re-creating
   * first would collide with the new resource on a uniqueness constraint (an
   * ELBv2 listener's port) the name-holder proof cannot see.
   *
   * Stamped on every completed UPDATE. ADDITIVE, no `journalVersion` bump, as
   * {@link oldResourceRetained}: absent (an older binary's journal) keeps the
   * create-first reversal.
   */
  oldDeletedBeforeCreate?: boolean | undefined;
  /**
   * go-to-k/cdkd#5064 phase 2: on a completed replacement of a stack with an
   * instance id, the name generation its new resource was created at. A
   * rollback that restores the old record raises its high-water mark to it,
   * so the next replacement asks for a name the rolled-back copy never held.
   * ADDITIVE, no `journalVersion` bump: absent (a legacy stack, an older
   * binary's journal) raises nothing.
   */
  nameGeneration?: number | undefined;
  /**
   * On a replacement of a type with a create-only credential: attribute ->
   * KMS keyed MAC of the NEW copy's credential (`rotated-credential-macs.ts`),
   * never the value. ADDITIVE, no `journalVersion` bump.
   */
  newCredentialMacs?: Record<string, string> | undefined;
  /** The stack and region `newCredentialMacs` was bound to. */
  newCredentialMacBinding?: CredentialMacBinding | undefined;
  /** Names of this stack's Outputs that read the new copy's credential (a parent stack may hold it). */
  newCredentialOutputReads?: string[] | undefined;
  /** Where its template reads a credential this deploy rotated, positions only. ADDITIVE. */
  credentialReads?: CredentialRead[] | undefined;
}

/**
 * Record of the resource operation that FAILED mid-deploy (issue #1198).
 * At most a handful per journal segment (usually one — the op whose failure
 * stopped the deploy; concurrent siblings can add more). Unlike a
 * {@link CompletedOperation}, the operation did NOT complete, so the remote
 * state of the resource is unknown — reverting it is opt-in
 * (`cdkd rollback --revert-failed`).
 */
/** A journaled abandoned Cloud Control CREATE (go-to-k/cdkd#3252). */
export interface PendingCloudControlRequest {
  /** The `RequestToken` Cloud Control returned for the CREATE. */
  requestToken: string;
  /** Local epoch ms at which cdkd stopped waiting. */
  abandonedAt: number;
}

/** go-to-k/cdkd#8770: the record a pending replacement CREATE replaces. */
export interface PendingReplacementOf {
  physicalId: string;
  resourceType: string;
  /** The replacement deleted it before the create (delete-first). */
  deleted?: true | undefined;
}

export interface FailedOperation {
  /** Logical ID of the resource */
  logicalId: string;
  /** Type of change that was being applied when it failed */
  changeType: 'CREATE' | 'UPDATE' | 'DELETE';
  /** Resource type (e.g., "AWS::S3::Bucket") */
  resourceType: string;
  /** Provisioning layer the op was routed through (see CompletedOperation). */
  provisionedBy?: 'sdk' | 'cc-api' | undefined;
  /** Pre-op resource state (UPDATE / DELETE; undefined for CREATE). */
  previousState?: ResourceState | undefined;
  /**
   * Physical ID at op start, if one was known. Undefined for an ordinary
   * failed CREATE; set on one whose provider proved its create call had
   * returned before the failure ({@link physicalIdRecoveredFromError}).
   */
  physicalId?: string | undefined;
  /**
   * `true` when {@link physicalId} is the resource a failed CREATE made
   * before it failed, proved by the provider's `markCreatedBeforeFailure`
   * (go-to-k/cdkd#1710). No state record holds that resource, so it is what
   * separates "delete the orphan" from #1198's "a previous `--revert-failed`
   * already removed it": both are a physical id with no state record. Absent
   * on a journal an older binary wrote, which keeps the skip. `false` is
   * `demoteSupersededOrphans`'s verdict that later activity may own the
   * resource: skipped with a warning, never deleted.
   */
  physicalIdRecoveredFromError?: boolean | undefined;
  /**
   * go-to-k/cdkd#4655: the provider's `resourceIdentity` token for
   * {@link physicalId}, read right after the failed CREATE (best-effort;
   * absent when the provider has none or the read failed). A successful
   * deploy deletes a name-keyed orphan only when the live token still equals
   * it. ADDITIVE, no `journalVersion` bump: an older binary ignores it.
   */
  createdResourceIdentity?: string | undefined;
  /**
   * The template's `DeletionPolicy`, journaled with
   * {@link physicalIdRecoveredFromError} (go-to-k/cdkd#1710): the orphan has
   * no state record to read the policy off, and a plain delete would destroy
   * what `Retain` / `Snapshot` promised to keep.
   */
  deletionPolicy?: 'Delete' | 'Retain' | 'Snapshot' | 'RetainExceptOnCreate' | undefined;
  /**
   * go-to-k/cdkd#3252: a Cloud Control CREATE whose wait cdkd abandoned. The
   * next deploy, destroy or rollback re-polls the token before acting
   * (`src/deployment/cc-pending-requests.ts`): a create that made its resource
   * turns this op into a proven orphan, one that made nothing drops the field,
   * and one still unknown refuses the command. Only on a CREATE with no
   * physical id. ADDITIVE, no `journalVersion` bump: an older binary ignores it.
   */
  pendingCloudControlRequest?: PendingCloudControlRequest | undefined;
  /**
   * go-to-k/cdkd#8770: beside {@link pendingCloudControlRequest}, the record a
   * REPLACEMENT's abandoned CREATE was replacing. The settle that turns the op
   * into a proven orphan writes these as `replacedPhysicalId` /
   * `replacedResourceType` / `replacedResourceDeleted`, so it is a replacement
   * orphan like a provider-proven one. ADDITIVE, no `journalVersion` bump.
   */
  pendingReplacementOf?: PendingReplacementOf | undefined;
  /**
   * go-to-k/cdkd#3252: on a Cloud Control proven orphan, `true` when its
   * settle proved the identifier unique — a component AWS minted (a
   * `readOnlyProperties` field of the type's `primaryIdentifier`) that names
   * nothing the CREATE sent — so no later resource can hold it. The
   * alternative to {@link createdResourceIdentity} as the proof a delete
   * needs (`orphanNeedsIdentity`). ADDITIVE, no `journalVersion` bump.
   */
  createdIdentifierUnique?: boolean | undefined;
  /**
   * go-to-k/cdkd#4604: set, with {@link replacedResourceType}, on a proven
   * orphan journaled beside a failed replacement UPDATE — the NEW resource the
   * replacement's create made before failing. The state record under the same
   * logical id is the resource that replacement was replacing; while it still
   * names this physical id and type it is not a later owner of the orphan, so
   * the classifier does not read it as a mismatch, and no arm acting on the
   * orphan touches that record.
   */
  replacedPhysicalId?: string | undefined;
  /** The type of the record {@link replacedPhysicalId} names. */
  replacedResourceType?: string | undefined;
  /**
   * `true` when the replacement deleted the resource {@link replacedPhysicalId}
   * names (or found it gone) before its create ran: the record names a
   * resource that no longer exists, which the failed UPDATE's rollback warns
   * about instead of settling as a no-op.
   */
  replacedResourceDeleted?: boolean | undefined;
  /**
   * go-to-k/cdkd#4604, on a failed replacement UPDATE: its create made the new
   * resource, journaled beside it as a replacement orphan, so this op applied
   * nothing to the record it names (`create-first`: the old resource is
   * untouched; `delete-first`: the replacement removed it). Read without the
   * orphan's entry, which an interrupted rollback can settle alone.
   */
  replacementOrphaned?: 'create-first' | 'delete-first' | undefined;
  /**
   * go-to-k/cdkd#4690, on a failed UPDATE: the deploy deleted the old resource
   * before the create that failed, so the record it names is gone. The
   * rollback's delete-first guard counts it among the resources the segment
   * took away. Absent on an older binary's journal; ADDITIVE, no bump.
   */
  oldDeletedBeforeCreate?: boolean | undefined;
  /**
   * go-to-k/cdkd#5064 phase 2, on a stack with an instance id: the name
   * generation the failed op's create asked for. On a replacement UPDATE a
   * `--revert-failed` raises the record's high-water mark to it, since the
   * create may have made a resource under that name; on a CREATE the settle
   * of an abandoned Cloud Control create recognizes the name by it
   * (`ccIdentifierIsUnique`). ADDITIVE, no bump.
   */
  nameGeneration?: number | undefined;
  /**
   * go-to-k/cdkd#7367, on a CREATE with no physical id: AWS refused the create
   * because the name is already taken (`isNameCollisionErrorFrom`, never a
   * replayed attempt's collision). Recorded at failure
   * time because a later `cdkd rollback` reads only the journal. ADDITIVE, no
   * `journalVersion` bump: absent keeps the generic manual-delete advice.
   */
  nameTakenAtCreate?: true | undefined;
  /**
   * Beside {@link nameTakenAtCreate}: the logical id of THIS stack's record
   * that holds the name the create sent (a construct renamed with an explicit
   * name), which the advice names as not to be deleted.
   */
  nameHeldBy?: string | undefined;
  /**
   * go-to-k/cdkd#8662, on an UPDATE: the failed update's own call reached AWS
   * and marked keys unsettled (this run's marks were not empty). A later
   * `cdkd rollback --revert-failed` that finds the resource gone reads it as
   * that update's own removal and re-creates it, as the automatic rollback
   * decides on the run's marks: the record alone cannot tell a re-marked
   * earlier name from none. ADDITIVE, no `journalVersion` bump: absent (an
   * older binary's journal) leaves the record's names to decide.
   */
  ownUpdateMarked?: true | undefined;
  /**
   * The intrinsic-RESOLVED desired properties the failed op attempted to
   * apply, if resolution got that far. Load-bearing for the revert: a
   * Cloud-Control-routed revert patches previous-vs-attempted, so without
   * this the patch would be empty and the revert a no-op.
   */
  attemptedProperties?: Record<string, unknown> | undefined;
  /**
   * go-to-k/cdkd#6457, on an UPDATE the deploy ran under `--update-policy`:
   * the template's `UpdatePolicy` handed to that update, so the revert of it
   * honors the same rollout (`revertUpdatePolicy` drops
   * `AutoScalingScheduledAction`, which CloudFormation ignores on a
   * rollback). Template values, never resolved. ADDITIVE, no
   * `journalVersion` bump: an older binary ignores it and reverts as before.
   */
  updatePolicy?: Record<string, unknown> | undefined;
  /**
   * On an UPDATE: where its template properties read another resource's
   * create-only credential (`credential-reads.ts`), positions only. ADDITIVE,
   * no `journalVersion` bump: absent (an older binary's journal) is unknown.
   */
  credentialReads?: CredentialRead[] | undefined;
  /**
   * On an UPDATE: its write may still apply after the failure (a call the deadline abandoned, a
   * force quit mid-write, or keys still moving). ADDITIVE: absent is settled.
   */
  updateMayStillApply?: true | undefined;
}

/** Collaborators the executor needs (no synth-side dependencies). */
export interface RollbackExecutorContext {
  /** Copies outside the live resources map that a CC re-create must leave alone. */
  ccCreateHistory?: CcCreateHistory;
  providerRegistry: ProviderRegistry;
  /**
   * go-to-k/cdkd#6399: the state's `supersededResources` when the replay
   * started, set by the replays of a journal a LATER deploy may have
   * followed (`cdkd rollback`, a nested child's revert). A `'deferred'` op
   * re-adopts on an unanswered survivor read only while an entry still names
   * its old resource: a later deploy's cleanup that deleted it dropped the
   * entry. Absent (the in-process rollback, whose own deploy sent no
   * cleanup) keeps the re-adopt.
   */
  supersededResources?: readonly SupersededResourceRecord[] | undefined;
  /**
   * go-to-k/cdkd#6621: who held each S3-like survivor's old id before the
   * replay applied any op (`snapshotSurvivorIdentities`), keyed by
   * `survivorKey`. Absent or without an entry: the probe reads live.
   */
  survivorIdentities?: Map<string, SurvivorIdentityRead> | undefined;
  /** Region the resources live in — threaded into each provider delete. */
  region: string;
  logger: Logger;
  /**
   * Optional structured-event sink. The command wires a
   * `DeploymentEventsStore`; the in-process engine forwards its own
   * best-effort recorder. `undefined` disables event emission.
   */
  recordEvent?: (event: Omit<DeploymentEvent, 'timestamp'>) => void;
  /**
   * Region-pinned AWS clients for the `PRE_DELETE_SNAPSHOT_TYPES` snapshot
   * calls a `DeletionPolicy: Snapshot` CREATE rollback makes (issue #1358).
   * Structurally satisfied by `AwsClients`. Absent falls back to the
   * `getAwsClients()` process-global — see
   * `prepareCreateRollbackFinalSnapshot` for why pinning matters.
   */
  finalSnapshotClients?: PreDeleteSnapshotClients | undefined;
  /**
   * `--skip-final-snapshot`: delete a `DeletionPolicy: Snapshot` rolled-back
   * CREATE WITHOUT its final snapshot (explicit data-loss opt-out). Mirrors
   * `DeployEngineOptions.skipFinalSnapshot`.
   */
  skipFinalSnapshot?: boolean | undefined;
  /**
   * go-to-k/cdkd#6526: `false` under `cdkd deploy --no-capture-observed-state`
   * (`DeployEngineOptions.captureObservedState`), so the automatic rollback
   * skips the drift-baseline re-read after an in-place revert, as the deploy
   * skips its own capture. Absent (`cdkd rollback`, which has no such flag)
   * reads as `true`.
   */
  captureObservedState?: boolean | undefined;
  /**
   * go-to-k/cdkd#8832: set only by a deploy's AUTOMATIC rollback, whose live
   * records are the in-memory ones the deploy just wrote (a masked leaf there
   * carries no text fingerprint until the save). `cdkd rollback` reads saved
   * records, which do.
   */
  liveRecordsInMemory?: true | undefined;
  /**
   * `--remove-protection`: a failed CREATE's resource, and under `cdkd
   * rollback` one a completed CREATE made, is deleted with its deletion /
   * termination protection turned off first (go-to-k/cdkd#4678).
   * Set ONLY on an explicit flag: by the `cdkd destroy` / `cdkd state destroy`
   * journal sweep and by `cdkd rollback --remove-protection` (with or without
   * `--revert-failed`). A deploy's automatic rollback and its success settle
   * never set it, so they never strip a protection the user did not ask to
   * remove: a nested child's revert under a deploy's automatic rollback never
   * sets it; under `cdkd rollback --remove-protection` the child replay does
   * (go-to-k/cdkd#4703).
   */
  removeProtection?: boolean | undefined;
  /**
   * go-to-k/cdkd#8636: the command whose `--remove-protection` reaches a failed
   * CREATE this replay could not delete, which the journal keeps: `destroy`
   * for the `cdkd destroy` / `cdkd state destroy` journal sweep, `rollback`
   * for `cdkd rollback`. A protection refusal's line names it. Absent (a
   * deploy's automatic rollback), the line names the console.
   */
  removeProtectionCommand?: 'destroy' | 'rollback' | undefined;
  /**
   * Who else holds a journaled orphan (`makeForeignHolderScan`, scoped to this
   * stack). Its presence marks a replay of a journal an EARLIER run wrote: the
   * delete of a journaled proven orphan then first asks it, and the live
   * identity (go-to-k/cdkd#4696, #4658). A `held` answer or a disproven
   * identity is a warned skip; an `unreadable` answer or a failed identity
   * read keeps the op in the journal for a re-run. Supplied by `cdkd
   * rollback`, the `cdkd destroy` journal sweep and the success settle; the
   * nested child replay sets it only under `cdkd rollback --remove-protection`
   * (go-to-k/cdkd#4703) and replays completed ops alone. A deploy's automatic
   * rollback supplies none: it runs inside the failed deploy, over that
   * attempt's own operations only, while the deploy still holds the stack's
   * lock, so no later cdkd command (an import into another stack) can come
   * between the create and its delete; and its in-process identity is
   * best-effort (absent for a provider without `resourceIdentity`). `--remove-protection` strips protection only from an
   * orphan these checks cleared (go-to-k/cdkd#4678).
   */
  foreignHolder?:
    | ((resourceType: string, physicalId: string) => Promise<ForeignHolding>)
    | undefined;
  /**
   * go-to-k/cdkd#4705: who else holds a resource the failed deploy created,
   * asked by a deploy's AUTOMATIC rollback (`performRollback`, its only
   * setter) before it deletes a completed CREATE or a proven failed-CREATE
   * orphan. A create can be handed a resource that already existed under its
   * generated name, so the same stack under another state prefix may own it
   * (`DeployEngineOptions.crossPrefixHolder` only). `held` or `unreadable`
   * keeps the resource: a skip, which keeps the journal and warns.
   */
  createdResourceHolder?:
    | ((resourceType: string, physicalId: string) => Promise<ForeignHolding>)
    | undefined;
  /**
   * The pasteable `cdkd rollback` (with the run's account flags) that finishes
   * a rollback {@link createdResourceHolder} kept a resource from because its
   * check failed (a `retryable` answer). Set with it, by `performRollback`.
   */
  createdResourceRetryCommand?: string | undefined;
  /**
   * The journaled orphans the success settle already proved deletable (holder
   * scan and identity, go-to-k/cdkd#4655): the replay's delete does not ask
   * them again.
   */
  orphanDeleteProven?: ReadonlySet<FailedOperation> | undefined;
  /**
   * The PRODUCER regions this stack's persisted cross-stack reads name --
   * `StackState.imports[].sourceRegion` plus `StackState.outputReads[].sourceRegion`,
   * as produced by `producerRegionsFromState` (issue
   * [#2057](https://github.com/go-to-k/cdkd/issues/2057)).
   *
   * Read ONLY by `classifyReplaySecretRegion`, and only to answer one
   * question: could a region-LESS `{{resolve:...}}` expression in a replayed bag
   * have come from a region other than {@link RollbackExecutorContext.region}?
   * Since #1934 a cross-stack consumer resolves a redacted secret expression in
   * the PRODUCER's region and then records the PRODUCER's spelling into its own
   * state -- and that spelling carries no region. The replay here rebuilds its
   * resolver from `region` alone, so without this list it re-resolves the
   * producer's expression against the consumer's region and writes whatever a
   * same-named secret holds THERE onto a live resource.
   *
   * A list rather than a boolean because the refusal message has to NAME the
   * regions the user must reconcile; empty / absent means "no cross-stack read
   * on record", which is the overwhelmingly common case and leaves the replay
   * behaviourally unchanged.
   *
   * BOTH CALLERS PASS IT, and how each derives it differs in a way that
   * matters:
   *
   *  - `cdkd rollback` (`src/cli/commands/rollback.ts`) passes
   *    `producerRegionsFromState(baseState)` — whatever the last save
   *    persisted.
   *  - `rollbackExecutorContext(deps, previousState, stackName)` (`deploy-engine/rollback/context.ts`) passes the UNION
   *    of the pre-deploy snapshot and THIS session's `recordedImports` /
   *    `recordedOutputReads` (`crossStackReadsForPartialSave`). That union is
   *    not belt-and-braces: a rollback journal exists only after a FAILED
   *    deploy, and until the same review round fixed it every non-success save
   *    persisted the PRE-deploy snapshot alone — so the cross-region read a
   *    failing deploy INTRODUCED was never on record, this list came back
   *    empty, and the refusal was inert on precisely the deploy that needs it.
   *
   * The ARN-named arm needs no list at all and is live regardless of either.
   */
  importedProducerRegions?: readonly string[] | undefined;
  /**
   * `true` when {@link importedProducerRegions} may be MISSING regions: this
   * replay is a nested child's, and its parent's producer regions could not be
   * established (go-to-k/cdkd#4174). A child receives a parent's cross-region
   * value only as a Parameter and records the parent's region-less spelling,
   * which its own reads do not explain, so every region-less secret reference
   * is refused rather than resolved in {@link region}.
   */
  producerRegionsIncomplete?: boolean | undefined;
  /**
   * True when this replay reverts a nested CHILD for its parent's rollback
   * (`revertNestedChildFromJournal`). `cdkd rollback --orphan` reaches only the
   * replay of the stack it is run on, and a direct rollback of the child is
   * refused while the parent's run is unsettled, so no command reaches this
   * replay's ops: the reverse-replacement refusals print no `--orphan` line here
   * (go-to-k/cdkd#3845).
   */
  nestedChildRevert?: boolean | undefined;
  /**
   * The nested child's stack name (`<parent>~<id>`) when this replay is that
   * child engine's OWN in-process rollback inside its parent's deploy. Its
   * segment stays in the child's journal, and only a rollback of the child
   * honours `--orphan` for its ops (the parent's replays it only through
   * `--revert-failed`, as a child revert `--orphan` does not reach), so the
   * refusals' `--orphan` command names the child stack
   * (go-to-k/cdkd#3859).
   */
  nestedChildStack?: string | undefined;
  /**
   * The deploy's own bag for a logical id, supplied only by the IN-PROCESS
   * rollback (`DeployEngine`). Its LOG-ONLY needles are carried into the op's
   * bag (go-to-k/cdkd#1998): a `NoEcho` parameter's value the failed deploy
   * consumed. The replay re-resolves a journal that holds no parameter to
   * `Ref`, so without this a provider revert line, a thrown message or a
   * rollback event quoting the value would print it. Its map entries are NOT
   * copied: the op's own re-resolution is what positions the redaction. The
   * op's PRINTING masker reads the whole bag (`createOpMasker`,
   * go-to-k/cdkd#2007), which is also what a replay hands `delete()`.
   */
  logOnlyNeedlesFor?: ((logicalId: string) => RecordedSecretValues | undefined) | undefined;
  /**
   * `DeleteContext.maskStackSecretNames` (go-to-k/cdkd#6772), for the op's own
   * bags (`replayStackMask`), handed to every replay delete: a PRINTING masker
   * over them and the secret-named records of the stack, retained ones
   * included, in one union pass. Never a judge. Absent, a refusal masks with
   * the op's own masker alone.
   */
  maskStackSecretNames?:
    | ((own: ReadonlyArray<RecordedSecretValues | undefined>) => (text: string) => string)
    | undefined;
  /**
   * go-to-k/cdkd#4612: the final state records of the resources THIS run
   * wrote, supplied only by a successful deploy's settle. Handed to a proven
   * orphan's delete (`DeleteContext.writtenThisRun`), which must not read a
   * just-written target back: the read may still return the old content.
   */
  writtenThisRun?: readonly ResourceState[] | undefined;
}

/** The action the planner / replayer decided for a single op. */
export type RollbackActionKind =
  | 'delete' // CREATE rollback → delete the resource
  | 'delete-with-final-snapshot' // CREATE rollback → snapshot, then delete (DeletionPolicy Snapshot)
  | 'orphan-retain' // CREATE rollback → orphan (DeletionPolicy Retain)
  | 'orphan-flag' // op skipped by --orphan; leaves resource, updates state
  | 'revert' // UPDATE rollback → restore previous properties
  | 'restore-policies' // UPDATE that changed only DeletionPolicy / UpdateReplacePolicy → restore them in state, no AWS call (#6101)
  | 'reverse-replacement' // replacement rollback → re-create old, delete new (#1199)
  | 'reverse-replacement-readopt' // replacement w/ Retain'd old → delete new, re-adopt old (#1199)
  | 'skip-already-done' // idempotent skip (already reverted / already gone)
  | 'skip-mismatch' // CREATE physical id changed by a later attempt
  | 'skip-absent' // UPDATE target no longer in state
  | 'refuse-replacement-routing' // replacement whose OLD type cannot be routed — op fails, segment kept (#2668)
  | 'unrecoverable-delete'; // DELETE cannot be restored

/** The action decided for a FAILED in-flight op (issue #1198, --revert-failed). */
export type FailedOpActionKind =
  | 'revert-failed-update' // force-apply previousState over the half-applied update
  | 'delete-failed-create' // a partially-recorded CREATE → delete it
  | 'delete-failed-create-with-final-snapshot' // ↑ under DeletionPolicy Snapshot (#1362)
  | 'orphan-failed-create-retain' // ↑ under DeletionPolicy Retain → leave in AWS (#1362)
  | 'skip-failed-unknown' // failed CREATE with nothing recorded — cannot act
  | 'skip-failed-noop' // failed DELETE (resource still in place) / already handled
  | 'skip-failed-replaced-deleted' // failed replacement UPDATE whose delete-first removed the old resource, journaled without `oldDeletedBeforeCreate` (#4604) — warned
  | 'recreate-failed-replaced-deleted' // ↑ flagged on the op → re-create the old resource (#6958, any type since #7340)
  | 'skip-failed-superseded' // proven failed-CREATE orphan later activity may own (#1710) — warned, nothing deleted
  | 'skip-failed-mismatch' // failed CREATE whose recorded physical id state no longer names — warned, nothing deleted (go-to-k/cdkd#4552)
  | 'skip-failed-absent' // failed UPDATE with no previousState / not in state
  | 'skip-failed-type-change'; // failed UPDATE that was a Type change — no in-place revert exists (#2668)

/**
 * The routing layer a planned op resolves to — the state record's, falling
 * back to the journaled op's (see {@link effectiveProvisionedBy}). Stamped
 * onto the plan so the preview can consult the SAME mechanism matrix the
 * replay will (issue #1366); without it the label could only see the
 * journaled value and would describe a route the delete may not take.
 */
type PlannedRoute = {
  /** Required (not optional): a plan item that forgot to resolve the route
   * would silently label a cc-api-routed atomic type as snapshottable — the
   * exact defect #1366 fixes. `undefined` is a legitimate VALUE (legacy state
   * with no routing on either side), so it must be passed explicitly. */
  effectiveProvisionedBy: 'sdk' | 'cc-api' | undefined;
};

/** One planned failed-op revert (rendered by the command's plan preview). */
export interface FailedOpPlanItem extends PlannedRoute {
  op: FailedOperation;
  action: FailedOpActionKind;
}

/** One planned rollback action (rendered by the command's plan preview). */
export interface RollbackPlanItem extends PlannedRoute {
  op: CompletedOperation;
  action: RollbackActionKind;
  /** For a replacement op (previousState.physicalId !== op.physicalId). */
  replacement: boolean;
  /**
   * The replacement's NEW physical resource declares `UpdateReplacePolicy:
   * Retain`, so the replay will NOT delete it (issue
   * [#2598](https://github.com/go-to-k/cdkd/issues/2598)).
   *
   * Threaded onto the plan item for the same reason `effectiveProvisionedBy`
   * is: the preview is the one thing the user reads before confirming, and
   * both `reverse-replacement` labels say "delete new" unconditionally. A
   * label promising a delete the replay is about to skip is the issue #1366
   * class one layer over — there it was a promised final snapshot, here it is
   * a promised deletion, and the direction that matters is the same (the
   * preview must not describe an outcome the run will not produce).
   *
   * Always present on a replacement item; `false` everywhere else, including
   * for CREATE ops whose own retention is `DeletionPolicy` and already shows
   * as `orphan-retain`.
   */
  retainsNewResource: boolean;
}

/**
 * Outcome of `replayFailedOperations`: the shared counters plus the
 * failed ops that are STILL pending (revert threw, or unprocessed due to an
 * interrupt). The command persists this list back onto the journal segment
 * so a re-run only re-attempts what is genuinely outstanding — a
 * successfully-reverted op must never be re-issued (its attempted-properties
 * diff side would patch-undo changes that no longer exist).
 */
export interface FailedOpReplayResult extends RollbackReplayResult {
  remainingFailedOps: FailedOperation[];
  /**
   * go-to-k/cdkd#4612: how many proven failed-CREATE orphans' deletes left
   * part of what they wrote (`leftInPlace`), each also counted in `warnings`.
   * Handled, not pending: a re-run would find the same part and leave it.
   */
  leftInPlace: number;
  /**
   * The ops counted in {@link skipped}: left as the failed deploy left them,
   * handled (out of the journal). `cdkd destroy` counts its journaled
   * orphans among them as unaddressed (go-to-k/cdkd#4658).
   */
  skippedOps?: FailedOperation[];
  /**
   * go-to-k/cdkd#6106: the {@link skippedOps} skipped because AWS reports the
   * resource gone (deleted outside cdkd); each skip already printed the
   * remedy, so a caller adds no `--revert-failed` advice for them.
   */
  deletedOutsideOps?: FailedOperation[];
  /**
   * go-to-k/cdkd#7725: the logical ids whose deleted old copy this replay
   * re-created under a new physical id (or found re-created, on a re-run),
   * each noted in the driver's `revisionMoves`: the reader sweep re-points
   * their readers (`replayRollback`'s `reversalUpstreams`).
   */
  movedUpstreams?: string[];
  /**
   * go-to-k/cdkd#7725 review: what became of each replacement orphan this
   * pass replayed, as a later pass's re-create of its old copy reads it
   * (`ReplayFailedOperationsOptions.newCopyOf`).
   */
  newCopyOf?: (op: FailedOperation) => 'none' | 'pending' | 'left';
}

/** Outcome of replaying a list of ops (one journal segment). */
export interface RollbackReplayResult {
  /** Provider delete/update threw (best-effort caught). Blocks segment pop. */
  failures: number;
  /**
   * Outcomes that carry a warning: the skips counted in {@link skipped}, plus
   * a reverted op that left a survivor (a retained or undeletable new copy).
   * Do NOT block segment pop, but map to exit 2.
   */
  warnings: number;
  /**
   * The ops the replay DECLINED and left exactly as the failed deploy left
   * them (physical-id mismatch, absent record or baseline, unrecoverable
   * DELETE), each also counted in {@link warnings} and recorded as a
   * `ROLLBACK_RESOURCE_SKIPPED` event (go-to-k/cdkd#3338). The automatic
   * rollback keeps its journal segment when this is non-zero: dropping it
   * would delete the record of an op that was never reverted.
   */
  skipped: number;
  interrupted: boolean;
  /**
   * Resources this replay left in AWS under `DeletionPolicy: Retain` and
   * dropped from state (issue #2934), each carrying the `ResourceState` that
   * was discarded.
   *
   * Returned rather than written here because this module owns no state
   * backend: BOTH callers — the engine's automatic rollback and the standalone
   * `cdkd rollback` — persist it onto `StackState.orphans` themselves.
   * The next deploy re-adopts the resource instead of colliding with the
   * deterministic name it still holds.
   *
   * Always an array, never `undefined`, so a caller cannot silently skip the
   * persist by reading a missing field as "nothing to do".
   */
  orphaned: StackOrphanRecord[];
  /**
   * go-to-k/cdkd#5064: the CREATEs this replay took back, each reported the
   * moment its record left `stateResources` (before `afterOp` saves, through
   * the replay's `onRolledBackCreate`). The caller retires each logical id's
   * generation (`retiredAfterRollback`), so the next create asks for a new
   * name. Always an array, as {@link orphaned}.
   */
  rolledBackCreates: RolledBackCreate[];
  /**
   * go-to-k/cdkd#6597: logical id -> addresses (ARN, recorded `Name`) of each
   * secret whose revert in this replay regenerated its value. A failed op
   * reading one is reverted after this replay, at the secret's current value.
   */
  regeneratedSecrets?: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * go-to-k/cdkd#7292: logical id -> (old revision ARN -> the one its revert
   * recorded) of each revision type (a Batch job definition) whose revert in
   * this replay registered a new revision. The caller's save moves the
   * stack's recorded outputs with it (`outputsAfterRevisionMoves`).
   */
  revisionMoves?: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

/** Spelled locally: importing the CLI's copy would invert the layer direction. */
export const NESTED_STACK_RESOURCE_TYPE = 'AWS::CloudFormation::Stack';

export const nonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/**
 * The op fields the old-type readers below need. A `FailedOperation` satisfies it
 * through `previousState` alone: it carries no `previousResourceType`.
 */
export type OldTypeSources = Pick<
  CompletedOperation,
  'resourceType' | 'previousResourceType' | 'previousState'
>;
