import {
  holdInterrupts,
  interruptHeld,
  type InterruptHold,
} from '../../../state/lock-interrupt-guard.js';
import {
  loadJournalRetryingThrottles,
  withJournaledBaselines,
} from '../../../deployment/journaled-baseline-scope.js';
import { resourcesWithoutRedactedSiblingMembers } from '../../../deployment/sibling-redacted-baselines.js';
import { maskedMemberPaths } from '../../../provisioning/cloud-control/read-masked-members.js';
import { templateHeldMemberPaths } from '../../../provisioning/cloud-control/send-only-members.js';
import { withOffTemplateEchoesMasked } from '../../../deployment/secret-redaction.js';
import { withDefinitionsMasked } from '../../../deployment/secret-redaction/off-template-echo.js';
import { getLogger, type ConsoleLogger } from '../../../utils/logger.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import { writeAheadRevertAttestations } from './revert-attestation.js';
import { LockManager } from '../../../state/lock-manager.js';
import {
  type LockRecoveryContext,
  buildLockContentionMessage,
} from '../../../state/lock-contention-message.js';
import { AwsClients, runWithStackAwsClients } from '../../../utils/aws-clients.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import { hasOwnKey, defineOwnKey } from '../../../utils/own-keys.js';
import type { ProducerRegionEvidence } from '../../../deployment/producer-regions-scope.js';
import {
  type ResourceState,
  type StackState,
  stackInstanceIdCarriedFrom,
} from '../../../types/state.js';
import {
  unsettledPropertiesOf,
  unsettledItemsOf,
  withUnsettledProperties,
} from '../../../state/unsettled-properties.js';
import { secretNamePrintingBag } from '../../../deployment/secret-name-needles.js';
import { withPrintingSecrets } from '../../../deployment/resource-secrets-scope.js';
import { type StackDriftReport, matchOutcome, type DriftedOutcome } from './outcome.js';
import { DriftSecretResolvers } from './secret-resolution.js';
import { maskMarkedNoEchoBaseline } from './redaction.js';
import { type ApplyRevertUpdateArgs, revertDriftedOutcome } from './revert-outcome.js';
import {
  movedOutputs,
  readersLeftOnOldRevision,
  revisionMovesOfReRecords,
} from '../../../deployment/rollback-executor/revision-readers.js';
import { shownLogicalId } from '../../../deployment/rollback-executor/messages.js';
import { maskedMemberRevertRefusal, revertWriteOnlyResendNames } from './revert-write-only.js';
import { sdkRevertFillPaths, sdkRevertWriteOnlyNames } from './write-only-gaps.js';
import { awsEndpointOverrideActive } from '../../../utils/aws-client-defaults.js';
import { lookupDriftedCreateOnlyPaths } from './revert-create-only.js';
import { ccUpdateRefusedRevertReason } from '../../../provisioning/cc-update-refused-members.js';
import {
  blockedOutcomes,
  noteUnappliedRefusal,
  promotedKeysOf,
  refuseUnappliedMarkChanges,
  unappliedMarkRefusal,
  unreadUnsettledKeys,
  unreadUnsettledRefusal,
  withRevertMarks,
} from './revert-unapplied-mark.js';
import { saveAwsOrder } from './revert-own-order.js';
import {
  siblingRevertRefusal,
  customWriterRevertRefusal,
  unattributableIngressRevertRefusal,
  busStatementRevertRefusal,
  stackResourceTypes,
  otherStackTypesNaming,
  unreadableWriterRevertRefusal,
  siblingRevertWarning,
} from './revert-sibling.js';
import { type UnsetKeyRevert, unsetKeyRevertSplit } from './revert-unset-keys.js';
import { sentByFailedUpdates } from '../../../deployment/resent-updates.js';
import {
  type RevertRedetect,
  type RevertedResource,
  verifyRevertedStack,
} from './revert-verify.js';
import { withMovedResources } from './revert-moved-resources.js';
import {
  getSettledWriteOnlyPropertyPaths,
  getSnapshotTopLevelWriteOnlyProperties,
  isWriteOnlyEmulatorRegistryMissType,
  tryGetLiveTopLevelWriteOnlyProperties,
} from '../../../provisioning/write-only-properties.js';
import { reportAwsEmulatorRegistryMiss } from '../../../provisioning/describe-type.js';
import { finishRevertRun } from './revert-summary.js';
import { recordHoldsUnsentWork } from '../../../state/nested-child-record.js';
import { markNestedRowsForNextDeploy } from '../nested-child-record-mark.js';
import { deletedReferenceRefusals, revertTemplatePaths } from './revert-deleted-refs.js';
import {
  humanTextSink,
  printRevertPlan,
  confirmPrompt,
  runInDependencyOrder,
  revertCommandLine,
} from './plan.js';

