import { deleteChangedNothing } from '../../../provisioning/delete-started.js';
import type { ResentUpdate, sentByFailedUpdates } from '../../resent-updates.js';
import type { CompletedOperation, FailedOperation } from '../../rollback-executor.js';
import type { ReplacementAttempt } from '../../../types/rollback-journal.js';
import type { RollbackJournalSegment } from '../../../types/rollback-journal.js';
import { abandonedRequestOf } from '../../../provisioning/wait-abandoned.js';
import { isJournalRequestToken } from '../../../types/rollback-journal-pending-replacement.js';
import { type RollbackRetainedCopy } from '../../kept-in-history.js';
import { type DeployEngine } from '../../deploy-engine.js';
import type { UnaskedReplacements } from '../../deployment-approval.js';
import type { UnjudgedGrant } from '../../../analyzer/moved-grants.js';
import type { LateExportWatch } from '../../export-change-guard.js';
import type { ProvisionedBy } from '../../../provisioning/provider-registry.js';
import type { NoEchoDeleteValues } from '../../noecho-delete-reresolution.js';
import type {
  ResourceChange,
  ResourceState,
  StackState,
  SupersededResourceRecord,
} from '../../../types/state.js';
import type {
  OldDeleteEvent,
  ResourceDeleteResult,
  ResourceUpdateResult,
} from '../../../types/resource.js';
import { deleteHandedOver, deleteSkipReason } from '../../delete-outcome.js';
import type { DeferredReplacedDelete } from './deferred-deletes.js';
import { ReplacementDeleteMarking } from './delete-marker.js';
import { NO_NUMBER_SPELLINGS, type NumberSpellings } from '../../number-spelling-refusal.js';

type FindNoEchoValues = (attempted: ResourceState) => Promise<NoEchoDeleteValues | undefined>;

export type SentCustomRequest = Pick<
  FailedOperation,
  'typedPayloadLeaves' | 'customResourceStackId'
>;

/**
 * deploy() replaces this object rather than clearing it, so a reused engine never sees old
 * verdicts.
 */
export class ReplacementRunState {
  ccCreateSegments: readonly RollbackJournalSegment[] | null | undefined;
  /** This stack's and its parents' Number respellings, and the parameters that carry them. */
  numberSpellings: NumberSpellings = NO_NUMBER_SPELLINGS;
  /** Nested stacks whose update an earlier deploy left unfinished. */
  unfinishedChildren: ReadonlySet<string> = new Set();
  replacedDeleteSkips = new Map<string, string>();
  /** Old copies an access-key refusal kept: each one is an unaddressed delete (exit 2). */
  refusedOldCopies = 0;
  /** Producers this deploy rotated whose credential a template reader reads. */
  rotatedCredentialProducers = new Map<string, CompletedOperation>();
  deferredReplacedDeletes: Map<string, DeferredReplacedDelete> | undefined = undefined;
  supersededHost:
    | (Pick<StackState, 'supersededResources'> & Partial<Pick<StackState, 'resources' | 'orphans'>>)
    | undefined = undefined;
  supersededEntries = new Map<string, SupersededResourceRecord>();
  /**
   * Only deliberate `UpdateReplacePolicy: Retain`; an unconfirmed delete goes in
   * replacedOldMaySurvive.
   */
  retainedOldOnReplacement = new Set<string>();

  /**
   * Old resource not confirmed gone. 'deferred': the delete waits for cleanup, so the resource is
   * still whole.
   */
  replacedOldMaySurvive = new Map<string, 'kept' | 'unconfirmed' | 'deferred'>();

  replacedOldIdentity = new Map<string, string>();

  recreatedUnderSameId = new Set<string>();

  /** Nested stack rows whose child reads a moved outside value but may not be run for it. */
  deferredOutsideReadRows: ReadonlySet<string> = new Set();
  deferredUnsentPropertyRows: ReadonlySet<string> = new Set();

  replacedFromInPlaceRow = new Set<string>();

  unaskedReplacements: UnaskedReplacements = new Map();

  /** The replacements the question before the deploy named, or an `allowChange` rule approved. */
  listedReplacements: ReadonlySet<string> = new Set();

  /** Permissions the plan judged without a value only this deploy knows, by logical ID. */
  unjudgedGrants: ReadonlyMap<string, UnjudgedGrant[]> = new Map();

