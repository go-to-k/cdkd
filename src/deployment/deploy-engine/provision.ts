import { warnUnwaitedCreationPolicy } from './signal-receiver-run.js';
import { markCreateNameTaken } from './execute/name-taken-create.js';
import {
  type DeployEngine,
  EMPTY_SECRETS,
  type ProvisionCounts,
  type ResourceOutcomeSignal,
} from '../deploy-engine.js';
import {
  maskForResource,
  noteSecretNamedReads,
  noteSecretNamedRecord,
  printingSecretsFor,
  secretNameBagFor,
} from './masking.js';
import {
  type DeploymentResourceOperation,
  extractDeploymentEventError,
} from '../../types/deployment-events.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../types/state.js';
import { hasAddressablePhysicalId } from '../../state/malformed-resources-bag.js';
import {
  isRethrownDeleteFailure,
  protectionRefusalNote,
} from '../../provisioning/protection-refusal.js';
import { ProvisioningError, ResourceTimeoutError } from '../../utils/error-handler.js';
import { resourceDeadlineBudget } from './resource-budget.js';
import { getLiveRenderer } from '../../utils/live-renderer.js';
import { isReplacementCeiling } from '../deploy-value-equality.js';
import { formatWarnElapsed, withResourceDeadline } from '../resource-deadline.js';
import {
  maskSecretsInError,
  maskSecretsInText,
  printingCorpusOf,
  recordLogOnlyValue,
} from '../secret-redaction.js';
import {
  type NestedChildUnaddressed,
  collectNestedChildUnaddressed,
} from '../../provisioning/nested-stack-context.js';
import {
  priorAttemptLookup,
  priorAttemptsInJournal,
  provenOrphanIdsInJournal,
  withPriorAttempts,
} from '../prior-attempt-scope.js';
import { withStackRecords } from '../stack-records-scope.js';
import { withPrintingSecrets } from '../resource-secrets-scope.js';
import { secretNamesStoredIn } from '../secret-name-needles.js';
import { type ReportedDeleteGuard, collectDeleteGuards } from '../delete-guard-scope.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { peekRoutingForLabel, recreateDirectionFor } from './routing.js';
import { orphanedNameCollisionAdvice } from './name-collision.js';
import { provisionDelete } from './delete.js';
import { provisionCreate } from './create.js';
import { awaitNoEchoMacsFor } from './noecho-macs.js';
import { provisionUpdate } from './update.js';

/** The row type whose provider runs a nested child engine. */
const NESTED_STACK_ROW_TYPE = 'AWS::CloudFormation::Stack';

/**
 * Provision a single resource (CREATE/UPDATE/DELETE)
 */
