import type { StateSetup } from '../state.js';
import { refuseKeyJournalParseFailure } from '../../../deployment/unsettled-key-holds.js';
import { refuseOrphanedHeldRotations } from '../../../deployment/rollback-executor/orphan-targets.js';
import { resolvePendingCloudControlRequests } from '../../../deployment/cc-pending-requests.js';
import { isInterruptedWaitError } from '../../../provisioning/interrupt-watch.js';
import { cdkdRemedy, plainOrDescribed, proseQuoted } from '../../../utils/pasteable-command.js';
import { judgeNestedPendingRecords } from './guards.js';
import { withoutPendingParentSegments } from './superseded-segments.js';

type PendingArgs = Parameters<typeof resolvePendingCloudControlRequests>[0];

/** The journal a rollback replays, after pending Cloud Control requests and nested records settle. */
export async function loadReplayJournal(a: {
  setup: StateSetup;
  stackName: string;
  region: string;
  orphan: readonly string[] | undefined;
  stateData: Awaited<ReturnType<StateSetup['stateBackend']['getState']>>;
  stackInstanceId: string | undefined;
  logger: PendingArgs['logger'];
  reader: PendingArgs['reader'];
  interrupted: () => boolean;
  interruptedError: () => Error;
}) {
  const { setup, stackName, region, stateData, stackInstanceId, logger } = a;
  const loadJournal = () =>
    setup.stateBackend.loadRollbackJournal(stackName, region).catch((error: unknown) => {
      refuseKeyJournalParseFailure(stackName, error, stateData?.state, 'cdkd rollback');
      throw error;
    });
  let journal = await loadJournal();
  if (a.interrupted()) throw a.interruptedError();
  // Before the first write: resolving pending Cloud Control requests rewrites the journal.
  if (journal) refuseOrphanedHeldRotations(journal.segments, new Set(a.orphan ?? []));
  if (
    await resolvePendingCloudControlRequests({
      journal: setup.stateBackend,
      loaded: journal,
      reader: a.reader,
      stackName,
      region,
      command: 'rollback',
      logger,
      stateResources: stateData?.state.resources,
      otherCopies: stateData?.state,
      // Read the id without minting: a name the abandoned create generated still reads as a name.
      stackInstanceId:
        stateData === null
          ? () => setup.stateBackend.readStackInstanceSibling(stackName, region)
          : stackInstanceId,
    }).catch((error: unknown) => {
      throw isInterruptedWaitError(error) ? a.interruptedError() : error;
    })
  ) {
    journal = await loadJournal();
  }
  const orphanedPending = journal
    ? await judgeNestedPendingRecords(setup, stackName, region, journal.segments)
    : 0;
  const loaded = journal?.segments ?? [];
  if (journal && orphanedPending > 0) {
    journal = { ...journal, segments: withoutPendingParentSegments(journal.segments) };
  }
  if (!journal || (journal.segments.length === 0 && orphanedPending === 0)) {
    throw new Error(
      `Nothing to roll back for ${plainOrDescribed(stackName, 'stack name')} ` +
        `(${plainOrDescribed(region, 'region')}). ` +
        `Run ${proseQuoted(cdkdRemedy('cdkd deploy'))} to (re)deploy, or ${proseQuoted(cdkdRemedy('cdkd destroy'))} to clean up.`
    );
  }
  return { journal, orphanedPending, loaded };
}
