import { adoptAgainUnderLock } from './preflight.js';
import { refusePendingMovesOut } from '../../../state/pending-moves.js';
import { readRefactorMarker, refuseRefactorMarker } from '../../../state/refactor-marker.js';
import {
  cdkdRemedy,
  pasteableCommand,
  plainOrDescribed,
  withheldTargetClause,
  proseQuoted,
} from '../../../utils/pasteable-command.js';
import { displaySafe, displayStackName, safeMsg } from '../../../utils/display-safe.js';
import { bold, green, red, yellow } from '../../../utils/colors.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import { DagBuilder } from '../../../analyzer/dag-builder.js';
import { acyclicDeleteEdges } from '../../../analyzer/recorded-dependency-cycles.js';
import {
  type DeleteBefore,
  advisoryTypePairEdges,
} from '../../../analyzer/implicit-delete-deps.js';
import { withStackScope } from '../../../provisioning/resource-name.js';
import { nameScopeOf } from '../../../state/name-generation.js';
import { stackInstanceIdOf } from '../../../state/stack-instance-id.js';
import type { StackState, SupersededResourceRecord } from '../../../types/state.js';
import { accountArgs, withheldAccountClause } from '../../../state/malformed-resources-bag.js';
import { CdkdError, StackTerminationProtectionError } from '../../../utils/error-handler.js';
import {
  loadJournaledOrphans,
  sameJournaledOrphans,
} from '../../../deployment/rollback-executor/journaled-orphans.js';
import {
  type StateNamingSecrets,
  namingSecretsWithRecordedNoEcho,
  secretNamedRecordNeedles,
  secretNamePrintingBags,
} from '../../../deployment/secret-name-needles.js';
import {
  type RecordedSecretValues,
  createUnionSecretMasker,
} from '../../../deployment/secret-redaction.js';
import type { DestroyRunnerContext, DestroyRunnerResult, DestroyLogger } from './types.js';
import { refuseUnsettledKeyHolds } from '../../../deployment/unsettled-key-holds.js';
import type { RollbackJournalSegment } from '../../../types/rollback-journal.js';
import {
  SKIPPED_REMEDY,
  holdsSameResourcesAs,
  lostKeyRows,
  mayPublishImportedExports,
  refuseNewPendingRequests,
  refuseDestroyOfImportedProducer,
} from './helpers.js';
import type { HeldStackLock } from '../stack-lock-guard.js';

export interface RecheckFrame {
  ctx: DestroyRunnerContext;
  stackName: string;
  state: StackState;
  regionForState: string;
  refusalRecovery: LockRecoveryContext;
  lock: HeldStackLock;
  restoreBaseRegionAndClients: () => void;
}

export async function recheckUnderLock({
  ctx,
  stackName,
  state,
  regionForState,
  refusalRecovery,
  lock,
  restoreBaseRegionAndClients,
}: RecheckFrame): Promise<void> {
  let underLock: StackState;
  try {
    const [current, marker] = await Promise.all([
      ctx.stateBackend.getState(stackName, regionForState),
      readRefactorMarker(ctx.stateBackend),
    ]);
    if (current !== null) {
      await adoptAgainUnderLock(state, current.state, stackName, regionForState, ctx);
    }
    if (current === null || !holdsSameResourcesAs(state, current.state)) {
      throw new CdkdError(
        safeMsg`cdkd destroy refused stack ${stackName} (${regionForState}): its state ` +
          'changed after it was read (another command wrote it before this one took the ' +
          `stack lock), so nothing was deleted. Re-run ${cdkdRemedy('cdkd destroy')}.`,
        'STATE_CHANGED'
      );
    }
    underLock = current.state;
    // Turning termination protection on leaves the rows unchanged, so check it again under the
    // lock.
    if (current.state.terminationProtection === true && ctx.removeProtection !== true) {
      throw new StackTerminationProtectionError(
        stackName,
        undefined,
        {
          args: accountArgs(refusalRecovery),
          clause: withheldAccountClause(refusalRecovery, 'the command below prints'),
        },
        {
          command: ctx.stateDestroy === true ? 'cdkd state destroy' : 'cdkd destroy',
          stackRegion: regionForState,
        }
      );
    }
    refusePendingMovesOut(current.state, stackName, regionForState, 'cdkd destroy');
    refuseRefactorMarker(marker, stackName, regionForState, 'cdkd destroy');
  } catch (error) {
    await lock.release({ failureMessage: 'Failed to release lock after a state re-check refusal' });
    restoreBaseRegionAndClients();
    throw error;
  }

  // From both reads: a deploy can add an export while the prompt waits, leaving the rows unchanged.
  if (mayPublishImportedExports(state) || mayPublishImportedExports(underLock)) {
    // Before the main try/finally: release the lock here on any exit, including a scan failure.
    const releaseThenUnregister = async (): Promise<void> => {
      await lock.release({
        failureMessage: 'Failed to release lock after strong-ref refusal/failure',
      });
      restoreBaseRegionAndClients();
    };
    try {
      await refuseDestroyOfImportedProducer(stackName, regionForState, ctx);
    } catch (error) {
      await releaseThenUnregister();
      throw error;
    }
  }
}