export async function provisionResource(
  engine: DeployEngine,
  logicalId: string,
  change: ResourceChange,
  stateResources: Record<string, ResourceState>,
  stackName: string,
  template?: CloudFormationTemplate,
  parameterValues?: Record<string, unknown>,
  conditions?: Record<string, boolean>,
  counts?: ProvisionCounts,
  progress?: { current: number; total: number }
): Promise<ResourceOutcomeSignal | void> {
  const resourceType = change.resourceType;

  const renderer = getLiveRenderer();
  // The SAME question the dispatch asks (`propertyDrivenReplacement ||
  // recreateFlagged`), computed once and used by BOTH the verb and the
  // routing tag. Splitting it is what produced three rounds of one class:
  // the tag was fixed to include the flag half while the verb kept the
  // property half alone, so a `--recreate-via-*` target whose property change
  // does not itself force a replacement still rendered `Updating` over a
  // destroy + recreate.
  const labelRecreateDirection = recreateDirectionFor(engine.options, stackName, logicalId);
  // The Type-change half (issue #3036) is mirrored too: the dispatch treats a
  // recorded type that differs from the template's as a replacement whatever
  // `propertyChanges` says.
  const labelRecordedType = stateResources[logicalId]?.resourceType;
  //
  // A CEILING (go-to-k/cdkd#3662) does not count here: whether it stands is
  // decided only once the UPDATE arm resolves the value, and a label saying
  // `Replacing` over an in-place update narrates something that does not
  // happen. The UPDATE arm re-labels the resource when the ceiling stands.
  const needsReplacement =
    (change.changeType === 'UPDATE' &&
      ((change.propertyChanges?.some((pc) => pc.requiresReplacement && !isReplacementCeiling(pc)) ??
        false) ||
        (labelRecordedType !== undefined && labelRecordedType !== resourceType))) ||
    labelRecreateDirection !== undefined;
  const verb =
    change.changeType === 'CREATE'
      ? 'Creating'
      : change.changeType === 'DELETE'
        ? 'Deleting'
        : needsReplacement
          ? 'Replacing'
          : 'Updating';
  // #614 §9 live-progress annotation: distinguish CC-routed work from
  // SDK-routed work so the user sees WHY a particular resource is taking
  // longer than its sibling (CC API is async-polling). CREATE / UPDATE
  // consult `getProviderFor` with the template-side properties +
  // recorded `provisionedBy` (the latter so sticky-CC resources keep
  // the tag even when the update payload has no SDK-unwired property
  // of its own — design §8). DELETE short-circuits on recorded
  // `provisionedBy` since delete routing is fully driven by state, not
  // by the template. Routing is based on top-level property NAMES
  // which intrinsic resolution does not change, so the pre-routing
  // here matches the real decision in the provision arms. Errors
  // here never surface — if routing inference fails, we drop the tag
  // and the real `getProviderFor` call later will re-evaluate.
  const labelRouting = peekRoutingForLabel(
    engine.providerRegistry,
    engine.options,
    change,
    stateResources[logicalId],
    stackName,
    logicalId,
    needsReplacement,
    labelRecreateDirection
  );
  const routingTag = labelRouting === 'cc-api' ? ' [CC API]' : '';
  const baseLabel = `${verb} ${logicalId} (${resourceType})${routingTag}`;
  renderer.addTask(logicalId, baseLabel);
  engine.liveTaskLabels.set(logicalId, { label: baseLabel, replacing: needsReplacement });

  // Operation classification for the timeout error message. UPDATE and
  // its replacement-replacement form are both surfaced as 'UPDATE' since
  // the user-facing distinction (which immutable property triggered it)
  // is already in the renderer label.
  const operationKind: 'CREATE' | 'UPDATE' | 'DELETE' =
    change.changeType === 'CREATE'
      ? 'CREATE'
      : change.changeType === 'DELETE'
        ? 'DELETE'
        : 'UPDATE';

  // Per-resource-type overrides (v2) win over the global default.
  // Resolution order at the call site:
  //   1. per-type CLI override map for this resourceType — explicit
  //      escape hatch, always wins (`--resource-timeout TYPE=DURATION`).
  //   2. provider self-report (`getMinResourceTimeoutMs()`) raised
  //      against the global default — long-running providers
  //      (Custom Resource polls up to 1h) lift the deadline for their
  //      resources without forcing every user to remember
  //      `--resource-timeout 1h`.
  //   3. CLI global default (`--resource-timeout 30m`).
  //   4. compile-time default (DEFAULT_RESOURCE_*_MS).
  //
  // `getProvider` here only consults the resource type (no template
  // properties / no state-recorded layer) — it's used solely to read
  // `getMinResourceTimeoutMs`. The real routing decision (which can
  // promote a Tier 1 resource to Cloud Control under #614) happens
  // inside the provision arms via `getProviderFor`.
  const { warnAfterMs, timeoutMs } = resourceDeadlineBudget(engine, resourceType, operationKind);

  // #808 best-effort event: per-resource op started. `provisionedBy`
  // is the routing inference used for the live label (same decision the
  // real provider call makes); good enough for the event metadata.
  const eventOp: DeploymentResourceOperation = operationKind;
  const resourceStartedAt = Date.now();
  engine.recordEvent({
    eventType: 'RESOURCE_STARTED',
    stackName,
    operation: eventOp,
    logicalId,
    resourceType,
    ...(labelRouting && { provisionedBy: labelRouting }),
  });

  // Issue #1762: set when the body's DELETE branch consumed a
  // `{ outcome: 'skipped' }` from the provider. Assigned inside the
  // deadline callback (same shape destroy-runner.ts uses for its own
  // `deleteResult`) because the body's return value is otherwise swallowed
  // by `withResourceDeadline`.
  let deleteSkipped: string | undefined;
  // Issue #1819: an UPDATE that left a resource behind. Unlike
  // `deleteSkipped` this does NOT suppress `RESOURCE_SUCCEEDED` — the row's
  // resource really was updated — it adds a second event naming the survivor.
  let updatePartial: string | undefined;
  // Snapshot BEFORE the body runs: a replacement re-points the state record
  // to the NEW physical id, so by the time the event is built the survivor's
  // id is gone from state and only the free-text reason would still carry it.
  const physicalIdBeforeUpdate = stateResources[logicalId]?.physicalId;
  const provisionedByBeforeUpdate = stateResources[logicalId]?.provisionedBy;
  // go-to-k/cdkd#3869: the record as it stands BEFORE the body, so the lines
  // naming the old resource (a replacement's `Deleting old ... (<id>)`) mask
  // its id when its name came from a secret. Judged from the persisted
  // record here; the new name is judged right after it resolves, in
  // `create.ts` / `update.ts`, and a replacement's new id before `was replaced`.
  noteSecretNamedRecord(engine.secretsRun, logicalId, stateResources[logicalId]);
  // What the record READ from a secret-named resource, carried for every row
  // with a record: a DELETE resolves nothing, and an UPDATE resolves only
  // what it reads NOW, while a replacement's `Deleting old <id> (<old id>)`
  // and `was replaced: <old> -> <new>` lines print the OLD id, which can embed
  // a name the template no longer reads (a metric filter moved off a
  // secret-named log group; go-to-k/cdkd#3869). CREATE / UPDATE record their
  // new reads as they resolve, and their own new name right after
  // (create.ts / update.ts).
  // Every row with a record scans it against the needles judged once for the
  // deploy (a leaf scan of this record alone, not a per-row walk of every
  // record): the records as the deploy FOUND them, so a name a record
  // replaced earlier in this run no longer spells still counts.
  const readsRegistry = secretNameBagFor(engine.secretsRun, logicalId);
  for (const needle of secretNamesStoredIn(
    stateResources[logicalId],
    printingCorpusOf(engine.secretsRun.preDeploySecretNamedRecords ?? new Map()).keys()
  )) {
    recordLogOnlyValue(readsRegistry, needle);
  }
  // A DELETE also judges the records as they stand now, with what each
  // resolved this deploy.
  if (change.changeType === 'DELETE') {
    noteSecretNamedReads(engine.secretsRun, logicalId, stateResources[logicalId], stateResources);
  }
  // A nested stack's child judges only its OWN records, and its stored values
  // can hold a name this stack's row used to pass, one no read of this deploy
  // names: the child's `requires replacement (from <old> ...)` line printed it
  // (go-to-k/cdkd#3869). The row's registry is bound around the child's whole
  // deploy, so every record here named from a secret goes into it, judged
  // with the stack's `NoEcho` values as the deploy FOUND them: the child's
  // stored values predate this run, and a parent record replaced earlier in it
  // no longer spells the old name. A name the row passes down THIS run is the
  // row's own read (`printNestedStackReadsOnly`). Printing only.
  if (resourceType === NESTED_STACK_ROW_TYPE) {
    const registry = secretNameBagFor(engine.secretsRun, logicalId);
    for (const needle of printingCorpusOf(
      engine.secretsRun.preDeploySecretNamedRecords ?? new Map()
    ).keys()) {
      recordLogOnlyValue(registry, needle);
    }
  }
  // Bound around the whole body as a PRINTING bag, by reference: every line
  // logged for this resource (the engine's own `Deleting old ... (<id>)`, a
  // provider's) masks the registry's needles, one registered mid-body too.
  const printingRegistry = secretNameBagFor(engine.secretsRun, logicalId);
  // Issue #1989: what a nested child's deploy left unaddressed, when this row
  // is an `AWS::CloudFormation::Stack`. Added to `counts` only once the row
  // has succeeded, beside the row's own outcome, never in place of it.
  let nestedChildUnaddressed: NestedChildUnaddressed | undefined;
  // Issue #2422: the indeterminate guards this row's delete sites reported —
  // the template DELETE, and the replacement / recreate / cleanup /
  // update-not-supported fallback deletes inside an UPDATE.
  const deleteGuards: ReportedDeleteGuard[] = [];
  try {
    await withPrintingSecrets(printingRegistry, () =>
      withResourceDeadline(
        trackInFlightBody(engine, logicalId, async () => {
          try {
            const { value: bodyResult, unaddressed } = await collectDeleteGuards(deleteGuards, () =>
              collectNestedChildUnaddressed(() =>
                provisionResourceBody(
                  engine,
                  logicalId,
                  change,
                  stateResources,
                  stackName,
                  template,
                  parameterValues,
                  conditions,
                  counts,
                  progress
                )
              )
            );
            deleteSkipped = bodyResult?.deleteSkipped;
            updatePartial = bodyResult?.updatePartial;
            // go-to-k/cdkd#4043 (review MEDIUM-3): a replacement whose old
            // resource's delete was skipped left a survivor: a partial update.
            const replacedSkip = engine.replacementRun.replacedDeleteSkips.get(logicalId);
            if (replacedSkip !== undefined) {
              engine.replacementRun.replacedDeleteSkips.delete(logicalId);
              if (updatePartial === undefined) {
                updatePartial = replacedSkip;
                if (counts) {
                  counts.updated = Math.max(0, counts.updated - 1);
                  counts.updatePartial++;
                }
              } else {
                // Already partial for another reason: both are reported, the
                // count is unchanged.
                updatePartial = `${updatePartial}; ${replacedSkip}`;
              }
            }
            // go-to-k/cdkd#4900: a deferred delete of this row's old resource
            // that the retry skips must not count the row partial twice.
            const deferred = engine.replacementRun.deferredReplacedDeletes?.get(logicalId);
            if (deferred !== undefined && updatePartial !== undefined) deferred.rowPartial = true;
            nestedChildUnaddressed = unaddressed;
          } finally {
            // The ONE emission site for the deploy path's guard rows, in a
            // `finally` so a guard survives a later throw in the same row (a
            // `'skipped'` replacement delete fails the resource right after the
            // guarded delete returned). Runs before the row's own outcome event
            // on both paths, mirroring the destroy runner's order -- except
            // after a timeout: the deadline rejects while the body keeps
            // running, so a guard reported later lands after RESOURCE_FAILED,
            // or is dropped if the run's recorder has already finalized.
            //
            // `operation: 'DELETE'` even when the row is an UPDATE: the guard
            // ran on the DELETE call, which is what the row describes. The
            // row's own outcome event keeps `operation: 'UPDATE'`. Payload as
            // in `destroy-runner.ts`; `reason` is masked by `recordEvent`, and
            // the physical id with this resource's own secrets. That bag holds
            // only what THIS run resolved for the row: a template DELETE
            // resolves nothing, so its id goes out as destroy and `cdkd state`
            // show it, and an old id derived from a since-rotated secret is
            // not in the new bag either. The derived-name registry
            // (go-to-k/cdkd#3869) is NOT applied to this FIELD, like every
            // other event's `physicalId`: it is the id a cleanup needs, and
            // after a replacement no record holds it any more.
            for (const guard of deleteGuards.splice(0)) {
              engine.recordEvent({
                eventType: 'RESOURCE_GUARD_INDETERMINATE',
                stackName,
                operation: 'DELETE',
                logicalId,
                resourceType: guard.resourceType,
                ...(guard.provisionedBy && { provisionedBy: guard.provisionedBy }),
                ...(guard.physicalId && {
                  physicalId: maskSecretsInText(
                    guard.physicalId,
                    engine.secretsRun.perResourceSecrets.get(logicalId) ?? EMPTY_SECRETS
                  ),
                }),
                guard: guard.guard,
                reason: guard.reason,
              });
            }
          }
        }),
        {
          warnAfterMs,
          timeoutMs,
          onWarn: (elapsedMs) => {
            const elapsed = formatWarnElapsed(elapsedMs);
            const warnSuffix = ` [taking longer than expected, ${elapsed}+]`;
            // Mutate the live renderer's task label in place (TTY mode)
            // and emit a warn line above the live area (non-TTY / verbose).
            const current = engine.liveTaskLabels.get(logicalId);
            if (current !== undefined) current.warnSuffix = warnSuffix;
            renderer.updateTaskLabel(logicalId, `${current?.label ?? baseLabel}${warnSuffix}`);
            renderer.printAbove(() => {
              engine.logger.warn(
                safeMsg`${logicalId} (${resourceType}) has been ${operationKind === 'CREATE' ? 'creating' : operationKind === 'DELETE' ? 'deleting' : 'updating'} for ${elapsed} — still waiting`
              );
            });
          },
          onTimeout: (elapsedMs) =>
            new ResourceTimeoutError(
              logicalId,
              resourceType,
              engine.stackRegion,
              elapsedMs,
              operationKind,
              timeoutMs
            ),
        }
      )
    );
    // Issue #1989: the child's own rows already logged each survivor and
    // recorded its `RESOURCE_SKIPPED` (a nested child's events belong to this
    // run), so what was missing is only the COUNT. Adding it here carries it
    // to `DeployResult`, the summary rows, `RunCounts.skipped` and the exit
    // code, and up through every ancestor's `DeployResult` in turn.
    if (counts && nestedChildUnaddressed) {
      counts.deleteSkipped += nestedChildUnaddressed.deleteSkipped;
      counts.updatePartial += nestedChildUnaddressed.updatePartial;
      counts.nestedUpdatePartial += nestedChildUnaddressed.updatePartial;
      // go-to-k/cdkd#7209: pending, not unaddressed; only up the rows.
      if ((nestedChildUnaddressed.queuedRemovals ?? 0) > 0) {
        counts.queuedRemovals =
          (counts.queuedRemovals ?? 0) + nestedChildUnaddressed.queuedRemovals!;
      }
    }
    // Issue #1762: a DELETE the provider refused to issue is NOT a
    // success — the events store is the durable post-mortem, and
    // `RESOURCE_SUCCEEDED` there would claim cdkd deleted a resource that
    // is still alive. Mirrors destroy-runner.ts's RESOURCE_SKIPPED emit,
    // `reason` included: a bare event cannot tell the user why.
    if (deleteSkipped !== undefined) {
      engine.recordEvent({
        eventType: 'RESOURCE_SKIPPED',
        stackName,
        operation: eventOp,
        logicalId,
        resourceType,
        ...(stateResources[logicalId]?.provisionedBy
          ? { provisionedBy: stateResources[logicalId]?.provisionedBy }
          : labelRouting && { provisionedBy: labelRouting }),
        // Only an id that names something (go-to-k/cdkd#3211): a whitespace
        // one is truthy, and the event's `physicalId` is read as a resource.
        ...(stateResources[logicalId] !== undefined &&
          hasAddressablePhysicalId(stateResources[logicalId]) && {
            physicalId: stateResources[logicalId].physicalId,
          }),
        reason: deleteSkipped,
        durationMs: Date.now() - resourceStartedAt,
      });
      return { deleteSkipped };
    }
    // Issue #1819 / #1922: the row's resource WAS updated, so it still gets
    // `RESOURCE_SUCCEEDED` below. What did NOT happen is the retirement of
    // the resource the update owned, so that gets its own `RESOURCE_SKIPPED`
    // — whose documented invariant ("the resource this row names was not
    // destroyed") is exactly true of the survivor, and false of the updated
    // row. Emitting only the skip, as the issue first proposed, would have
    // put the events store at odds with its own contract.
    if (updatePartial !== undefined) {
      engine.recordEvent({
        eventType: 'RESOURCE_SKIPPED',
        stackName,
        operation: eventOp,
        logicalId,
        resourceType,
        // The SURVIVOR's routing layer, snapshotted with its id below: the
        // post-update record describes the NEW resource, so a replacement
        // that re-routed would label the survivor with the wrong layer.
        ...(provisionedByBeforeUpdate
          ? { provisionedBy: provisionedByBeforeUpdate }
          : labelRouting && { provisionedBy: labelRouting }),
        // The SURVIVOR's id as a FIELD, not only inside `reason`: a `--json`
        // consumer should not have to parse prose, and this is the one datum
        // a cleanup pass actually needs.
        ...(physicalIdBeforeUpdate && { physicalId: physicalIdBeforeUpdate }),
        reason: updatePartial,
        durationMs: Date.now() - resourceStartedAt,
      });
    }
    // #808 best-effort event: per-resource op succeeded. Read the
    // freshly-stamped routing layer + physical id off the state record
    // the body just wrote (falls back to the label inference / undefined).
    engine.recordEvent({
      eventType: 'RESOURCE_SUCCEEDED',
      stackName,
      operation: eventOp,
      logicalId,
      resourceType,
      ...(stateResources[logicalId]?.provisionedBy
        ? { provisionedBy: stateResources[logicalId]?.provisionedBy }
        : labelRouting && { provisionedBy: labelRouting }),
      ...(stateResources[logicalId]?.physicalId && {
        physicalId: stateResources[logicalId]?.physicalId,
      }),
      durationMs: Date.now() - resourceStartedAt,
    });
  } catch (error) {
    renderer.removeTask(logicalId);
    const message = describeAwsFailure(error).detail;
    // Issue #2038: MASKED, and at a strictly higher log level than the retry
    // give-up summary one statement below it. `perResourceSecrets` is
    // populated right after `resolver.resolve` and BEFORE the provider call
    // on both the CREATE and the UPDATE path, so whenever this resource
    // resolved a `{{resolve:...}}` reference the bag handed to the provider
    // was PLAINTEXT — and an AWS validation error routinely quotes the
    // offending value back (`Value '<secret>' at 'clientSecret' failed to
    // satisfy constraint ...`). The `recordEvent` below already masked (via
    // `maskSecretsInEvent`); this `error` line did not, so the durable sink
    // was clean while the terminal printed the secret at DEFAULT verbosity.
    // Masks the CONCATENATED line, matching `maskingRetryLogger`; forwards
    // verbatim for a resource with no recorded secret.
    //
    // go-to-k/cdkd#2676: only what the ENGINE interpolates here is flattened
    // (the logical id); the error's own message prints as-is, as before —
    // this is the line a user reads a remedy command on (`Caused by:` is
    // flattened), and a provider's message is that site's to sanitize.
    // An UNTAGGED template on purpose: `scripts/check-docs-error-strings.ts`
    // reads only untagged ones, and docs quote lines of this shape.
    const shownMessage = maskForResource(engine.secretsRun, logicalId, message);
    const shownId = safeMsg`${logicalId}`;
    // go-to-k/cdkd#7635: an UPDATE's replacement fallback deletes the old
    // resource first and rethrows that refusal unchanged (marked there);
    // cdkd's own constant clause. A site that already wrote the clause into
    // its own message never marks, so it is not printed twice.
    const protectionNote =
      change.changeType === 'UPDATE' && isRethrownDeleteFailure(error)
        ? protectionRefusalNote(error, stateResources[logicalId]?.physicalId)
        : '';
    engine.logger.error(
      maskForResource(
        engine.secretsRun,
        logicalId,
        `Failed to ${change.changeType.toLowerCase()} ${shownId}: ${shownMessage}${protectionNote}`
      )
    );

    // Issue #2901's sibling, #2902: a plain CREATE colliding with a name
    // cdkd itself derived. Emitted as its own line so the AWS sentence above
    // stays verbatim, and masked like it — the id is template-derived, so a
    // stack or logical id built from a resolved secret would otherwise reach
    // a DEFAULT-level line the one above is masked for.
    const orphanAdvice = orphanedNameCollisionAdvice(
      engine.providerRegistry,
      change.changeType,
      logicalId,
      error,
      change.desiredProperties
    );
    if (orphanAdvice) {
      engine.logger.error(maskForResource(engine.secretsRun, logicalId, orphanAdvice));
    }

    // #808 best-effort event: per-resource op failed. Error metadata
    // only — no resource properties.
    engine.recordEvent({
      eventType: 'RESOURCE_FAILED',
      stackName,
      operation: eventOp,
      logicalId,
      resourceType,
      ...(stateResources[logicalId]?.provisionedBy
        ? { provisionedBy: stateResources[logicalId]?.provisionedBy }
        : labelRouting && { provisionedBy: labelRouting }),
      durationMs: Date.now() - resourceStartedAt,
      error: extractDeploymentEventError(error),
    });

    // Issue #2038 review: the CAUSE is masked too, and that is a THIRD sink
    // rather than a belt-and-braces repeat of the two above. `formatError`
    // renders a `CdkdError`'s cause as `Caused by: <cause.message>` and
    // `handleError` logs it at `error` level, so a deploy that fails on a
    // secret-bearing resource printed the plaintext at the CLI boundary even
    // with both log sites masked — the sink reads the error OBJECT, not the
    // text this method formatted. `maskSecretsInError` clones with every own
    // property descriptor (symbols included), so `markNonRetryable`'s marker,
    // `$metadata` and any nested `cause` survive for the classifiers, and it
    // returns the original by identity when nothing matched. Deliberately
    // AFTER `extractDeploymentEventError` above, which masks separately via
    // `recordEvent` and would otherwise mask twice for no benefit.
    // go-to-k/cdkd#7367: the provider's error, not this wrap, says whether
    // AWS refused the create for a taken name; the journal records it.
    throw markCreateNameTaken(
      new ProvisioningError(
        safeMsg`Failed to ${change.changeType.toLowerCase()} resource ${logicalId}`,
        resourceType,
        logicalId,
        stateResources[logicalId]?.physicalId,
        error instanceof Error
          ? maskSecretsInError(
              error,
              printingSecretsFor(engine.secretsRun, logicalId) ?? EMPTY_SECRETS
            )
          : undefined
      ),
      error,
      logicalId,
      change.changeType
    );
  } finally {
    // Safety net for early-break paths (UPDATE skip, DeletionPolicy: Retain).
    // removeTask is idempotent, so calling it again after the explicit calls
    // above is a no-op.
    renderer.removeTask(logicalId);
  }
}