  lateExports: LateExportWatch | undefined = undefined;

  plan: ReadonlyMap<string, ResourceChange> | undefined = undefined;

  /** What the Create of a custom resource carried besides its properties: its Delete repeats it. */
  readonly sentCustomRequests = new Map<string, SentCustomRequest>();
  /** Finds again the NoEcho values an earlier failed Create of the same logical id sent. */
  readonly customNoEchoValues = new Map<string, FindNoEchoValues>();

  restoredLostChildren = new Set<string>();

  noteCustomRequest(
    logicalId: string,
    sent: SentCustomRequest,
    serviceToken: unknown,
    noEchoValues: FindNoEchoValues
  ): void {
    if (sent.customResourceStackId === undefined) return;
    // No fingerprint covers a NoEcho value: another handler could be sent one it was never given.
    this.customNoEchoValues.set(logicalId, async (attempted) =>
      attempted.properties['ServiceToken'] === serviceToken ? noEchoValues(attempted) : undefined
    );
    this.sentCustomRequests.set(logicalId, {
      customResourceStackId: sent.customResourceStackId,
      ...(sent.typedPayloadLeaves !== undefined && { typedPayloadLeaves: sent.typedPayloadLeaves }),
    });
  }

  updatesThatSentNothing = new Set<string>();

  /** In-place updates AWS accepted a write of; dropped once the update succeeds or is reverted. */
  readonly acceptedWrites = new Set<string>();

  /**
   * Updates that reached AWS, read only when a force-quit or the resource deadline cuts them off:
   * Cloud Control leaves marks when it fails on its own, and a custom resource's handler answers
   * only when it is done.
   */
  readonly sentIfCutOff = new Set<string>();

  /**
   * Accepted writes the provider also marked. A force-quit saves no marks, so it reads this. The
   * automatic rollback must not: a later property may be unsent, and undoing it can remove a value
   * set outside cdkd.
   */
  readonly markedWrites = new Set<string>();

  /** Updates the resource deadline ended while their provider went on. */
  readonly cutOffAtDeadline = new Set<string>();

  /** Read when the journal is written: an answer after the deadline can still add or take back. */
  ranAcceptedWrite(logicalId: string): boolean {
    return (
      this.acceptedWrites.has(logicalId) ||
      (this.cutOffAtDeadline.has(logicalId) && this.sentIfCutOff.has(logicalId))
    );
  }

  /** The marks are dropped here, and the record comes only after more reads. */
  noteUpdateReturned(
    logicalId: string,
    result: Pick<ResourceUpdateResult, 'sentNothing' | 'wasReplaced'>
  ): void {
    if (result.wasReplaced) this.acceptedWrites.delete(logicalId);
    else if (result.sentNothing !== true) this.acceptedWrites.add(logicalId);
  }

  /** Timed-out updates whose record came later: the state may be saved without it. */
  readonly recordedAfterDeadline = new Set<string>();

  noteUpdateRecorded(
    logicalId: string,
    result: Pick<ResourceUpdateResult, 'sentNothing' | 'wasReplaced'>
  ): void {
    const late = this.cutOffAtDeadline.has(logicalId);
    this.forgetAcceptedWrite(logicalId);
    if (result.sentNothing === true) return;
    if (late) this.recordedAfterDeadline.add(logicalId);
    // A force-quit right after this does not save the record, except for a new resource.
    if (!result.wasReplaced) this.sentIfCutOff.add(logicalId);
  }

  /** AWS holds the recorded values again. */
  forgetAcceptedWrite(logicalId: string): void {
    this.acceptedWrites.delete(logicalId);
    this.cutOffAtDeadline.delete(logicalId);
    this.recordedAfterDeadline.delete(logicalId);
  }

  /** Settles, never rejects, once Cloud Control answered the request this update sent. */
  readonly unansweredRequests = new Map<string, Promise<void>>();

  /** What an earlier deploy's failed update sent, for the resources this deploy sends again. */
  resentUpdates: ReadonlyMap<string, ResentUpdate> = new Map();

  /** What failed updates sent, for the resources whose record names keys unsettled. */
  sentByFailedUpdates: ReturnType<typeof sentByFailedUpdates> = new Map();

  updateWasReplaced = new Map<string, boolean>();

