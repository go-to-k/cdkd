/**
 * `cdkd drift`: `--revert`: the per-stack driver and its summary.
 * Split out of `../drift.ts`, which re-exports the public names.
 */
import { maskedMemberPaths } from '../../../provisioning/cloud-control/read-masked-members.js';
import { withOffTemplateEchoesMasked } from '../../../deployment/secret-redaction.js';
import { getLogger, type ConsoleLogger } from '../../../utils/logger.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../../../utils/pasteable-command.js';
import { CdkdError, PartialFailureError } from '../../../utils/error-handler.js';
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
  withUnsettledProperties,
  withoutUnsettledProperties,
  unsettledPropertiesOf,
  unsettledItemsField,
} from '../../../state/unsettled-properties.js';
import { secretNamePrintingBag } from '../../../deployment/secret-name-needles.js';
import { withPrintingSecrets } from '../../../deployment/resource-secrets-scope.js';
import { type StackDriftReport, matchOutcome, type DriftedOutcome } from './outcome.js';
import { DriftSecretResolvers } from './secret-resolution.js';
import { maskMarkedNoEchoBaseline } from './redaction.js';
import { revertDriftedOutcome } from './revert-outcome.js';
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
import { refuseUnappliedMarkChanges, unappliedMarkRefusal } from './revert-unapplied-mark.js';
import {
  siblingRevertRefusal,
  customWriterRevertRefusal,
  stackResourceTypes,
  otherStackTypesNaming,
  unreadableWriterRevertRefusal,
  siblingRevertWarning,
} from './revert-sibling.js';
import { type UnsetKeyRevert, unsetKeyRevertSplit } from './revert-unset-keys.js';
import {
  type RevertRedetect,
  type RevertedResource,
  verifyRevertedStack,
} from './revert-verify.js';
import {
  getSettledWriteOnlyPropertyPaths,
  getSnapshotTopLevelWriteOnlyProperties,
  isWriteOnlyEmulatorRegistryMissType,
  tryGetLiveTopLevelWriteOnlyProperties,
} from '../../../provisioning/write-only-properties.js';
import { reportAwsEmulatorRegistryMiss } from '../../../provisioning/describe-type.js';
import { REVERT_RECREATE_REMEDY } from '../../../provisioning/revert-no-replace.js';
import {
  humanTextSink,
  printRevertPlan,
  confirmPrompt,
  runWithConcurrency,
  revertCommandLine,
} from './plan.js';

/**
 * `--revert`: AWS ← state.
 *
 * For each drifted resource that passes the checks, call `provider.update(logicalId, physicalId,
 * resourceType, properties /*new*\/, previousProperties /*old*\/)` with:
 *   - `properties` = `buildRevertNewProperties(...)` — the AWS-current
 *     snapshot with the drifted top-level subtrees overlaid by the
 *     state-recorded `observedProperties`. Non-drifted keys carry their
 *     AWS-current values, so a diff-based provider's update sees
 *     `newVal === oldVal` and produces no AWS-side mutation for them
 *     (load-bearing — see helper docstring for why "drifted-only
 *     partial" is not safe).
 *   - `previousProperties` = AWS-current properties (the previous-known
 *     truth, captured during the drift read so we don't re-issue it).
 *
 * Per-resource failures are collected and surface as `PartialFailureError`
 * (exit 2) at the end. The run records provider-reported narrowings
 * ({@link collectNarrowedTopLevelKeys}, #1644) and checks for remaining drift.
 *
 * The per-stack lock is acquired before any update so a concurrent
 * `cdkd deploy` cannot race the in-flight property changes.
 */