export function makeSummaryHints(
  regionForState: string,
  refusalRecovery: LockRecoveryContext
): {
  hintFor: (command: string, targets: string[], label: string) => string;
  hintHolesClause: (targets: readonly string[]) => string;
} {
  const hintCommand = (command: string, t: string) =>
    pasteableCommand(command, [
      { value: t, hole: 'stack', opts: { plainIdent: true } },
      { flag: '--stack-region', value: regionForState, hole: 'region', opts: { plainIdent: true } },
      ...accountArgs(refusalRecovery),
    ]);
  const hintFor = (command: string, targets: string[], label: string): string =>
    [
      ...new Set(
        targets.map(
          (t) =>
            // `--stack-region` is required: without it `state orphan` drops this name's records in
            // every region.
            `\n${label}: ${hintCommand(command, t).command}`
        )
      ),
    ].join('');

  const hintHolesClause = (targets: readonly string[]): string =>
    (targets.every((t) =>
      hintCommand('cdkd state show', t).withheld.every(
        (w) => w.hole !== 'stack' && w.hole !== 'region'
      )
    )
      ? ''
      : ` A target that is not a plain identifier is printed as a quoted '<stack>' or ` +
        `'<region>' placeholder; list the records as stored with ${proseQuoted(cdkdRemedy('cdkd state list', '--long'))}.`) +
    (targets.length === 0
      ? ''
      : ((clause) => (clause === '' ? '' : ` ${clause}`))(
          withheldAccountClause(refusalRecovery, 'the command lines below print').trimEnd()
        ));
  return { hintFor, hintHolesClause };
}

export interface JournalReReadFrame {
  ctx: DestroyRunnerContext;
  stackName: string;
  regionForState: string;
  state: StackState;
  journaledOrphans: Awaited<ReturnType<typeof loadJournaledOrphans>>;
  logger: DestroyLogger;
}