  oldIdLeftForCleanup = new Set<string>();
  /** Of `oldIdLeftForCleanup`: those whose old id was sent its `Delete`. */
  oldIdDeleteSent = new Set<string>();

  inPlaceCreateOnlyPaths = new Map<string, ReadonlyArray<readonly string[]> | 'all'>();

  oldDeletedBeforeCreate = new Set<string>();

  /** Re-creates inside `update()` that CloudFormation applies as in-place updates. */
  readonly cfnUpdatesInPlace = new Set<string>();

  attemptedNameGeneration = new Map<string, number>();

  /** Updates whose desired properties went to a replacement copy only, never to the recorded resource. */
  private readonly replacementAttempts = new Map<string, ReplacementAttempt>();

  noteReplacementAttempt(logicalId: string): void {
    this.replacementAttempts.set(logicalId, 'old-untouched');
  }

  readonly deleteMarking = new ReplacementDeleteMarking();

  /** Before the old resource's delete is sent; after its pre-delete refusals and snapshot. */
  markBeforeOldDelete(logicalId: string): Promise<void> {
    return this.deleteMarking.beforeOldDelete(logicalId);
  }

  /** Before the old resource's delete is sent: a failed one may have removed or stripped it. */
  noteOldDeleteSent(logicalId: string): void {
    this.sdkUpdates.delete(logicalId);
    if (this.replacementAttempts.has(logicalId)) {
      this.replacementAttempts.set(logicalId, 'old-delete-sent');
    }
  }

  noteOldDeleteFailed(logicalId: string, error: unknown): void {
    if (!deleteChangedNothing(error)) return;
    this.deleteMarking.settle(logicalId);
    if (this.replacementAttempts.has(logicalId)) {
      this.replacementAttempts.set(logicalId, 'old-untouched');
    }
  }

  private readonly providerOldDeletes = new Map<
    string,
    { viaSdk: boolean; attempt: ReplacementAttempt | undefined; unproven: number }
  >();

  /** A provider's own delete-first `update()` reporting its delete of the old resource. */
  noteProviderOldDelete(logicalId: string, event: OldDeleteEvent): void {
    if (event.step === 'sending') {
      const entry = this.providerOldDeletes.get(logicalId) ?? {
        viaSdk: this.sdkUpdates.has(logicalId),
        attempt: this.replacementAttempts.get(logicalId),
        unproven: 0,
      };
      entry.unproven++;
      this.providerOldDeletes.set(logicalId, entry);
      this.sdkUpdates.delete(logicalId);
      this.replacementAttempts.set(logicalId, 'old-delete-sent');
      return;
    }
    const entry = this.providerOldDeletes.get(logicalId);
    if (entry === undefined) return;
    const kept =
      event.step === 'returned' &&
      (deleteSkipReason(event.result) !== undefined || deleteHandedOver(event.result));
    const unchanged =
      event.mayHaveRemoved !== true &&
      (event.removedNothing === true ||
        kept ||
        (event.step === 'threw' && deleteChangedNothing(event.error)));
    // A delete that may have changed the resource stays counted: no later refusal undoes it.
    if (!unchanged) {
      if (event.step === 'returned' && !kept) this.oldDeletedBeforeCreate.add(logicalId);
      return;
    }
    entry.unproven--;
    if (entry.unproven > 0) return;
    this.providerOldDeletes.delete(logicalId);
    if (entry.viaSdk) this.sdkUpdates.add(logicalId);
    if (entry.attempt === undefined) this.replacementAttempts.delete(logicalId);
    else this.replacementAttempts.set(logicalId, entry.attempt);
    this.deleteMarking.settle(logicalId);
  }

  /** A successful update's result says whether its old resource went first, as before. */
  settleProviderOldDelete(
    logicalId: string,
    result: Pick<ResourceUpdateResult, 'oldDeletedBeforeCreate'>
  ): void {
    if (!this.providerOldDeletes.delete(logicalId)) return;
    if (result.oldDeletedBeforeCreate !== true) this.oldDeletedBeforeCreate.delete(logicalId);
  }

  /** SDK-route updates that sent no delete: the provider never removes the resource it updates. */
  readonly sdkUpdates = new Set<string>();

  /** The properties each in-place update sends as changed. */
  readonly sentAsChanged = new Map<string, readonly string[]>();