type RevertArgs = Parameters<typeof runRevert> extends [unknown, ...infer Rest] ? Rest : never;

export async function revertAndMarkParents(...args: RevertArgs): Promise<false | void> {
  const [, , stateBackend, stateConfig, awsClients] = args;
  const leftToDeploy: StackDriftReport[] = [];
  const run: RevertRun = { leftToDeploy };
  try {
    return await runRevert(run, ...args);
  } finally {
    try {
      // A later stack's lock ends the run with an error; the earlier ones are saved.
      await markRevertedChildren(leftToDeploy, stateBackend, stateConfig, awsClients);
    } finally {
      run.interrupts?.end();
    }
  }
}

interface RevertRun {
  leftToDeploy: StackDriftReport[];
  /** From the first send to the last note in a parent: an interrupt between two locks waits too. */
  interrupts?: InterruptHold;
}

async function runRevert(
  run: RevertRun,
  reports: StackDriftReport[],
  // Writes must use the stack's own region: an upsert in the wrong region creates an untracked
  // twin.
  regionScope: (region: string) => { clients: AwsClients; registry: ProviderRegistry },
  stateBackend: S3StateBackend,
  stateConfig: { bucket: string; prefix: string },
  awsClients: AwsClients,
  options: {
    yes?: boolean;
    dryRun?: boolean;
    json?: boolean;
    concurrency?: number;
    profile?: string | undefined;
  },
  redetect: RevertRedetect
): Promise<false | void> {
  const { leftToDeploy } = run;
  const logger = getLogger();
  const savedByRun = new Map<StackDriftReport, StackState['resources']>();
  const out = humanTextSink(options.json);
  const lockRecovery: LockRecoveryContext = {
    profile: options.profile,
    stateBucket: stateConfig.bucket,
    statePrefix: stateConfig.prefix,
  };

  // Look up write-only names once, so the confirmed plan and the update read the same names.
  const unappliedRefusals = await refuseUnappliedMarkChanges(reports, regionScope);
  const writeOnlyResend = new Map<DriftedOutcome, readonly string[]>();
  const writeOnlyFilled = new Set<DriftedOutcome>();
  const writeOnlyUnknown = new Set<DriftedOutcome>();
  const siblingRefusals = new Map<DriftedOutcome, string>();
  const maskedRefusals = new Map<DriftedOutcome, string>();
  const ccUpdateRefused = new Set<DriftedOutcome>();
  const typesByReport = new Map(reports.map((report) => [report, stackResourceTypes(report)]));
  const writeOnlyLookups = new Map<string, Map<string, Promise<ReadonlySet<string> | undefined>>>();
  await Promise.all(
    reports.flatMap((report) =>
      report.outcomes.flatMap((o) => {
        if (o.kind !== 'drifted') return [];
        const record = report.state.resources[o.logicalId];
        if (!record) return [];
        const refuseSiblingWrite = (writeOnlyResend: readonly string[]) => {
          if (record.observedBaselineRefused) return false;
          const refusal =
            siblingRevertRefusal(
              o,
              typesByReport.get(report)!,
              { writeOnlyResend },
              otherStackTypesNaming(report, o.logicalId)
            ) ??
            customWriterRevertRefusal(o, report) ??
            unattributableIngressRevertRefusal(o, report) ??
            unreadableWriterRevertRefusal(o, report) ??
            busStatementRevertRefusal(o, report);
          if (!refusal) return false;
          siblingRefusals.set(o, refusal);
          return true;
        };
        if (refuseSiblingWrite([])) return [];
        const scope = regionScope(report.region);
        const { provider, provisionedBy } = scope.registry.getProviderFor({
          resourceType: o.resourceType,
          provisionedBy: record.provisionedBy,
        });
        if (provisionedBy !== 'cc-api') {
          if (awsEndpointOverrideActive()) return [];
          const sendOnly = provider.getDriftSendOnlyPaths?.(o.resourceType) ?? [];
          const names = sdkRevertWriteOnlyNames(
            record.properties,
            o.awsProperties,
            sdkRevertFillPaths(
              getSettledWriteOnlyPropertyPaths(o.resourceType),
              provider.getDriftUnknownPaths?.(o.resourceType, record.properties ?? {}) ?? [],
              sendOnly
            ),
            record.observedProperties ?? record.properties ?? {},
            sendOnly
          );
          if (names.length > 0) {
            writeOnlyResend.set(o, names);
            writeOnlyFilled.add(o);
          }
          return [];
        }
        const ccRefused = ccUpdateRefusedRevertReason(
          o.resourceType,
          record.properties ?? {},
          o.awsProperties ?? {}
        );
        if (ccRefused !== undefined) {
          maskedRefusals.set(o, ccRefused);
          ccUpdateRefused.add(o);
          return [];
        }
        let byType = writeOnlyLookups.get(report.region);
        if (!byType) {
          byType = new Map();
          writeOnlyLookups.set(report.region, byType);
        }
        let lookup = byType.get(o.resourceType);
        if (!lookup) {
          lookup = runWithStackAwsClients(scope.clients, async () => {
            const first = await tryGetLiveTopLevelWriteOnlyProperties(o.resourceType);
            const names = first ?? (await tryGetLiveTopLevelWriteOnlyProperties(o.resourceType));
            if (names === undefined && isWriteOnlyEmulatorRegistryMissType(o.resourceType)) {
              reportAwsEmulatorRegistryMiss(o.resourceType, 'the revert sends no write-only value');
              return new Set<string>();
            }
            if (names !== undefined) return names;
            const snapshot = getSnapshotTopLevelWriteOnlyProperties(o.resourceType);
            if (snapshot !== undefined) {
              logger.warn(
                safeMsg`cdkd could not read the ${o.resourceType} schema (cloudformation:DescribeType ` +
                  `failed twice): its write-only properties come from cdkd's committed ` +
                  `registry schema snapshot.`
              );
            }
            return snapshot;
          });
          byType.set(o.resourceType, lookup);
        }
        return [
          lookup.then((writeOnlyNames) => {
            if (writeOnlyNames === undefined) {
              writeOnlyUnknown.add(o);
              return;
            }
            const names = revertWriteOnlyResendNames(
              o.resourceType,
              record.properties,
              writeOnlyNames,
              o
            );
            const masked = maskedMemberPaths(o.resourceType);
            const maskedKeys = new Set(masked.map((path) => path[0]!));
            const sendable = revertWriteOnlyResendNames(
              o.resourceType,
              record.properties,
              maskedKeys,
              o
            );
            const unsendable = masked
              .filter(
                ([key]) => record.properties?.[key!] !== undefined && !sendable.includes(key!)
              )
              .map((path) => path.join('.'));
            if (unsendable.length > 0) {
              maskedRefusals.set(o, maskedMemberRevertRefusal(unsendable, 'masked'));
              return;
            }
            for (const key of sendable) if (!names.includes(key)) names.push(key);
            if (names.length > 0 && !refuseSiblingWrite(names)) writeOnlyResend.set(o, names);
          }),
        ];
      })
    )
  );

  const deletedRefRefusals = deletedReferenceRefusals(
    reports,
    (o, report) =>
      revertTemplatePaths(
        writeOnlyResend.get(o) ?? [],
        regionScope(report.region).registry.getProviderFor({
          resourceType: o.resourceType,
          provisionedBy: report.state.resources[o.logicalId]?.provisionedBy,
        }).provisionedBy === 'cc-api',
        templateHeldMemberPaths(o.resourceType)
      ),
    (o) => writeOnlyUnknown.has(o) || siblingRefusals.has(o) || maskedRefusals.has(o)
  );

  const createOnlyDrift = new Map<DriftedOutcome, readonly string[]>();
  await Promise.all(
    reports.flatMap((report) =>
      report.outcomes.flatMap((o) => {
        if (
          o.kind !== 'drifted' ||
          writeOnlyUnknown.has(o) ||
          siblingRefusals.has(o) ||
          maskedRefusals.has(o) ||
          deletedRefRefusals.has(o)
        )
          return [];
        const record = report.state.resources[o.logicalId];
        if (!record || record.observedBaselineRefused === true) return [];
        const scope = regionScope(report.region);
        const { provisionedBy } = scope.registry.getProviderFor({
          resourceType: o.resourceType,
          provisionedBy: record.provisionedBy,
        });
        if (provisionedBy !== 'cc-api') return [];
        return [
          runWithStackAwsClients(scope.clients, () =>
            lookupDriftedCreateOnlyPaths(o.resourceType, o.changes)
          ).then((paths) => {
            if (paths.length > 0) createOnlyDrift.set(o, paths);
          }),
        ];
      })
    )
  );

  const unsetKeys = new Map<DriftedOutcome, UnsetKeyRevert>();
  for (const report of reports) {
    for (const o of report.outcomes) {
      if (
        o.kind !== 'drifted' ||
        writeOnlyUnknown.has(o) ||
        createOnlyDrift.has(o) ||
        siblingRefusals.has(o) ||
        maskedRefusals.has(o) ||
        deletedRefRefusals.has(o)
      )
        continue;
      const record = report.state.resources[o.logicalId];
      if (!record || record.observedBaselineRefused === true) continue;
      const { provider, provisionedBy } = regionScope(report.region).registry.getProviderFor({
        resourceType: o.resourceType,
        provisionedBy: record.provisionedBy,
      });
      const split = unsetKeyRevertSplit(
        o.resourceType,
        record,
        o.changes,
        o.awsProperties,
        provisionedBy === 'cc-api' ? { ccRead: true } : { ccRead: false, provider }
      );
      if (
        split.reset.length > 0 ||
        split.refused.length > 0 ||
        Object.keys(split.resetByValue ?? {}).length > 0
      ) {
        unsetKeys.set(o, split);
      }
    }
  }
  const unsetKeyRefused = new Set(
    [...unsetKeys].filter(([, split]) => split.refused.length > 0).map(([o]) => o)
  );

  printRevertPlan(
    reports,
    out,
    lockRecovery,
    writeOnlyResend,
    writeOnlyUnknown,
    createOnlyDrift,
    unsetKeys,
    siblingRefusals,
    writeOnlyFilled,
    maskedRefusals,
    deletedRefRefusals
  );
  const blocked = blockedOutcomes({
    masked: maskedRefusals,
    deletedRef: deletedRefRefusals,
    sibling: siblingRefusals,
    writeOnlyUnknown,
    createOnly: createOnlyDrift,
    unsetRefused: unsetKeyRefused,
  });
  for (const [o, r] of unappliedRefusals)
    out.write(`${unappliedMarkRefusal(r.stack, o, r.keys, blocked, options.dryRun === true)}\n`);
  const unreadUnsettled = new Map<DriftedOutcome, string[]>();
  for (const report of reports) {
    for (const o of report.outcomes) {
      if (o.kind !== 'drifted') continue;
      const keys = unreadUnsettledKeys(report.state.resources[o.logicalId], o);
      if (keys.length === 0) continue;
      unreadUnsettled.set(o, keys);
      out.write(`${unreadUnsettledRefusal(report.stackName, o, keys)}\n`);
    }
  }

  if (options.dryRun) {
    logger.info('--dry-run: AWS will NOT be modified. Re-run without --dry-run to apply.');
    return;
  }

  if (!options.yes) {
    const ok = await confirmPrompt(
      `Push cdkd state values back into AWS for the resources shown above?`,
      out
    );
    if (!ok) {
      logger.info('Aborted.');
      return false;
    }
  }

  const lockManager = new LockManager(awsClients.s3, stateConfig);
  const owner = revertLockOwner();
  const concurrency = Math.max(1, options.concurrency ?? 4);

  const tally: RevertTally = {
    totalFailed: 0,
    totalSiblingRefused: 0,
    totalUnsupported: 0,
    totalSucceeded: 0,
    totalUnresolvable: 0,
    reverted: [],
  };
  const writeAheadFailedStacks: string[] = [];
  let notStarted = 0;
  run.interrupts = holdInterrupts();

  for (const report of reports) {
    const driftedOutcomes = report.outcomes.flatMap((o) =>
      matchOutcome<DriftedOutcome[]>(o, {
        drifted: (d) => {
          const unreadKeys = unreadUnsettled.get(d);
          if (unreadKeys !== undefined) {
            tally.totalUnappliedRefused = (tally.totalUnappliedRefused ?? 0) + 1;
            logger.error(unreadUnsettledRefusal(report.stackName, d, unreadKeys));
            return [];
          }
          const refusal8610 = unappliedRefusals.get(d);
          const logError = (line: string): void => logger.error(line);
          if (!noteUnappliedRefusal({ outcome: d, refusal: refusal8610, blocked, tally, logError }))
            return [];
          const masked = maskedRefusals.get(d);
          if (masked && ccUpdateRefused.has(d)) {
            tally.totalUnsupported++;
            logger.warn(
              safeMsg`  ⊘ ${report.stackName}/${d.logicalId} (${d.resourceType}): could not revert — ${masked}`
            );
            return [];
          }
          if (masked) {
            tally.totalUnresolvable++;
            logger.error(
              safeMsg`  ✗ ${report.stackName}/${d.logicalId} (${d.resourceType}): refused to revert — ${masked}`
            );
            return [];
          }
          const deletedRef = deletedRefRefusals.get(d);
          if (deletedRef) {
            tally.totalDeletedRefRefused = (tally.totalDeletedRefRefused ?? 0) + 1;
            logger.error(
              safeMsg`  ✗ ${report.stackName}/${d.logicalId} (${d.resourceType}): refused to revert — ` +
                deletedRef
            );
            return [];
          }
          const refusal = siblingRefusals.get(d);
          if (!refusal) return [d];
          tally.totalSiblingRefused++;
          logger.warn(siblingRevertWarning(report, d, refusal));
          return [];
        },
        clean: () => [],
        notCompared: () => [],
        unsupported: () => [],
        skipped: () => [],
        deleted: () => [],
      })
    );
    // A refused key whose read did not show the deploy's value is marked for the next deploy.
    const promotedByLogicalId = new Map<string, readonly string[]>();
    for (const o of report.outcomes) {
      if (o.kind !== 'drifted') continue;
      const keys = promotedKeysOf(o);
      if (keys.length > 0) promotedByLogicalId.set(o.logicalId, keys);
    }
    if (driftedOutcomes.length === 0 && promotedByLogicalId.size === 0) {
      continue;
    }
    if (interruptHeld()) {
      notStarted += driftedOutcomes.length;
      continue;
    }
    const scope = regionScope(report.region);
    await runWithStackAwsClients(scope.clients, async () => {
      const acquired = await lockManager.acquireLock(
        report.stackName,
        report.region,
        owner,
        'drift-revert'
      );
      if (!acquired) {
        throw new Error(
          await buildLockContentionMessage({
            lockManager,
            stackName: report.stackName,
            region: report.region,
            recovery: lockRecovery,
          })
        );
      }
      const narrowedByLogicalId = new Map<string, Record<string, unknown>>();
      const reRecordedByLogicalId = new Map<
        string,
        {
          physicalId: string;
          attributes: Record<string, unknown> | undefined;
          sameContentVersions?: ResourceState['sameContentVersions'];
        }
      >();
      const settledByRevert = new Map<string, ResourceState>();
      // Resolve each secret reference in its origin region: the wrong region can succeed and
      // install a foreign credential on a live resource.
      try {
        // Must run before any send, so a killed revert leaves no record attesting an outdated
        // secret version.
        try {
          await writeAheadRevertAttestations(
            report,
            driftedOutcomes
              .filter(
                (o) =>
                  !writeOnlyUnknown.has(o) && !createOnlyDrift.has(o) && !unsetKeyRefused.has(o)
              )
              .map((o) => o.logicalId),
            stateBackend
          );
        } catch (err) {
          const refused = new CdkdError(
            `${report.stackName} (${report.region}): nothing reverted -- cdkd could not save state ` +
              `before sending secret values (${describeAwsFailure(err).detail}). Re-run once state writes succeed.`,
            'DRIFT_REVERT_WRITE_AHEAD_FAILED',
            err instanceof Error ? err : undefined
          );
          logger.error(refused.message);
          writeAheadFailedStacks.push(`${report.stackName} (${report.region})`);
          return;
        }
        const revertSecretResolvers = new DriftSecretResolvers(report.region);
        const revertProducerRegions = report.producerRegions;
        let journalRead: ReturnType<ApplyRevertUpdateArgs['sentByFailedUpdates']> | undefined;
        const sentOfFailedUpdates = (): NonNullable<typeof journalRead> =>
          (journalRead ??= loadJournalRetryingThrottles(
            stateBackend,
            report.stackName,
            report.region
          ).then((journal) => sentByFailedUpdates(report.state, journal?.segments)));
        const dependenciesOf = (id: string): readonly string[] => {
          const { resources } = report.state;
          const dependencies = hasOwnKey(resources, id) ? resources[id]?.dependencies : undefined;
          return Array.isArray(dependencies)
            ? dependencies.filter((d) => typeof d === 'string')
            : [];
        };
        const tasks = driftedOutcomes.map((outcome) => ({
          id: outcome.logicalId,
          run: () =>
            withPrintingSecrets(
              secretNamePrintingBag(outcome.logicalId, report.state.resources),
              async () => {
                await revertDriftedOutcome({
                  logger,
                  tally,
                  report,
                  stackTypes: typesByReport.get(report)!,
                  scope,
                  revertSecretResolvers,
                  revertProducerRegions,
                  narrowedByLogicalId,
                  reRecordedByLogicalId,
                  settledByRevert,
                  sentByFailedUpdates: sentOfFailedUpdates,
                  outcome,
                  writeOnlyResend: writeOnlyResend.get(outcome) ?? [],
                  writeOnlyLookupFailed: writeOnlyUnknown.has(outcome),
                  createOnlyDrift: createOnlyDrift.get(outcome) ?? [],
                  unsetKeys: unsetKeys.get(outcome),
                });
              }
            ),
        }));

        await withJournaledBaselines(
          report.state,
          () => loadJournalRetryingThrottles(stateBackend, report.stackName, report.region),
          async () => {
            notStarted += (
              await runInDependencyOrder(tasks, dependenciesOf, concurrency, interruptHeld)
            ).length;
          }
        );

        if (
          narrowedByLogicalId.size > 0 ||
          reRecordedByLogicalId.size > 0 ||
          settledByRevert.size > 0 ||
          promotedByLogicalId.size > 0
        ) {
          const resources: Record<string, ResourceState> = { ...report.state.resources };
          let settledCount = 0;
          let leftCount = 0;
          for (const [logicalId, settled] of settledByRevert) {
            const existing = resources[logicalId];
            if (!existing) continue;
            resources[logicalId] = withRevertMarks(existing, settled);
            const left = unsettledPropertiesOf(settled);
            const before = unsettledPropertiesOf(existing);
            if ([...before].some((name) => !left.has(name))) settledCount++;
            const itemsBefore = unsettledItemsOf(existing);
            const newItem = [...unsettledItemsOf(settled)].some(([path, items]) =>
              [...items].some((item) => itemsBefore.get(path)?.has(item) !== true)
            );
            if (newItem || [...left].some((name) => !before.has(name))) leftCount++;
          }
          let promotedCount = 0;
          for (const [logicalId, keys] of promotedByLogicalId) {
            const existing = resources[logicalId];
            if (!existing) continue;
            const marked = withUnsettledProperties(existing, keys);
            if (marked === existing) continue;
            resources[logicalId] = marked;
            promotedCount++;
          }
          let recordedCount = 0;
          const liveByLogicalId = new Map<string, Record<string, unknown>>();
          for (const o of report.outcomes) {
            if (o.kind === 'drifted') liveByLogicalId.set(o.logicalId, o.awsProperties);
          }
          for (const [logicalId, delta] of narrowedByLogicalId) {
            const existing = resources[logicalId];
            if (!existing) continue;
            const hasObserved = existing.observedProperties !== undefined;
            const baselineSource = hasObserved ? existing.observedProperties : existing.properties;
            const newBaseline = JSON.parse(JSON.stringify(baselineSource ?? {})) as Record<
              string,
              unknown
            >;
            let changed = false;
            for (const [key, value] of Object.entries(delta)) {
              // Only keys the baseline already declares may move; inserting an AWS echo would turn
              // --revert into --accept.
              if (!hasOwnKey(newBaseline, key)) continue;
              if (value === undefined) {
                delete newBaseline[key];
                changed = true;
                continue;
              }
              // On a template-only baseline record drops only: sent values carry AWS-authored
              // paths that would corrupt `properties`.
              if (!hasObserved) continue;
              defineOwnKey(newBaseline, key, value);
              changed = true;
            }
            if (!changed) continue;
            recordedCount++;
            const live = liveByLogicalId.get(logicalId);
            const writtenBaseline = maskMarkedNoEchoBaseline(
              newBaseline,
              existing,
              hasObserved,
              live
            );
            resources[logicalId] = hasObserved
              ? { ...existing, observedProperties: writtenBaseline }
              : { ...existing, properties: writtenBaseline };
            if (hasObserved) {
              resources[logicalId] = withOffTemplateEchoesMasked(
                resources[logicalId]!,
                live === undefined ? {} : { readback: live },
                new Set([report.region, report.stackName])
              );
            }
          }
          let reRecordedCount = 0;
          for (const [logicalId, identity] of reRecordedByLogicalId) {
            const existing = resources[logicalId];
            if (!existing) continue;
            reRecordedCount++;
            const { attributes: _replaced, ...rest } = existing;
            resources[logicalId] = {
              ...rest,
              physicalId: identity.physicalId,
              ...(identity.attributes !== undefined && { attributes: identity.attributes }),
              ...(identity.sameContentVersions && {
                sameContentVersions: identity.sameContentVersions,
              }),
            };
          }

          if (
            recordedCount === 0 &&
            reRecordedCount === 0 &&
            settledCount + leftCount + promotedCount === 0
          ) {
            return;
          }
          const recordedParts: string[] = [];
          if (recordedCount > 0) {
            recordedParts.push(
              `the value the provider actually applied on ${recordedCount} resource(s)`
            );
          }
          if (reRecordedCount > 0) {
            recordedParts.push(
              `the identity the revert returned on ${reRecordedCount} resource(s)`
            );
          }
          if (settledCount > 0) {
            recordedParts.push(
              `that a failed deploy's unsettled properties are settled on ${settledCount} resource(s)`
            );
          }
          const leftWhat = 'which properties the revert left for the next deploy to send again';
          if (leftCount > 0) recordedParts.push(`${leftWhat} on ${leftCount} resource(s)`);
          if (promotedCount > 0) {
            recordedParts.push(
              `which refused properties the next deploy sends again on ${promotedCount} resource(s)`
            );
          }
          const recordedWhat = recordedParts.join(' and ');

          // Every writer that rebuilds state outside a deploy drops `skippedOutputs`.
          const { skippedOutputs: _droppedByRevert, ...carriedState } = report.state;
          const moves = revisionMovesOfReRecords(report.state.resources, reRecordedByLogicalId);
          const newState: StackState = {
            ...carriedState,
            ...stackInstanceIdCarriedFrom(report.state),
            // The save itself checks this stack's records only.
            resources: resourcesWithoutRedactedSiblingMembers(
              withDefinitionsMasked(resources),
              report.crossStackWriters?.siblings ?? {}
            ),
            outputs: movedOutputs(report.state, moves, report.stackName, logger, 'revert'),
            lastModified: Date.now(),
          };
          const saveOptions: { expectedEtag?: string; migrateLegacy?: boolean } = {
            expectedEtag: report.etag,
          };
          if (report.migrationPending) {
            saveOptions.migrateLegacy = true;
          }
          // Best-effort: AWS is already reverted, and throwing here would skip later stacks under
          // --all.
          try {
            await stateBackend.saveState(report.stackName, report.region, newState, saveOptions);
            savedByRun.set(report, newState.resources);
            if (moves.size > 0 || recordHoldsUnsentWork(newState)) leftToDeploy.push(report);
            logger.info(
              `✓ State updated for ${report.stackName} (${report.region}): recorded ${recordedWhat}.`
            );
            const left = moves.size === 0 ? [] : readersLeftOnOldRevision(resources, moves);
            if (left.length > 0) {
              logger.warn(
                safeMsg`${report.stackName} (${report.region}): reverting ${[...moves.keys()].map(shownLogicalId).join(', ')} gave it a new revision ARN or address, but ${left.map(shownLogicalId).join(', ')} still reference the one recorded before, which AWS may no longer hold. Run ${proseQuoted(cdkdRemedy('cdkd deploy', report.stackName))} to move them to the current value.`
              );
            }
          } catch (err) {
            const revertAgain = revertCommandLine(report.stackName, report.region);
            const unrecorded = [
              ...(recordedCount > 0 ? ['the value the provider actually applied'] : []),
              ...(reRecordedCount > 0 ? ['the identity the revert returned'] : []),
              ...(settledCount > 0
                ? ["that a failed deploy's unsettled properties are settled"]
                : []),
              ...(leftCount > 0 ? [leftWhat] : []),
              ...(promotedCount > 0
                ? ['which refused properties the next deploy sends again']
                : []),
            ].join(' and ');
            logger.warn(
              `Reverted ${report.stackName} (${report.region}), but could not record ${unrecorded}: ` +
                `${describeAwsFailure(err).detail}.` +
                // Keep this before the narrowing text, whose `Revert with:` line must print last.
                (reRecordedCount > 0
                  ? ` The state record still holds the physical id and attributes from before ` +
                    `the revert, which a later 'Fn::GetAtt' and 'cdkd export' read. Re-running the ` +
                    `revert does not repair it, since the revert landed; a later deploy that updates ` +
                    `this resource records the identity its update returns.`
                  : '') +
                (recordedCount > 0
                  ? ` The next 'cdkd drift' will report the same difference — ` +
                    (revertAgain === undefined
                      ? `re-run ${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))} for this stack once the state write can succeed.`
                      : `re-run the command below once the state write can succeed.` +
                        `\nRevert with: ${revertAgain}`)
                  : '')
            );
          }
        }
      } finally {
        await lockManager.releaseLock(report.stackName, report.region).catch((err) => {
          logger.warn(
            `Failed to release lock for ${report.stackName} (${report.region}): ` +
              describeAwsFailure(err).detail
          );
        });
      }
    });
  }

  // After every report: a parent of this run is saved with the ETag it was loaded with.
  await markRevertedChildren(leftToDeploy, stateBackend, stateConfig, awsClients);

  if (interruptHeld()) {
    logger.warn(
      safeMsg`Interrupted: reverted ${tally.totalSucceeded} resource(s); ` +
        safeMsg`${notStarted} not started. Run ${proseQuoted(cdkdRemedy('cdkd drift'))} to see what still differs.`
    );
    return;
  }
  // The re-read below changes nothing in AWS, and a lock it takes holds the signal itself.
  run.interrupts.end();

  let totalNotApplied = 0;
  let totalWithheld = 0;
  let totalUnverified = 0;
  let totalIntroduced = 0;
  let totalRemovalLeft = 0;
  for (const report of reports) {
    const reverted = tally.reverted.filter(
      (r) => r.stackName === report.stackName && r.region === report.region
    );
    if (reverted.length === 0) continue;
    const verified = await verifyRevertedStack(
      report.stackName,
      report.region,
      withMovedResources(reverted, report.outcomes),
      redetect,
      logger
    );
    totalNotApplied += verified.notApplied;
    totalWithheld += verified.withheld;
    totalUnverified += verified.unverified;
    totalIntroduced += verified.introduced;
    totalRemovalLeft += verified.removalLeft ?? 0;
    const unsaved = await saveAwsOrder(
      report,
      verified.asSent ?? [],
      {
        stateBackend,
        lockManager: new LockManager(awsClients.s3, stateConfig),
        owner: revertLockOwner(),
        logger,
      },
      savedByRun.get(report) ?? report.state.resources
    ).catch((error: unknown) => describeAwsFailure(error).detail);
    if (unsaved !== undefined) {
      logger.warn(
        safeMsg`${report.stackName} (${report.region}): reverted, but AWS answers a list in another order than the one sent, and cdkd could not record that order: ${unsaved}. The next 'cdkd drift' reports the order; to record it, run ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))}.`
      );
    }
  }

  finishRevertRun(
    tally,
    { totalNotApplied, totalWithheld, totalUnverified, totalIntroduced, totalRemovalLeft },
    writeAheadFailedStacks,
    logger
  );
}