export async function runRevert(
  reports: StackDriftReport[],
  // go-to-k/cdkd#4283: each stack's WRITES go through its own region's clients
  // and providers, as its detection reads do. Through the command's registry a
  // stack in another region was updated in the wrong one, and an upsert there
  // (`PutMetricAlarm`, `PutParameter`, `PutRule`) created an untracked twin.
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
  // go-to-k/cdkd#7025 step 6: re-runs the command's own detection on a stack,
  // so the verification compares with the same pipeline `cdkd drift` does.
  redetect: RevertRedetect
): Promise<false | void> {
  const logger = getLogger();
  // Issue #2230: see the note in `runAccept`.
  const out = humanTextSink(options.json);
  // The recovery command a contention message suggests must resolve to the
  // SAME lock object this command was working on — `cdkd force-unlock`
  // re-resolves the bucket from the ambient profile otherwise (issue #2170).
  const lockRecovery: LockRecoveryContext = {
    profile: options.profile,
    stateBucket: stateConfig.bucket,
    statePrefix: stateConfig.prefix,
  };

  // go-to-k/cdkd#6498: the write-only properties each Cloud Control routed
  // update also sends, looked up ONCE so the plan (printed before the
  // confirmation) and the update read the same names. One lookup per region
  // and type, in that stack's own region scope, as the update's own is.
  // go-to-k/cdkd#8610: changes under a key AWS was never seen taking leave the plan.
  const unappliedRefusals = await refuseUnappliedMarkChanges(reports, regionScope);
  const writeOnlyResend = new Map<DriftedOutcome, readonly string[]>();
  // go-to-k/cdkd#8427: the SDK-routed ones among them, filled on both sides.
  const writeOnlyFilled = new Set<DriftedOutcome>();
  // go-to-k/cdkd#7240: Cloud Control routed outcomes whose lookup failed and
  // whose type cdkd's committed registry snapshot does not carry (#7253). The
  // update cannot be built without the names: the send bag is the readback,
  // which holds no write-only value, so the update would either leave the
  // template's out (a handler default applied, #6498; a model AWS refuses, as
  // an EventBridge connection's `AuthParameters` without its password under a
  // DescribeType throttle storm) or re-add a key readback-shaped. Refused
  // before any update, in the plan and in the run.
  const writeOnlyUnknown = new Set<DriftedOutcome>();
  const siblingRefusals = new Map<DriftedOutcome, string>();
  // go-to-k/cdkd#8506: a masked member with no value to send; refused in the plan and the run.
  const maskedRefusals = new Map<DriftedOutcome, string>();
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
            unreadableWriterRevertRefusal(o, report);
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
          // go-to-k/cdkd#8427: an SDK provider's update is built from the
          // read too; the keys whose template value it fills at a nested
          // write-only position its provider declares unreadable, where
          // neither side holds one (`write-only-gaps.ts`). From the settled
          // paths (the committed snapshot until a lookup settles): no
          // lookup. Not on AWS Emulator, whose OIDC refusal
          // (go-to-k/cdkd#8399) stands as it is.
          if (awsEndpointOverrideActive()) return [];
          const names = sdkRevertWriteOnlyNames(
            record.properties,
            o.awsProperties,
            sdkRevertFillPaths(
              getSettledWriteOnlyPropertyPaths(o.resourceType),
              provider.getDriftUnknownPaths?.(o.resourceType, record.properties ?? {}) ?? [],
              provider.getDriftSendOnlyPaths?.(o.resourceType) ?? []
            ),
            record.observedProperties ?? record.properties ?? {}
          );
          // Both sides take the same value, so the names are no write of their
          // own: the sibling check reads the payload the update sends
          // (`applyRevertUpdate`), not these names.
          if (names.length > 0) {
            writeOnlyResend.set(o, names);
            writeOnlyFilled.add(o);
          }
          return [];
        }
        let byType = writeOnlyLookups.get(report.region);
        if (!byType) {
          byType = new Map();
          writeOnlyLookups.set(report.region, byType);
        }
        let lookup = byType.get(o.resourceType);
        if (!lookup) {
          // go-to-k/cdkd#7240: a failed lookup is asked once more (a fresh
          // throttle-retry budget), then answered from the snapshot. The live
          // variant, so the retry and the warning below see the failure.
          lookup = runWithStackAwsClients(scope.clients, async () => {
            const first = await tryGetLiveTopLevelWriteOnlyProperties(o.resourceType);
            const names = first ?? (await tryGetLiveTopLevelWriteOnlyProperties(o.resourceType));
            // An emulator registry miss is no failure: the update reads it as
            // "none" too, and no permission would help (#6249).
            if (names === undefined && isWriteOnlyEmulatorRegistryMissType(o.resourceType)) {
              reportAwsEmulatorRegistryMiss(o.resourceType, 'the revert sends no write-only value');
              return new Set<string>();
            }
            if (names !== undefined) return names;
            // go-to-k/cdkd#7253: the committed registry snapshot answers, as it
            // does for the update's own lookup; a type it does not carry stays
            // refused below.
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
            // go-to-k/cdkd#8506: a declared member the read masks goes back from
            // the template too; one cdkd has no value for refuses, in the plan.
            // The keys are sent whole, so one holding a mask or an intrinsic
            // anywhere has no value to send (the write-only names' own filter).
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

  // go-to-k/cdkd#7989: Cloud Control routed outcomes whose revert would
  // change a create-only property. Cloud Control refuses any patch touching
  // one, so the update could never succeed; refused in the plan and before
  // any update. An SDK provider decides its own create-only paths (IAM keeps
  // the recorded name and reverts the rest; others refuse with the re-create
  // remedy), so it is left to them.
  const createOnlyDrift = new Map<DriftedOutcome, readonly string[]>();
  await Promise.all(
    reports.flatMap((report) =>
      report.outcomes.flatMap((o) => {
        if (
          o.kind !== 'drifted' ||
          writeOnlyUnknown.has(o) ||
          siblingRefusals.has(o) ||
          maskedRefusals.has(o)
        )
          return [];
        const record = report.state.resources[o.logicalId];
        // Refused before this arm in the plan and the run, so not looked up.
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

  // A drifted key unset at capture needs a known reset or an update
  // that restores its alternate (#8266). Otherwise refuse the resource in
  // the plan and before any update. No AWS call.
  const unsetKeys = new Map<DriftedOutcome, UnsetKeyRevert>();
  for (const report of reports) {
    for (const o of report.outcomes) {
      if (
        o.kind !== 'drifted' ||
        writeOnlyUnknown.has(o) ||
        createOnlyDrift.has(o) ||
        siblingRefusals.has(o) ||
        maskedRefusals.has(o)
      )
        continue;
      const record = report.state.resources[o.logicalId];
      if (!record || record.observedBaselineRefused === true) continue;
      const { provider, provisionedBy } = regionScope(report.region).registry.getProviderFor({
        resourceType: o.resourceType,
        provisionedBy: record.provisionedBy,
      });
      // go-to-k/cdkd#8234: an SDK provider's read lists the keys it declares.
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
    maskedRefusals
  );
  for (const [o, r] of unappliedRefusals)
    out.write(`${unappliedMarkRefusal(r.stack, o, r.keys)}\n`);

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
  const owner = `${process.env['USER'] || 'unknown'}@${process.env['HOSTNAME'] || 'host'}:${process.pid}`;
  const concurrency = Math.max(1, options.concurrency ?? 4);

  const tally: RevertTally = {
    totalFailed: 0,
    totalSiblingRefused: 0,
    totalUnsupported: 0,
    totalSucceeded: 0,
    // Issue #1914 (minor): counted apart from `totalFailed`, whose summary line
    // calls every entry an "AWS update failure". A resource cdkd could not
    // re-resolve never reached `provider.update` at all, and telling the user to
    // look at an update that did not happen sends them to the wrong place.
    totalUnresolvable: 0,
    reverted: [],
  };
  // go-to-k/cdkd#6824: stacks whose write-ahead state save failed. Counted
  // apart from `totalFailed` (an AWS update failure): no update ran on them.
  const writeAheadFailedStacks: string[] = [];

  for (const report of reports) {
    // Issue #2135: exhaustive for the same reason `--accept` is — and the
    // stakes are higher here, since this is the arm that WRITES to AWS.
    const driftedOutcomes = report.outcomes.flatMap((o) =>
      matchOutcome<DriftedOutcome[]>(o, {
        drifted: (d) => {
          const unapplied = unappliedRefusals.get(d);
          if (unapplied) {
            tally.totalUnappliedRefused = (tally.totalUnappliedRefused ?? 0) + 1;
            logger.error(unappliedMarkRefusal(unapplied.stack, d, unapplied.keys));
            if (d.changes.length === 0) return [];
          }
          // No write-ahead attestation change for a refused resource.
          const masked = maskedRefusals.get(d);
          if (masked) {
            tally.totalUnresolvable++;
            logger.error(
              safeMsg`  ✗ ${report.stackName}/${d.logicalId} (${d.resourceType}): refused to revert — ${masked}`
            );
            return [];
          }
          const refusal = siblingRefusals.get(d);
          if (!refusal) return [d];
          tally.totalSiblingRefused++;
          logger.warn(siblingRevertWarning(report, d, refusal));
          return [];
        },
        // Only a drifted outcome has a state value worth pushing back. A
        // `notCompared` one must never be swept in with `clean`: cdkd could not
        // resolve what its state records, so it does not know what to write —
        // and a revert that guesses installs a wrong value on a live resource,
        // which is the #2108 defect this file already refuses per resource.
        clean: () => [],
        notCompared: () => [],
        unsupported: () => [],
        skipped: () => [],
        // Refused by name before this runs (`refuseDeletedForRemediation`,
        // go-to-k/cdkd#4283): there is no AWS-current value for a resource
        // AWS reports gone, and nothing here can recreate one.
        deleted: () => [],
      })
    );
    if (driftedOutcomes.length === 0) {
      continue;
    }
    const scope = regionScope(report.region);
    await runWithStackAwsClients(scope.clients, async () => {
      // Check the boolean (issue #2161): a bare `acquireLock` returns `false` for
      // a live foreign lock without throwing, so the discarded return let `drift
      // --revert` issue `provider.update` against live AWS under a concurrent
      // deploy and then release that deploy's lock. Throwing on `!acquired`
      // aborts before any provider call.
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
      // Provider-reported narrowings, keyed by logical id (issue #1644).
      // Collected inside the concurrent tasks and applied to state ONCE, under
      // the same lock, after they all settle.
      const narrowedByLogicalId = new Map<string, Record<string, unknown>>();
      // go-to-k/cdkd#4476: the identity half of each revert's answer — the
      // physical id and the redacted `attributes` the record takes from
      // `update()`'s result, keyed by logical id and present only where they
      // differ from the record. Applied in the same single write as the
      // narrowings above.
      const reRecordedByLogicalId = new Map<
        string,
        { physicalId: string; attributes: Record<string, unknown> | undefined }
      >();
      // go-to-k/cdkd#5380: the reverted records whose `unsettledProperties`
      // the same write clears.
      const settledByRevert = new Map<string, ResourceState>();
      // Issue #1914: one resolver per stack, re-resolving the secret expressions
      // the state baseline stores so the provider is handed the concrete value.
      // Deliberately NOT the drift-detection run's map: that one is keyed
      // plaintext -> expression (the redaction direction), and a revert needs the
      // resolution direction, against AWS as it is NOW rather than as it was when
      // the report was built.
      //
      // Issue [#2108](https://github.com/go-to-k/cdkd/issues/2108): a BAG of
      // resolvers, one per region that must answer, because this is the arm that
      // WRITES. `desiredProperties` goes straight to `provider.update`, so a
      // reference re-resolved in the wrong region does not fail — it succeeds
      // with a foreign credential and installs it on a live resource. Each
      // reference is routed by `classifyReplaySecretRegion`, and a reference
      // whose origin cannot be established is REFUSED before any update.
      try {
        // go-to-k/cdkd#6824: before any send, so a revert killed after AWS
        // took the current secret version leaves no record attesting another.
        // A failed write reverts nothing on this stack and counts its drifted
        // resources failed; under `--all` the other stacks still revert.
        try {
          await writeAheadRevertAttestations(
            report,
            // A resource refused for its failed write-only lookup is sent
            // nothing, so its attestation stays (#7240).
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
        // The foreign-region evidence for this stack, as the detection site read
        // it — a nested child's ancestors included (go-to-k/cdkd#4213).
        const revertProducerRegions = report.producerRegions;
        // go-to-k/cdkd#3869: each revert runs under the resource's printing bag,
        // so a name derived from a secret is masked on every line it logs: the
        // provider's own, the retry lines and the failure line naming AWS's text.
        const tasks = driftedOutcomes.map(
          (outcome) => () =>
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
                  outcome,
                  writeOnlyResend: writeOnlyResend.get(outcome) ?? [],
                  writeOnlyLookupFailed: writeOnlyUnknown.has(outcome),
                  createOnlyDrift: createOnlyDrift.get(outcome) ?? [],
                  unsetKeys: unsetKeys.get(outcome),
                });
              }
            )
        );

        await runWithConcurrency(tasks, concurrency);

        // Persist the provider-reported narrowings (issue #1644), still under
        // the stack lock. Written to the SAME field the drift comparator uses as
        // its baseline — `observedProperties` when the resource has one, else
        // `properties` — exactly as `--accept` does, so the next `cdkd drift`
        // compares AWS against what the provider said it delivered. `properties`
        // is left alone when an observed capture exists: it is the user's
        // last-deployed TEMPLATE intent, and a narrowing is an AWS-side fact,
        // not a template edit.
        //
        // The same write carries each revert's returned identity
        // (go-to-k/cdkd#4476), applied after the narrowing to the same record.
        if (
          narrowedByLogicalId.size > 0 ||
          reRecordedByLogicalId.size > 0 ||
          settledByRevert.size > 0
        ) {
          const resources: Record<string, ResourceState> = { ...report.state.resources };
          let settledCount = 0;
          for (const [logicalId, settled] of settledByRevert) {
            const existing = resources[logicalId];
            if (!existing) continue;
            // go-to-k/cdkd#5498: a name the revert kept keeps its attempted
            // items (`withUnprovenUnsettled` carried them onto `settled`).
            resources[logicalId] = {
              ...withUnsettledProperties(
                withoutUnsettledProperties(existing),
                unsettledPropertiesOf(settled)
              ),
              ...unsettledItemsField(settled, unsettledPropertiesOf(settled)),
            };
            settledCount++;
          }
          let recordedCount = 0;
          // go-to-k/cdkd#7158: the live readback each reverted resource was
          // compared against, to learn its secret values for the baseline mask.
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
              // ONLY a key the baseline already declares may move. The bag sent
              // to `update()` starts as the AWS-CURRENT snapshot, so it carries
              // keys the baseline never had (an out-of-band tag, an AWS-computed
              // field); a provider that echoes one back in a changed shape would
              // otherwise INSERT it into state — `--revert` behaving like
              // `--accept`, the thing the per-key delta exists to prevent.
              if (!hasOwnKey(newBaseline, key)) continue;
              if (value === undefined) {
                delete newBaseline[key];
                changed = true;
                continue;
              }
              // A VALUE is recorded only against an `observedProperties`
              // baseline. Without one the baseline is the raw TEMPLATE, and
              // `buildRevertNewProperties` ran in `preserveUntemplated` mode —
              // so the value that was sent deliberately carries every AWS-
              // authored path the template never declared. Writing it into
              // `properties` would make the DESIRED baseline describe AWS-side
              // values and silently disable the #1160 absent-field removal
              // derivation, which reads that side (`.claude/rules/providers.md`:
              // what you return is what you SENT, AWS-side defaults belong in
              // `observedProperties`). A DROP is still safe there — it removes,
              // never imports — so the loop this fix exists to break still
              // closes for the shape that actually produces it.
              if (!hasObserved) continue;
              defineOwnKey(newBaseline, key, value);
              changed = true;
            }
            if (!changed) continue;
            recordedCount++;
            // go-to-k/cdkd#4043 Phase C: the delta carries the value the revert
            // SENT at a marked coordinate (the live value kept there), which
            // the value arm misses for a number or a value under 4 characters.
            const live = liveByLogicalId.get(logicalId);
            // The live readback teaches the echo mask its values; the written
            // bag stays `newBaseline`, masked further.
            const writtenBaseline = maskMarkedNoEchoBaseline(
              newBaseline,
              existing,
              hasObserved,
              live
            );
            resources[logicalId] = hasObserved
              ? { ...existing, observedProperties: writtenBaseline }
              : { ...existing, properties: writtenBaseline };
            // go-to-k/cdkd#7158: an echo of a secret under a key the template
            // lacks, in what this writes, is masked and named, as every other
            // readback writer does.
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
            // Absent rather than `undefined` when the answer dropped them —
            // `recordAfterRollbackUpdate`'s shape for a replaced resource that
            // reported none.
            const { attributes: _replaced, ...rest } = existing;
            resources[logicalId] = {
              ...rest,
              physicalId: identity.physicalId,
              ...(identity.attributes !== undefined && { attributes: identity.attributes }),
            };
          }

          if (recordedCount === 0 && reRecordedCount === 0 && settledCount === 0) {
            // Every reported narrowing was on a key state does not track, or was
            // a value on a template-only baseline — nothing to persist.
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
          const recordedWhat = recordedParts.join(' and ');

          // `skippedOutputs` (issue #2740) is dropped here for the same reason
          // `--accept` drops it above: every writer that rebuilds state OUTSIDE
          // a deploy drops it, without a per-writer argument about whether this
          // one can repair an output. Three such arguments were written for this
          // field; two were shown wrong, and whether a deletion here can make an
          // output resolve (by exposing an attribute of the same name, or by
          // removing a hit the lookup already falls through past) was not
          // settled — so this arm drops on the rule, not on a verdict.
          const { skippedOutputs: _droppedByRevert, ...carriedState } = report.state;
          // go-to-k/cdkd#7292: a revert of a Batch job definition registers a
          // new revision (an EC2 instance's stop / start gives it a new
          // address); the recorded outputs follow it, as after a rollback.
          const moves = revisionMovesOfReRecords(report.state.resources, reRecordedByLogicalId);
          const newState: StackState = {
            ...carriedState,
            ...stackInstanceIdCarriedFrom(report.state),
            resources,
            outputs: movedOutputs(report.state, moves, report.stackName, logger, 'revert'),
            lastModified: Date.now(),
          };
          const saveOptions: { expectedEtag?: string; migrateLegacy?: boolean } = {
            expectedEtag: report.etag,
          };
          if (report.migrationPending) {
            saveOptions.migrateLegacy = true;
          }
          // BEST-EFFORT, unlike `--accept`'s write. There the state write IS the
          // operation; here AWS has ALREADY been reverted and this is a secondary
          // convergence step, so a failure must not abort the command — under
          // `--all` a throw here would skip every later stack's revert entirely,
          // which is a regression against the pre-#1644 behavior of not writing
          // at all. The warn path costs two things: a narrowing re-surfaces on
          // the next `cdkd drift` (the pre-#1644 state), and a returned identity
          // (go-to-k/cdkd#4476) is lost, which a re-run cannot repair because
          // the revert landed — the warning below says both.
          try {
            await stateBackend.saveState(report.stackName, report.region, newState, saveOptions);
            logger.info(
              `✓ State updated for ${report.stackName} (${report.region}): recorded ${recordedWhat}.`
            );
            // go-to-k/cdkd#7292: the moved value's readers are not drifted (AWS
            // holds what their records say), so they are not reverted: a deploy
            // re-resolves them against the value recorded here.
            const left = moves.size === 0 ? [] : readersLeftOnOldRevision(resources, moves);
            if (left.length > 0) {
              logger.warn(
                safeMsg`${report.stackName} (${report.region}): reverting ${[...moves.keys()].map(shownLogicalId).join(', ')} gave it a new revision ARN or address, but ${left.map(shownLogicalId).join(', ')} still reference the one recorded before, which AWS may no longer hold. Run ${proseQuoted(cdkdRemedy('cdkd deploy', report.stackName))} to move them to the current value.`
              );
            }
          } catch (err) {
            // Same treatment as site 2, and the same gate. The untrusted value in
            // this block is the STATE-WRITE error message -- the provider update
            // already succeeded; this is `saveState` failing after it.
            const revertAgain = revertCommandLine(report.stackName, report.region);
            const unrecorded = [
              ...(recordedCount > 0 ? ['the value the provider actually applied'] : []),
              ...(reRecordedCount > 0 ? ['the identity the revert returned'] : []),
              ...(settledCount > 0
                ? ["that a failed deploy's unsettled properties are settled"]
                : []),
            ].join(' and ');
            logger.warn(
              `Reverted ${report.stackName} (${report.region}), but could not record ${unrecorded}: ` +
                `${describeAwsFailure(err).detail}.` +
                // Before the narrowing's tail, whose `Revert with:` line must
                // print last. No re-run helps here: the revert landed, so the
                // next drift reports no difference to revert.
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

  // go-to-k/cdkd#7025 step 6: AWS can accept an update without applying a
  // value it was sent, so each stack with a reverted resource is re-read,
  // after its lock is released, and compared again. Read-only.
  let totalNotApplied = 0;
  let totalWithheld = 0;
  let totalUnverified = 0;
  let totalIntroduced = 0;
  for (const report of reports) {
    const reverted = tally.reverted.filter(
      (r) => r.stackName === report.stackName && r.region === report.region
    );
    if (reverted.length === 0) continue;
    const verified = await verifyRevertedStack(
      report.stackName,
      report.region,
      reverted,
      redetect,
      logger
    );
    totalNotApplied += verified.notApplied;
    totalWithheld += verified.withheld;
    totalUnverified += verified.unverified;
    totalIntroduced += verified.introduced;
  }

  const { totalFailed, totalUnsupported, totalSucceeded, totalUnresolvable, totalSiblingRefused } =
    tally;
  const unappliedRefused = tally.totalUnappliedRefused ?? 0;
  const resourceErrors =
    totalFailed + totalUnsupported + totalUnresolvable + totalSiblingRefused + unappliedRefused;
  const summaryParts = [`${totalSucceeded} reverted`];
  if (totalNotApplied > 0) summaryParts.push(`${totalNotApplied} not applied by AWS`);
  if (totalWithheld > 0) summaryParts.push(`${totalWithheld} withheld by cdkd`);
  if (totalUnverified > 0) summaryParts.push(`${totalUnverified} not verified`);
  if (totalIntroduced > 0)
    summaryParts.push(`${totalIntroduced} differ where nothing drifted before`);
  if (totalUnsupported > 0) summaryParts.push(`${totalUnsupported} update-not-supported`);
  if (totalSiblingRefused > 0) summaryParts.push(`${totalSiblingRefused} possible sibling writer`);
  if (totalUnresolvable > 0) summaryParts.push(`${totalUnresolvable} reference-unresolvable`);
  if (unappliedRefused > 0) summaryParts.push(`${unappliedRefused} unapplied-write refused`);
  if (totalFailed > 0) summaryParts.push(`${totalFailed} failed`);
  if (writeAheadFailedStacks.length > 0) {
    summaryParts.push(`${writeAheadFailedStacks.length} stack(s) not reverted`);
  }
  logger.info(`\nRevert summary: ${summaryParts.join(', ')}.`);

  // Appended to whichever error below ends the run, so one error names every
  // cause; thrown on its own when it is the only one.
  const notAppliedSentence =
    totalNotApplied > 0
      ? `${totalNotApplied} reverted resource(s) were not applied by AWS: the update was accepted, ` +
        `but a re-read still shows the drift on the paths named above. Re-running --revert sends ` +
        `the same update; this is usually a cdkd provider sending a value the service ignores, ` +
        `so please report it.`
      : '';
  // go-to-k/cdkd#8452: a write cdkd itself withheld is no AWS failure to report.
  const withheldSentence =
    totalWithheld > 0
      ? `${totalWithheld} reverted resource(s) still differ where cdkd withheld a write; each line above names why and the next step.`
      : '';
  const notDoneSentence = [notAppliedSentence, withheldSentence].filter((t) => t !== '').join(' ');

  if (writeAheadFailedStacks.length > 0) {
    throw new PartialFailureError(
      `Nothing was reverted for ${writeAheadFailedStacks.join(', ')}: cdkd could not save state ` +
        `before sending secret values, so no AWS update ran there (the cause is logged above). ` +
        `Re-run ${pasteableCommand('cdkd drift', [{ hole: 'stacks...' }, { literal: '--revert' }]).command} ` +
        `once state writes succeed.` +
        (resourceErrors > 0
          ? ` Other stacks also reported ${resourceErrors} resource error(s) above.`
          : '') +
        (notDoneSentence ? ` ${notDoneSentence}` : '')
    );
  }

  // go-to-k/cdkd#7360: `--replace` is not the remedy. See REVERT_RECREATE_REMEDY.
  if (totalUnsupported > 0) {
    logger.warn(
      `${totalUnsupported} resource(s) cannot be reverted in place, and a deploy does not re-create them: ` +
        `after a drift the template still matches cdkd state, so a deploy (with or without --replace) ` +
        `leaves them unchanged. To put the cdkd-state values back into AWS, for each of them, ${REVERT_RECREATE_REMEDY}.`
    );
  }

  if (resourceErrors > 0) {
    throw new PartialFailureError(
      `Revert completed with ${resourceErrors} resource ` +
        `error(s) (${totalFailed} AWS update failure(s), ${totalUnsupported} ` +
        `update-not-supported, ${totalUnresolvable + totalSiblingRefused + unappliedRefused} refused or unresolvable — those never ` +
        `reached provider.update; each per-resource message above names its cause and remedy, ` +
        `e.g. missing secretsmanager:GetSecretValue / ssm:GetParameter grants for an ` +
        `unresolvable reference). ` +
        // USAGE text in Commander's own spelling, matching the four sites in
        // `state.ts` and `destroy.ts` this PR converts for the same reason: the
        // reader supplies their own stack name, and `[stacks...]` is what
        // `cdkd drift --help` prints. The old `<stack>` disagreed with it.
        //
        // The fence does NOT report this site: a hole inside a prose `'...'`
        // span is inert under its shape A (the operator selects the span WITH
        // its quotes); the command-tail walk blanks quoted runs first.
        //
        // The placeholder is QUOTED, and an earlier version of this comment
        // argued the opposite -- that the brackets and the `...` are
        // Commander's GRAMMAR rather than characters to type, so wrapping them
        // would read as a literal argument name. That argument does not
        // survive measurement, and M10 of the review is the third time on this
        // lane it has been made and killed: `[stacks...]` is a bracket
        // EXPRESSION matching ONE character from `s t a c k .`, so in a
        // directory holding a file named `s` bash expands it and the line
        // silently retargets. On the `--revert` half that WRITES TO AWS. zsh
        // expands a MATCHING pattern the same way; what it does differently is
        // abort on NO match, where bash passes the literal through -- so zsh
        // is the safer shell only in the directory where nothing was at risk.
        // (A first cut of this comment said zsh "aborts instead", which is
        // false for the case that matters.)
        //
        // `commandHole('stacks...')` prints `'<stacks...>'` -- angle brackets,
        // as `state.ts`'s three `Usage:` lines print theirs -- which is NOT the
        // `[stacks...]` that `--help` shows for this optional variadic. That is
        // a deliberate trade: the quoted hole is the one spelling this repo
        // has measured inert under a shell, and a reader who types the line
        // verbatim gets the quotes stripped rather than passed. The arity is
        // unchanged; only the bracket kind differs from `--help`.
        `Re-run ${pasteableCommand('cdkd drift', [{ hole: 'stacks...' }]).command} to see the remaining drift, then ` +
        `${pasteableCommand('cdkd drift', [{ hole: 'stacks...' }, { literal: '--revert' }]).command} to retry.` +
        (notDoneSentence ? ` ${notDoneSentence}` : '')
    );
  }

  if (totalNotApplied > 0 || totalWithheld > 0) {
    throw new PartialFailureError(
      `${notDoneSentence} Re-run ${pasteableCommand('cdkd drift', [{ hole: 'stacks...' }]).command} ` +
        `to see what still differs.`
    );
  }
}

/** The per-run counters {@link runRevert} prints its summary from. */
export interface RevertTally {
  totalFailed: number;
  totalSiblingRefused: number;
  totalUnsupported: number;
  totalSucceeded: number;
  totalUnresolvable: number;
  /** go-to-k/cdkd#8610: resources with a key refused for an unapplied-write mark. */
  totalUnappliedRefused?: number;
  /**
   * go-to-k/cdkd#7025 step 6: every resource counted in `totalSucceeded`, with
   * the drifted paths its revert sent, for the post-revert verification.
   */
  reverted: RevertedResource[];
}

/** What one drifted resource's revert reads from {@link runRevert}'s scope. */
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
    { physicalId: string; attributes: Record<string, unknown> | undefined }
  >;
  settledByRevert: Map<string, ResourceState>;
  outcome: DriftedOutcome;
  /**
   * The write-only properties this update also sends (go-to-k/cdkd#6498),
   * from the lookup the plan printed; `[]` off a Cloud Control route.
   */
  writeOnlyResend: readonly string[];
  /**
   * The type's write-only lookup failed twice (go-to-k/cdkd#7240): the
   * resource is refused before `provider.update`, as the plan said.
   */
  writeOnlyLookupFailed: boolean;
  /**
   * The create-only paths this revert would change (go-to-k/cdkd#7989): the
   * resource is refused before `provider.update`, as the plan said.
   */
  createOnlyDrift: readonly string[];
  /**
   * The drifted keys that were unset at capture (go-to-k/cdkd#8224): a
   * `refused` one refuses the resource before `provider.update`, as the plan
   * said; `reset` ones are sent absent. Absent when there are none.
   */
  unsetKeys: UnsetKeyRevert | undefined;
}
