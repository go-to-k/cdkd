import type { CompletedOperation } from '../../rollback-executor/types.js';
import { stripTokensInPlace } from '../../../types/state/incarnation.js';
import { displayStackName, safeMsg } from '../../../utils/display-safe.js';
import { pasteableCommand } from '../../../utils/pasteable-command.js';
import { NESTED_PENDING_PARENT_REASON } from '../../nested-child-journal.js';
import { holdsMaskLeaf } from '../../secret-redaction/recorded-secrecy.js';
import { resolvePendingCloudControlRequests } from '../../cc-pending-requests.js';
import type { LoadedStateData } from './types.js';
import type { DeployEngine } from '../../deploy-engine.js';
import type { StackState } from '../../../types/state.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { StackScope } from '../../../provisioning/resource-name.js';
import { revertFailedHasNothingToDo } from '../rollback/applied-nothing.js';
import { sentByFailedUpdates, updatesToResend } from '../../resent-updates.js';
import { previousRunOutcome } from '../../previous-run-outcome.js';
import {
  isSegmentSupersededBySuccess,
  supersededJournalSegmentsOf,
} from '../../../types/state/superseded-journal-segments.js';
import {
  openJournalOps,
  refuseUnreadableKeyJournal,
  refuseUnsettledKeyHolds,
} from '../../unsettled-key-holds.js';
import { noteJournalKeptAccessKeys, noteKeptAccessKeys } from '../../stack-access-keys.js';
import { lostRotationKeys } from '../../pending-key-holds.js';
import { keptAccessKeyWriter } from '../../retained-readoption.js';