export async function reReadJournaledOrphansUnderLock({
  ctx,
  stackName,
  regionForState,
  state,
  journaledOrphans,
  logger,
}: JournalReReadFrame): Promise<Awaited<ReturnType<typeof loadJournaledOrphans>>> {
  // Refuse on a changed set, not just a changed size: never delete an orphan nobody confirmed.
  let segmentsUnderLock: readonly RollbackJournalSegment[] | undefined;
  const readUnderLock = await loadJournaledOrphans(
    ctx.stateBackend,
    stackName,
    regionForState,
    state.orphans,
    journaledOrphans.unreadable === true ? { warn: () => undefined } : logger,
    { onSegments: (segments) => (segmentsUnderLock = segments) }
  );
  if (readUnderLock.unreadable === true && journaledOrphans.unreadable !== true) {
    throw new Error(
      `The rollback journal of stack ${displayStackName(stackName)} (${displaySafe(regionForState, { asciiOnly: true })}) ` +
        `was readable when this run started and cannot be read now (see the warning above). ` +
        `Nothing was deleted; re-run the destroy once it can be read.`
    );
  }
  // A hold another process left while this run waited for the lock stops it here.
  const segments = { segments: segmentsUnderLock ?? [] };
  if (ctx.stateDestroy === true)
    refuseUnsettledKeyHolds(stackName, segments, state, 'cdkd state destroy');
  else refuseUnsettledKeyHolds(stackName, segments, state, 'cdkd destroy');
  const lostKeys = lostKeyRows(segments, state);
  const journaledUnderLock = lostKeys.length === 0 ? readUnderLock : { ...readUnderLock, lostKeys };
  refuseNewPendingRequests(journaledUnderLock, stackName, regionForState);
  if (!sameJournaledOrphans(journaledUnderLock, journaledOrphans)) {
    throw new Error(
      `The rollback journal of stack ${displayStackName(stackName)} (${displaySafe(regionForState, { asciiOnly: true })}) ` +
        `recorded ${journaledOrphans.count} resource(s) a failed deploy created when this run started and ` +
        `${journaledUnderLock.count} now, not the same ones — another cdkd process wrote to it. ` +
        `Nothing was deleted; re-run the destroy to act on the current journal.`
    );
  }
  // Any other shape is malformed, and already keeps the state.
  const rows: unknown = state.supersededResources ?? [];
  if (lostKeys.length > 0 && Array.isArray(rows)) {
    state.supersededResources = [...(rows as SupersededResourceRecord[]), ...lostKeys];
  }
  return journaledUnderLock;
}

export function buildDeleteGraph(
  state: StackState,
  logger: DestroyLogger
): {
  dagBuilder: DagBuilder;
  graph: ReturnType<DagBuilder['buildGraph']>;
  blockingGraph: ReturnType<DagBuilder['buildGraph']>;
  executionLevels: string[][];
} {
  logger.info('Building dependency graph...');

  const template = {
    AWSTemplateFormatVersion: '2010-09-09',
    Resources: {} as Record<
      string,
      { Type: string; Properties: Record<string, unknown>; DependsOn?: string[] }
    >,
  };

  const { leftOut, implicit } = acyclicDeleteEdges(state.resources);
  const leftOutOf = new Map<string, Set<string>>();
  for (const { id, on } of leftOut) {
    leftOutOf.set(id, (leftOutOf.get(id) ?? new Set()).add(on));
  }
  if (leftOut.length > 0) {
    const pairs = leftOut.map(({ id, on }) => safeMsg`${id} on ${on}`).join(', ');
    logger.warn(
      `The dependencies recorded in state form a cycle, as a deploy that failed partway can leave them. Deleting without these: ${pairs}.`
    );
  }
  for (const [logicalId, resource] of Object.entries(state.resources)) {
    const skipped = leftOutOf.get(logicalId);
    const dependsOn =
      skipped === undefined
        ? resource.dependencies
        : resource.dependencies?.filter((on) => !skipped.has(on));
    template.Resources[logicalId] = {
      Type: resource.resourceType,
      Properties: resource.properties || {},
      ...(dependsOn && dependsOn.length > 0 && { DependsOn: dependsOn }),
    };
  }

  // `before` must be deleted first, so it DependsOn `after`: deletion reverses creation order.
  for (const { before, after } of implicit) {
    const existing = template.Resources[before]?.DependsOn ?? [];
    const depsArray = Array.isArray(existing) ? existing : [existing];
    if (!depsArray.includes(after)) {
      template.Resources[before] = {
        ...template.Resources[before]!,
        DependsOn: [...depsArray, after],
      };
      logger.debug(
        safeMsg`Implicit delete dependency: ${before} (${state.resources[before]?.resourceType}) must be deleted before ${after} (${state.resources[after]?.resourceType})`
      );
    }
  }

  // `blockingGraph` omits the type-pair edges: blocking over them would keep resources the failed
  // one never referenced.
  const dagBuilder = new DagBuilder();
  const blockingGraph = dagBuilder.buildGraph(template);
  const graph = dagBuilder.buildGraph(template);

  const deleteBefore: DeleteBefore = new Map();
  for (const edge of graph.edges()) {
    let set = deleteBefore.get(edge.w);
    if (!set) deleteBefore.set(edge.w, (set = new Set()));
    set.add(edge.v);
  }
  const typePairs = advisoryTypePairEdges(state.resources, deleteBefore);
  for (const { before, after } of typePairs.edges) {
    graph.setEdge(after, before);
    logger.debug(
      safeMsg`Implicit delete dependency: ${before} (${state.resources[before]?.resourceType}) must be deleted before ${after} (${state.resources[after]?.resourceType})`
    );
  }
  for (const { before, after } of typePairs.dropped) {
    logger.debug(
      safeMsg`Skipped type-based delete order: ${before} (${state.resources[before]?.resourceType}) before ${after} (${state.resources[after]?.resourceType}) would contradict the recorded order`
    );
  }
  const executionLevels = dagBuilder.getExecutionLevels(graph);

  logger.debug(`Dependency graph: ${executionLevels.length} level(s)`);
  return { dagBuilder, graph, blockingGraph, executionLevels };
}

