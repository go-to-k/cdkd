import type { RollbackJournalSegment } from '../../../types/rollback-journal.js';
import { abandonedRequestOf } from '../../../provisioning/wait-abandoned.js';
import { isJournalRequestToken } from '../../../types/rollback-journal-pending-replacement.js';
import { type RollbackRetainedCopy } from '../../kept-in-history.js';
import { type DeployEngine } from '../../deploy-engine.js';
import type { ProvisionedBy } from '../../../provisioning/provider-registry.js';
import type { ResourceChange, StackState, SupersededResourceRecord } from '../../../types/state.js';
import type { ResourceUpdateResult } from '../../../types/resource.js';
import type { DeferredReplacedDelete } from './deferred-deletes.js';
import type { CompletedSend } from '../credential-sends.js';

/**
 * deploy() replaces this object rather than clearing it, so a reused engine never sees old
 * verdicts.
 */
export class ReplacementRunState {
  ccCreateSegments: readonly RollbackJournalSegment[] | null | undefined;
  replacedDeleteSkips = new Map<string, string>();
  /** Per logical id, what a completed in-place update declared written; only with a held copy. */
  completedSends: Map<string, CompletedSend> | undefined = undefined;
  /** Per logical id, the dynamic references its update resolved; only with a held copy. */
  resolutionReadsOf = new Map<string, { dynamicReferences: number }>();
  /** Holders an update of this deploy tainted; no write of this deploy clears them. */
  taintedThisDeploy = new WeakSet<object>();
  /** Producers this deploy rotated whose credential a template reader reads. */
  rotatedCredentialProducers = new Set<string>();
  heldEntriesCache: { rows: unknown; held: readonly SupersededResourceRecord[] } | undefined =
    undefined;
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

  replacedFromInPlaceRow = new Set<string>();

  plan: ReadonlyMap<string, ResourceChange> | undefined = undefined;

  restoredLostChildren = new Set<string>();

  updatesThatSentNothing = new Set<string>();

  updateWasReplaced = new Map<string, boolean>();

  oldIdLeftForCleanup = new Set<string>();

  inPlaceCreateOnlyPaths = new Map<string, ReadonlyArray<readonly string[]> | 'all'>();

  oldDeletedBeforeCreate = new Set<string>();

  attemptedNameGeneration = new Map<string, number>();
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

  noteInPlaceUpdate(
    logicalId: string,
    result: Pick<ResourceUpdateResult, 'wasReplaced' | 'oldDeletedBeforeCreate'>
  ): void {
    this.updateWasReplaced.set(logicalId, result.wasReplaced === true);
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