/**
 * go-to-k/cdkd#5505: `body`, recorded in `engine.inFlightBodies` until it
 * settles, so a caller can wait for one the deadline abandoned.
 */
function trackInFlightBody<T>(
  engine: DeployEngine,
  logicalId: string,
  body: () => Promise<T>
): () => Promise<T> {
  return () => {
    const running = body();
    // Resolves whether the body succeeded; never rejects.
    const entry: Promise<boolean> = running.then(
      () => true,
      () => false
    );
    engine.inFlightBodies.set(logicalId, entry);
    void entry.then(() => {
      if (engine.inFlightBodies.get(logicalId) === entry) engine.inFlightBodies.delete(logicalId);
    });
    return running;
  };
}

/**
 * Inner body of provisionResource, extracted so the outer wrapper can
 * apply the per-resource deadline (`withResourceDeadline`) without
 * having the timeout / warn timer code dwarf the real provisioning
 * logic. Behaviour is unchanged from the pre-deadline implementation.
 */
export async function provisionResourceBody(
  engine: DeployEngine,
  logicalId: string,
  change: ResourceChange,
  stateResources: Record<string, ResourceState>,
  stackName: string,
  template?: CloudFormationTemplate,
  parameterValues?: Record<string, unknown>,
  conditions?: Record<string, boolean>,
  counts?: ProvisionCounts,
  progress?: { current: number; total: number }
): Promise<ResourceOutcomeSignal | void> {
  // go-to-k/cdkd#4355: what this stack's rollback journal recorded for the
  // resource, for a provider that cannot otherwise tell its own leftover from
  // another owner's identical resource. Read only when a provider asks.
  const loadJournal = () => engine.stateBackend.loadRollbackJournal(stackName, engine.stackRegion);
  const priorAttempts = priorAttemptLookup(
    logicalId,
    async () => priorAttemptsInJournal(await loadJournal(), logicalId, change.resourceType),
    async () => provenOrphanIdsInJournal(await loadJournal(), logicalId, change.resourceType)
  );
  // go-to-k/cdkd#6146: a resource reading a `NoEcho` parameter waits for the
  // run's MACs (made once, on the first such resource; never rejects), which
  // its UPDATE comparison and its save read synchronously.
  if (change.changeType === 'CREATE' || change.changeType === 'UPDATE') {
    await awaitNoEchoMacsFor(engine, logicalId, stateResources, template, conditions);
  }
  // go-to-k/cdkd#4492: bound for every change type — a DELETE asks which other
  // records of the stack still hold its resource.
  return withStackRecords(
    engine.stackRecordsView,
    (): Promise<ResourceOutcomeSignal | void> | undefined => {
      switch (change.changeType) {
        case 'CREATE':
          return withPriorAttempts(priorAttempts, () =>
            provisionCreate(
              engine,
              logicalId,
              change,
              stateResources,
              stackName,
              template,
              parameterValues,
              conditions,
              counts,
              progress
            )
          ).then((outcome) => {
            // go-to-k/cdkd#6437: log only, once the create succeeded -- no
            // exit-code or `--strict` effect.
            warnUnwaitedCreationPolicy(engine, logicalId, template);
            return outcome;
          });
        case 'UPDATE':
          return withPriorAttempts(priorAttempts, () =>
            provisionUpdate(
              engine,
              logicalId,
              change,
              stateResources,
              stackName,
              template,
              parameterValues,
              conditions,
              counts,
              progress
            )
          );
        case 'DELETE':
          return provisionDelete(
            engine.deleteDeps(),
            logicalId,
            change,
            stateResources,
            stackName,
            template,
            counts,
            progress
          );
      }
      return undefined;
    }
  );
}