export interface PrintingBagFrame {
  ctx: DestroyRunnerContext;
  state: StackState;
  noEchoValues: RecordedSecretValues | undefined;
  stackName: string;
  logger: DestroyLogger;
}

function destroyNamingSecrets({
  ctx,
  state,
  noEchoValues,
  logger,
}: PrintingBagFrame): StateNamingSecrets {
  const reresolver = ctx.noEchoReresolver;
  return reresolver === undefined
    ? noEchoValues
    : namingSecretsWithRecordedNoEcho(noEchoValues, (logicalId) => {
        try {
          return reresolver.recordedNoEchoValuesFor(
            logicalId,
            Object.hasOwn(state.resources, logicalId) ? state.resources[logicalId] : undefined
          );
        } catch (error) {
          // Log the error class only: a message can quote a secret value.
          logger.debug(
            safeMsg`Could not read ${logicalId}'s stored NoEcho values for its printing bag (${error instanceof Error ? error.name : typeof error}).`
          );
          return undefined;
        }
      });
}

function destroyNamingScope({
  state,
  stackName,
}: PrintingBagFrame): ReturnType<typeof nameScopeOf> {
  return nameScopeOf(stackName, stackInstanceIdOf(state, displayStackName(stackName)), state);
}

export interface DestroyPrintingBags {
  (logicalId: string): RecordedSecretValues;
  stackMaskerFor: (
    own: ReadonlyArray<RecordedSecretValues | undefined>
  ) => (text: string) => string;
}

export function makePrintingBagOf(frame: PrintingBagFrame): DestroyPrintingBags {
  const judgedBagOf = secretNamePrintingBags(frame.state.resources, destroyNamingSecrets(frame));
  const namingScope = destroyNamingScope(frame);
  let stackBag: RecordedSecretValues | undefined;
  const stackNeedles = (): RecordedSecretValues =>
    (stackBag ??= withStackScope(namingScope, () =>
      secretNamedRecordNeedles(frame.state.resources, destroyNamingSecrets(frame))
    ));
  return Object.assign(
    (logicalId: string): RecordedSecretValues =>
      withStackScope(namingScope, () => judgedBagOf(logicalId)),
    {
      stackMaskerFor:
        (own: ReadonlyArray<RecordedSecretValues | undefined>) =>
        (text: string): string =>
          createUnionSecretMasker([...own, stackNeedles()])(text),
    }
  );
}

