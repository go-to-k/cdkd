import { ProvisioningError } from '../utils/error-handler.js';
import { safeMsg } from '../utils/display-safe.js';
import { markNonRetryable, markRedactedCause } from '../deployment/retryable-errors.js';
import { markDeleteStarted } from './delete-started.js';
import { maskerOrIdentity, type MaskerFn } from './masked-retry-logger.js';
import { markNotGone } from './not-gone.js';
import { RecordedIdentityError } from './recorded-identity.js';
import { assertRegionMatch, type DeleteContext } from './region-check.js';

export interface DeleteMissSite {
  readonly logicalId: string;
  readonly physicalId: string;
  readonly resourceType: string;
  /** What messages call it: a physical id may be derived from a secret. */
  readonly shownAs: string;
  /** As a user reads it: `FSx FileSystem`. */
  readonly noun: string;
  readonly deleteCall: string;
  readonly readCall: string;
  readonly mask: MaskerFn;
  readonly logger: { debug(message: string): void };
  readonly assertRegion: () => Promise<void>;
  /** Rejects with the typed miss when absent; `undefined` (an empty answer) proves nothing. */
  readonly readStatus: () => Promise<string | undefined>;
  readonly isNotFound: (error: unknown) => boolean;
  readonly deletingStatuses: readonly string[];
  /** The provider's own masked wrap. */
  readonly wrap: (error: unknown, action: string) => Error;
}

/**
 * A delete can answer not-found for a live resource (FSx for ONTAP in CREATING), and dropping its
 * record then loses it. `deleting`: the caller's gone-wait must follow. Call only on that answer:
 * an ordinary delete makes no extra request.
 */
export async function confirmDeleteMiss(
  miss: unknown,
  site: DeleteMissSite
): Promise<'gone' | 'deleting'> {
  const { logicalId, resourceType, physicalId, noun, mask, shownAs } = site;
  try {
    await site.assertRegion();
  } catch (error) {
    throw markDeleteStarted(markNotGone(error));
  }
  let status: string | undefined;
  try {
    status = await site.readStatus();
    if (status === undefined) {
      throw new Error(safeMsg`${site.readCall} returned neither the ${noun} nor a not-found error`);
    }
  } catch (readError) {
    if (site.isNotFound(readError)) {
      site.logger.debug(safeMsg`${site.readCall} confirmed ${noun} ${shownAs} is absent`);
      return 'gone';
    }
    // Kept as it is: the provider must not turn protection back on for another resource.
    if (readError instanceof RecordedIdentityError) throw markDeleteStarted(markNotGone(readError));
    // A denied status read cannot prove the old copy survived for rollback.
    throw markDeleteStarted(
      markNotGone(
        site.wrap(
          readError,
          safeMsg`Cannot confirm deletion of ${noun} ${logicalId}. Check ${site.readCall} and retry`
        )
      )
    );
  }
  if (site.deletingStatuses.includes(status)) return 'deleting';
  // The contradicted miss can contain "does not exist", which would retry the delete.
  throw markNotGone(
    markNonRetryable(
      markRedactedCause(
        new ProvisioningError(
          safeMsg`${site.deleteCall} reported no ${noun} for ${logicalId}, but ${site.readCall} still reports ${shownAs} as ${mask(status)}. Check its status in AWS and retry deletion.`,
          resourceType,
          logicalId,
          physicalId,
          miss instanceof Error ? miss : undefined
        )
      )
    )
  );
}

/** What the RDS, DocumentDB, Neptune and ElastiCache providers share. */
interface DatabaseProvider {
  readonly logger: { debug(message: string): void };
  getClient(): { config: { region: () => Promise<string> } };
  wrapDeleteError(
    mask: MaskerFn | undefined,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError;
}

/**
 * Returns when a delete is under way, for the caller's gone-wait; rethrows `miss` once a read
 * confirms it.
 */
export async function joinUnlessDatabaseGone(
  provider: DatabaseProvider,
  miss: unknown,
  site: Pick<
    DeleteMissSite,
    | 'logicalId'
    | 'physicalId'
    | 'resourceType'
    | 'noun'
    | 'deleteCall'
    | 'readCall'
    | 'readStatus'
    | 'isNotFound'
  > & {
    /** With a final snapshot asked for: whether the delete under way is taking cdkd's. */
    readonly takesFinalSnapshot?: (() => Promise<boolean>) | undefined;
  },
  context: DeleteContext | undefined
): Promise<void> {
  const { logicalId, physicalId, resourceType } = site;
  const answer = await confirmDeleteMiss(miss, {
    ...site,
    shownAs: logicalId,
    mask: maskerOrIdentity(context?.maskSecrets),
    logger: provider.logger,
    deletingStatuses: ['deleting'],
    assertRegion: async () =>
      assertRegionMatch(
        await provider.getClient().config.region(),
        context?.expectedRegion,
        resourceType,
        logicalId,
        physicalId
      ),
    wrap: (error, action) =>
      provider.wrapDeleteError(
        context?.maskSecrets,
        error,
        (text) =>
          new ProvisioningError(
            `${action}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            error instanceof Error ? error : undefined
          )
      ),
  });
  if (answer === 'gone') throw miss;
  if (site.takesFinalSnapshot === undefined || (await site.takesFinalSnapshot())) return;
  throw markNotGone(
    markNonRetryable(
      markDeleteStarted(
        markRedactedCause(
          new ProvisioningError(
            safeMsg`${site.noun} ${logicalId} is already being deleted, and cdkd found no final snapshot of its own for that delete (DeletionPolicy: Snapshot). Check its snapshots, then retry once it is gone.`,
            resourceType,
            logicalId,
            physicalId,
            miss instanceof Error ? miss : undefined
          )
        )
      )
    )
  );
}