  /** The journal fields saying what a failed UPDATE may have done to the recorded resource. */
  updateAttemptFields(
    logicalId: string
  ): Pick<FailedOperation, 'replacementAttempt' | 'updatedViaSdk' | 'sentAsChanged'> {
    const attempt = this.replacementAttempts.get(logicalId);
    const changed = this.sentAsChanged.get(logicalId);
    return {
      ...(attempt !== undefined &&
        !this.oldDeletedBeforeCreate.has(logicalId) && { replacementAttempt: attempt }),
      ...(this.sdkUpdates.has(logicalId) && { updatedViaSdk: true as const }),
      ...(changed !== undefined && { sentAsChanged: [...changed] }),
    };
  }

  abandonedReplacementCreates = new Map<string, string>();

  async noteAbandonedCreate<T>(logicalId: string, create: () => Promise<T>): Promise<T> {
    try {
      return await create();
    } catch (error) {
      // Journal only a token the parser accepts: an unreadable journal loses every entry.
      const abandoned = abandonedRequestOf(error);
      if (abandoned?.operation === 'CREATE' && isJournalRequestToken(abandoned.requestToken)) {
        this.abandonedReplacementCreates.set(logicalId, abandoned.requestToken);
      }
      throw error;
    }
  }

  /** Answers whether the old resource is gone; one handed over is alive, as a retained one is. */
  noteOldDeleted(logicalId: string, result: void | ResourceDeleteResult): boolean {
    const gone = !deleteHandedOver(result);
    (gone ? this.oldDeletedBeforeCreate : this.retainedOldOnReplacement).add(logicalId);
    if (!gone) {
      this.deleteMarking.settle(logicalId);
      if (this.replacementAttempts.has(logicalId)) {
        this.replacementAttempts.set(logicalId, 'old-untouched');
      }
    }
    return gone;
  }

  /** Returns whether the plan's export check did not know of this replacement. */
  noteLateReplacement(logicalId: string): boolean {
    if (this.lateExports === undefined || this.lateExports.planned.has(logicalId)) return false;
    this.lateExports.replacedLate = true;
    return true;
  }

  noteInPlaceUpdate(
    logicalId: string,
    result: Pick<ResourceUpdateResult, 'wasReplaced' | 'oldDeletedBeforeCreate'>
  ): void {
    this.updateWasReplaced.set(logicalId, result.wasReplaced === true);
    if (result.wasReplaced === true) this.noteLateReplacement(logicalId);
    if (result.wasReplaced === true && result.oldDeletedBeforeCreate === true) {
      this.oldDeletedBeforeCreate.add(logicalId);
    }
  }
}

/** Members reassigned after engine construction must stay live getters. */
export interface ReplacementDeps {
  options: DeployEngine['options'];
  providerRegistry: () => DeployEngine['providerRegistry'];
  stackRegion: DeployEngine['stackRegion'];
  logger: DeployEngine['logger'];
  secretsRun: () => DeployEngine['secretsRun'];
  stackRecordsView: () => DeployEngine['stackRecordsView'];
  deployStateResources: () => DeployEngine['deployStateResources'];
  interrupted: () => DeployEngine['interrupted'];
  interruptCause: () => DeployEngine['interruptCause'];
  userInterrupted: () => DeployEngine['userInterrupted'];
  withRetry: DeployEngine['withRetry'];
  maskingRetryLoggerFor: DeployEngine['maskingRetryLoggerFor'];
  inlinePolicyClaimedFor: DeployEngine['inlinePolicyClaimedFor'];
  recordEvent: DeployEngine['recordEvent'];
  guardedReplacementCreate: <T>(
    input: {
      logicalId: string;
      resourceType: string;
      stackName: string;
      createdVia: ProvisionedBy | undefined;
      resolvedProps: Record<string, unknown>;
    },
    create: () => Promise<T>
  ) => Promise<T>;
  noteAbandonedCreate: <T>(logicalId: string, create: () => Promise<T>) => Promise<T>;
  generatedNameGuarded: (logicalId: string) => boolean;
  rollbackRetainedCopies?: (stackName: string) => Promise<RollbackRetainedCopy[]>;
  ownStateRecords?: () =>
    | Partial<Pick<StackState, 'resources' | 'supersededResources' | 'orphans'>>
    | undefined;
}