export interface DestroySummaryFrame {
  result: DestroyRunnerResult;
  ctx: DestroyRunnerContext;
  stackName: string;
  logger: DestroyLogger;
  preserveState: boolean;
  guardIndeterminateTargets: Set<string>;
  skippedStateTargets: Set<string>;
  failedStateTargets: Set<string>;
  hintFor: (command: string, targets: string[], label: string) => string;
  hintHolesClause: (targets: readonly string[]) => string;
  journaledOrphanFailures: number;
}

export function printDestroySummary({
  result,
  ctx,
  stackName,
  logger,
  preserveState,
  guardIndeterminateTargets,
  skippedStateTargets,
  failedStateTargets,
  hintFor,
  hintHolesClause,
  journaledOrphanFailures,
}: DestroySummaryFrame): void {
  const retainedSuffix = result.retainedCount > 0 ? `, ${result.retainedCount} retained` : '';
  const skippedSuffix =
    (result.skippedCount > 0 ? `, ${yellow(result.skippedCount)} skipped` : '') +
    (result.blockedCount > 0 ? `, ${yellow(result.blockedCount)} blocked` : '');
  const guardSuffix =
    result.guardIndeterminateCount > 0
      ? `, ${yellow(result.guardIndeterminateCount)} unverified`
      : '';
  if (result.guardIndeterminateCount > 0) {
    const eventsCommand = pasteableCommand('cdkd events', [
      { value: stackName, hole: 'stack', opts: { plainIdent: true } },
    ]);
    const durablePointer =
      ctx.eventRecorder === undefined
        ? `This summary is the only record: this run wrote no deployment events, because ` +
          `it destroyed a nested-stack child, which threads no event recorder.`
        : `The RESOURCE_GUARD_INDETERMINATE entries name the check and the reason ` +
          `and survive the run.` +
          withheldTargetClause(eventsCommand, 'stack', 'cdkd events', "This stack's name") +
          `\nRead them with: ${eventsCommand.command}`;
    logger.warn(
      `\n${yellow('⚠')} ${result.guardIndeterminateCount} pre-flight safety check(s) could NOT ` +
        `be completed during this destroy and cdkd proceeded anyway: ` +
        `${[...guardIndeterminateTargets].map((t) => plainOrDescribed(t, 'logical id')).join(', ')}. ` +
        `A check can be suppressed by DENYING the permission it needs, so treat this as ` +
        `unconfirmed rather than benign. ${durablePointer}`
    );
  }
  if (result.journaledOrphanSkips > 0) {
    logger.warn(
      safeMsg`${result.journaledOrphanSkips} resource(s) a failed deploy created were left in AWS (each named in a ` +
        'warning above, which says what to do with it). This stack no longer records them.'
    );
  }
  // Never offer a whole-record `state orphan` for a stack keeping blocked resources: it leaves
  // them untracked in AWS.
  const heldChildren = result.heldChildTargets ?? [];
  const droppable = (targets: readonly string[]): string[] =>
    targets.filter(
      (t) => !(result.blockedCount > 0 && t === stackName) && !heldChildren.includes(t)
    );
  const heldRecords = [
    ...(result.blockedCount > 0
      ? [`this stack's (${result.blockedCount} blocked resource(s))`]
      : []),
    ...[...new Set(heldChildren)].map((t) => `nested stack ${plainOrDescribed(t, 'stack name')}'s`),
  ];
  // Every "Drop the record with" line must go through this, so no arm offers a held record.
  const dropHint = (targets: readonly string[]): string =>
    hintFor('cdkd state orphan', droppable(targets), 'Drop the record with');
  const blockedDropNote =
    heldRecords.length > 0
      ? ` Do not drop the whole record of a stack that keeps blocked resources — ` +
        `${heldRecords.join(', ')}: give up on one resource by dropping only its record with the ` +
        `--resource form of 'cdkd state orphan', then re-run to delete what was kept.`
      : '';
  if (!preserveState) {
    const leftInAws = result.journaledOrphanSkips > 0;
    logger.info(
      `\n${leftInAws ? yellow('⚠') : green('✓')} ${bold(`Stack ${plainOrDescribed(stackName, 'stack name')} ${leftInAws ? 'destroyed, with resources left in AWS' : 'destroyed'}`)} (${green(result.deletedCount)} deleted${retainedSuffix}${leftInAws ? skippedSuffix : ''}${guardSuffix}, ${result.errorCount} errors)`
    );
  } else if (result.interrupted && result.errorCount === 0) {
    logger.warn(
      `\n${yellow('⚠')} ${bold(`Stack ${plainOrDescribed(stackName, 'stack name')} destroy interrupted`)} (${green(result.deletedCount)} deleted${retainedSuffix}${skippedSuffix}${guardSuffix}, ${result.errorCount} errors). ` +
        `State preserved — re-run ${proseQuoted(cdkdRemedy('cdkd destroy'))} / ${proseQuoted(cdkdRemedy('cdkd state destroy'))} to finish.`
    );
  } else if (result.errorCount === 0) {
    const targets = [...skippedStateTargets];
    const showHint = hintFor('cdkd state show', targets, 'Inspect it with');
    const orphanHint = dropHint(targets);
    logger.warn(
      `\n${yellow('⚠')} ${bold(`Stack ${plainOrDescribed(stackName, 'stack name')} partially destroyed`)} (${green(result.deletedCount)} deleted${retainedSuffix}${skippedSuffix}${guardSuffix}, ${result.errorCount} errors). ` +
        `cdkd did not confirm the skipped resource(s) were deleted, so they may still exist ` +
        `in AWS. ${SKIPPED_REMEDY}${blockedDropNote}` +
        hintHolesClause(targets) +
        // No trailing punctuation after a command: a pasted period would address a different
        // record.
        showHint +
        orphanHint
    );
  } else {
    const failedTargets = failedStateTargets.size > 0 ? [...failedStateTargets] : [stackName];
    // No drop hint while a journaled delete failed: dropping the record deletes the journal, its
    // only record.
    const orphanHint = journaledOrphanFailures > 0 ? '' : dropHint(failedTargets);
    const skippedTargets = [...skippedStateTargets];
    const skippedClause =
      skippedTargets.length > 0
        ? ` Separately, ${result.skippedCount} resource(s) were SKIPPED — cdkd did not confirm ` +
          `they were deleted, so they may still exist in AWS. ${SKIPPED_REMEDY}`
        : '';
    const skippedCommands =
      hintFor('cdkd state show', skippedTargets, 'Inspect it with') +
      dropHint(
        journaledOrphanFailures > 0 ? skippedTargets.filter((t) => t !== stackName) : skippedTargets
      );
    const dedupedCommands = (lines: string): string =>
      [...new Set(lines.split('\n').filter((l) => l !== ''))].map((l) => `\n${l}`).join('');
    logger.warn(
      `\n${yellow('⚠')} ${bold(`Stack ${plainOrDescribed(stackName, 'stack name')} partially destroyed`)} (${green(result.deletedCount)} deleted${retainedSuffix}${skippedSuffix}${guardSuffix}, ${red(result.errorCount)} errors). ` +
        `State preserved — re-run ${proseQuoted(cdkdRemedy('cdkd destroy'))} / ${proseQuoted(cdkdRemedy('cdkd state destroy'))} to clean up. ` +
        (journaledOrphanFailures > 0
          ? `${journaledOrphanFailures} of the failures are resources a failed deploy created that ` +
            `only the rollback journal records: re-run the destroy to retry them. Do not drop ` +
            `this stack's state record — that also deletes the journal, their only record.`
          : `If the same resource keeps failing, dropping the state record is the last resort: ` +
            `it removes the record without deleting AWS resources.`) +
        skippedClause +
        blockedDropNote +
        hintHolesClause([
          ...(orphanHint === '' ? [] : droppable(failedTargets)),
          ...skippedTargets,
        ]) +
        dedupedCommands(orphanHint + skippedCommands)
    );
  }
}