const revertLockOwner = (): string =>
  `${process.env['USER'] || 'unknown'}@${process.env['HOSTNAME'] || 'host'}:${process.pid}`;

async function markRevertedChildren(
  leftToDeploy: StackDriftReport[],
  stateBackend: S3StateBackend,
  stateConfig: { bucket: string; prefix: string },
  awsClients: AwsClients
): Promise<void> {
  if (leftToDeploy.length === 0) return;
  const logger = getLogger();
  const lockManager = new LockManager(awsClients.s3, stateConfig);
  for (const { stackName, region } of leftToDeploy.splice(0)) {
    let failure: string | undefined;
    try {
      const { lockedBy } = await markNestedRowsForNextDeploy(stackName, region, {
        stateBackend,
        lockManager,
        owner: revertLockOwner(),
        operation: 'drift-revert',
      });
      if (lockedBy !== undefined) failure = safeMsg`${lockedBy} is locked by another run`;
    } catch (error) {
      failure = describeAwsFailure(error).detail;
    }
    if (failure === undefined) continue;
    logger.warn(
      safeMsg`${stackName} (${region}): could not note in the parent stack that this nested stack has a value to send again: ${failure}.` +
        safeMsg` The next deploy may skip it; re-run ${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))} if it still shows drift.`
    );
  }
}