export async function settleJournalAtStart(
  engine: DeployEngine,
  {
    stackName,
    template,
    currentState,
    currentStateData,
    journalRead,
    nameScope,
    gate,
    afterGate,
  }: {
    stackName: string;
    template: CloudFormationTemplate;
    currentState: StackState;
    currentStateData: LoadedStateData;
    journalRead: ReturnType<DeployEngine['stateBackend']['loadRollbackJournal']>;
    nameScope: () => StackScope;
    gate: Promise<void> | undefined;
    afterGate: (start: () => Promise<void>) => Promise<void>;
  }
): Promise<void> {
  let journalAtStart: Awaited<ReturnType<typeof engine.stateBackend.loadRollbackJournal>> = null;
  let journalReadError: unknown;
  try {
    journalAtStart = await journalRead;
  } catch (error) {
    journalReadError = error ?? new Error('unreadable rollback journal');
  }
  // An unsettled key hold stops the deploy before any write, the journal's own included.
  const parentStack = engine.options.parentStackInfo?.parentStack;
  if (journalReadError !== undefined) {
    refuseUnreadableKeyJournal(stackName, journalReadError, currentState, 'cdkd deploy');
  } else {
    refuseUnsettledKeyHolds(stackName, journalAtStart, currentState, 'cdkd deploy', parentStack);
  }
  engine.replacementRun.ccCreateSegments =
    journalReadError === undefined ? journalAtStart?.segments : null;
  if (!engine.options.dryRun)
    await keepLostRotationKeys(engine, stackName, journalAtStart, currentState, gate);
  if (
    !engine.options.dryRun &&
    (await resolvePendingCloudControlRequests({
      journal: engine.stateBackend,
      loaded: journalAtStart,
      reader: () => engine.providerRegistry.getCloudControlProvider(),
      stackName,
      region: engine.stackRegion,
      command: 'deploy',
      logger: engine.logger,
      stateResources: currentState.resources,
      otherCopies: currentState,
      onRewritten: (segments) => {
        engine.replacementRun.ccCreateSegments = segments;
      },
      // Read the sibling, never mint an id here.
      stackInstanceId:
        currentStateData?.state === undefined
          ? () => engine.stateBackend.readStackInstanceSibling(stackName, engine.stackRegion)
          : nameScope().stackInstanceId,
      resume: (op, identifier) => {
        const attempted = op.attemptedProperties;
        if (
          template.Resources?.[op.logicalId]?.Type !== op.resourceType ||
          attempted === undefined ||
          holdsMaskLeaf(attempted) ||
          op.pendingCloudControlRequest === undefined ||
          Object.values(currentState.resources).some(
            (r) => r.physicalId === identifier && r.resourceType === op.resourceType
          )
        ) {
          return false;
        }
        engine.resumedCreates.set(op.logicalId, {
          requestToken: op.pendingCloudControlRequest.requestToken,
          identifier,
          resourceType: op.resourceType,
          attemptedProperties: attempted,
        });
        return true;
      },
      ...(gate !== undefined && { beforeSettle: () => gate }),
    }))
  ) {
    try {
      journalAtStart = await engine.stateBackend.loadRollbackJournal(stackName, engine.stackRegion);
    } catch (error) {
      journalReadError = error ?? new Error('unreadable rollback journal');
    }
  }

  try {
    if (journalReadError !== undefined) throw journalReadError;
    const loaded = journalAtStart;
    noteJournalKeptAccessKeys(loaded);
    engine.replacementRun.ccCreateSegments = loaded?.segments;
    engine.replacementRun.resentUpdates = updatesToResend(currentState, loaded?.segments);
    engine.replacementRun.sentByFailedUpdates = sentByFailedUpdates(currentState, loaded?.segments);
    engine.journalSegmentsAtStart =
      engine.options.parentStackInfo !== undefined
        ? undefined
        : loaded === null
          ? []
          : Array.isArray(loaded.segments)
            ? loaded.segments
            : undefined;
    // No journal, so no link a token answers: every save of this deploy writes none (#9741).
    if (loaded === null) stripTokensInPlace(currentState);
    // No journal: purge versions an earlier delete's unfinished purge left, now, so the success
    // settle need not touch the key.
    if (loaded === null && !engine.options.parentStackInfo && !engine.options.dryRun) {
      engine.absentJournalVersionPurge = afterGate(() =>
        engine.stateBackend.purgeRollbackJournalVersions(stackName, engine.stackRegion)
      );
    }
    // nested-pending-parent segments are the parent's to replay, not a failure to report here.
    const journal = loaded && {
      ...loaded,
      segments: loaded.segments.filter((s) => s.reason !== NESTED_PENDING_PARENT_REASON),
    };
    // Uses unfiltered `loaded`: any segment, nested-pending-parent included, must re-send
    // write-only secrets.
    engine.writeOnlySecretSkipAllowed = loaded === null || loaded.segments.length === 0;
    const stamp = supersededJournalSegmentsOf(currentState);
    if (
      journal &&
      journal.segments.length > 0 &&
      journal.segments.every(
        (s) =>
          isSegmentSupersededBySuccess(stamp, s) &&
          !(s.failedOperations ?? []).some((op) => op.physicalIdRecoveredFromError === true)
      )
    ) {
      engine.logger.info(
        safeMsg`A rollback journal of ${displayStackName(stackName)} outlived a later successful deploy; ` +
          `cdkd rollback reverts nothing in it, and a successful deploy clears it.`
      );
    } else if (journal && journal.segments.length > 0) {
      const failedOnly =
        journal.segments.every((s) => s.operations.length === 0) &&
        journal.segments.some((s) => (s.failedOperations?.length ?? 0) > 0);
      const nothingToRevert = journal.segments.every(
        (s) =>
          s.operations.length === 0 && (s.failedOperations ?? []).every(revertFailedHasNothingToDo)
      );
      const outcome = previousRunOutcome(journal.segments);
      if (!nothingToRevert)
        engine.logger.info(
          failedOnly
            ? safeMsg`A previous deploy of ${displayStackName(stackName)} ${outcome}. ` +
                `The failed resource may be partially applied — revert it, or continue ` +
                safeMsg`deploying to fix forward (${
                  engine.options.parentStackInfo
                    ? 'a successful deploy of the top-level stack clears this note'
                    : 'a successful deploy clears this note'
                }).` +
                safeMsg`\nRevert it with: ${
                  pasteableCommand('cdkd rollback', [
                    { value: stackName, hole: 'stack' },
                    { literal: '--revert-failed' },
                  ]).command
                }`
            : safeMsg`A previous deploy of ${displayStackName(stackName)} ${outcome}. Revert it, ` +
                `or continue deploying to fix forward.` +
                safeMsg`\nRevert it with: ${
                  pasteableCommand('cdkd rollback', [
                    { value: stackName, hole: 'stack' },
                    // Without the flag, a nested stack's rollback drops its failed update unreverted.
                    ...(engine.options.parentStackInfo &&
                    journal.segments.some((s) =>
                      (s.failedOperations ?? []).some((op) => !revertFailedHasNothingToDo(op))
                    )
                      ? [{ literal: '--revert-failed' }]
                      : []),
                  ]).command
                }`
        );
    }
  } catch {
    // Ignore: the journal is advisory here.
  }
}

/** This deploy's success deletes the journal, the only record of a key no state save recorded. */
async function keepLostRotationKeys(
  engine: DeployEngine,
  stackName: string,
  journal: Awaited<ReturnType<DeployEngine['stateBackend']['loadRollbackJournal']>>,
  currentState: StackState,
  gate: Promise<void> | undefined
): Promise<void> {
  const ops = openJournalOps(journal, currentState) as CompletedOperation[];
  const lost = lostRotationKeys(currentState, ops, engine.options.parentStackInfo !== undefined);
  if (lost.length === 0) return;
  await gate;
  noteKeptAccessKeys(lost.map((op) => op.physicalId!));
  const write = keptAccessKeyWriter(engine.stateBackend, stackName, engine.stackRegion);
  for (const { logicalId, resourceType, physicalId } of lost) {
    await write({
      logicalId,
      resourceType,
      physicalId: physicalId!,
      heldForCredentialReaders: true,
    });
  }
}