export interface RevertTally {
  totalFailed: number;
  totalSiblingRefused: number;
  totalUnsupported: number;
  totalSucceeded: number;
  totalUnresolvable: number;
  totalUnappliedRefused?: number;
  totalDeploySentRefused?: number;
  totalDeletedRefRefused?: number;
  totalFeatureStatusUnread?: number;
  reverted: RevertedResource[];
}

export interface RevertDriftedOutcomeArgs {
  stackTypes: ReadonlySet<string>;
  logger: ConsoleLogger;
  tally: RevertTally;
  report: StackDriftReport;
  scope: { clients: AwsClients; registry: ProviderRegistry };
  revertSecretResolvers: DriftSecretResolvers;
  revertProducerRegions: ProducerRegionEvidence;
  narrowedByLogicalId: Map<string, Record<string, unknown>>;
  reRecordedByLogicalId: Map<
    string,
    {
      physicalId: string;
      attributes: Record<string, unknown> | undefined;
      sameContentVersions?: ResourceState['sameContentVersions'];
    }
  >;
  settledByRevert: Map<string, ResourceState>;
  sentByFailedUpdates: ApplyRevertUpdateArgs['sentByFailedUpdates'];
  outcome: DriftedOutcome;
  writeOnlyResend: readonly string[];
  writeOnlyLookupFailed: boolean;
  createOnlyDrift: readonly string[];
  unsetKeys: UnsetKeyRevert | undefined;
}
