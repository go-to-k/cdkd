import { withGuardReadRetry } from '../../../deployment/guard-read-retry.js';
import {
  loadJournalRetryingThrottles,
  withJournaledBaselines,
} from '../../../deployment/journaled-baseline-scope.js';
import { neverReadPathsOf } from '../../../provisioning/never-read-paths.js';
import {
  settleUnreadKeysAtCapture,
  unreadAtCaptureOf,
  putDeclaredTagsWhereNeverRead,
} from '../../../provisioning/unread-keys.js';
import { declaredKeysNotCaptured } from '../../../provisioning/uncaptured-keys.js';
import { withoutSiblingBusStatements } from '../../../provisioning/event-bus-statements.js';
import {
  type CrossStackWriterLoader,
  NO_CROSS_STACK_WRITERS,
  unreadableStacksFor,
  unreadableStacksRemedy,
} from '../../../deployment/cross-stack-writers.js';
import { recordWithoutRedactedSiblingMembers } from '../../../deployment/sibling-redacted-baselines.js';
import { withoutRedactedSiblingMembers } from '../../../provisioning/sibling-owned-members/redacted-siblings.js';
import { hasUnexplainedMember } from '../../../provisioning/sibling-owned-members/unexplained-members.js';
import { getLogger } from '../../../utils/logger.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { parseFailureDebugDetail } from '../../../utils/json-parse-failure.js';
import { refusedBaselineRemedy } from '../refused-baseline-remedy.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import { LockManager } from '../../../state/lock-manager.js';
import { displayIdent, displayStackName, safeMsg } from '../../../utils/display-safe.js';
import {
  buildLockContentionMessage,
  type LockRecoveryContext,
} from '../../../state/lock-contention-message.js';
import {
  refuseMalformedResourceEntries,
  refuseMalformedState,
} from '../../../state/malformed-resources-bag.js';
import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import { withStackScope } from '../../../provisioning/resource-name.js';
import { nameScopeOf } from '../../../state/name-generation.js';
import {
  redactForState,
  keepRecordedLiteralLeaves,
  maskObservedAtCoordinates,
  noEchoLeavesOf,
  maskedLeafCoordinatesOf,
  maskOffTemplateEchoes,
  leavesInOrderOf,
} from '../../../deployment/secret-redaction.js';
import { PublicSsmProver } from '../../../deployment/public-ssm-proof.js';
import {
  filledPropertiesNote,
  keptPropertiesNote,
} from '../../../deployment/secret-redaction/moved-secret.js';
import { provenPublicValue } from '../../../deployment/secret-redaction/mask-only.js';
import { secretNamePrintingBags } from '../../../deployment/secret-name-needles.js';
import { withPrintingSecrets } from '../../../deployment/resource-secrets-scope.js';
import { buildReadCurrentStateContext, driftProducerRegionEvidence } from '../drift.js';
import {
  acceptRefusedAssertion,
  confirmAcceptRefused,
  judgeAcceptRefused,
} from '../state-refresh-observed.js';
import { stackInstanceIdOf } from '../../../state/stack-instance-id.js';
import { resolvedStackNameOf, stateRecordReader } from '../../../state/nested-stack-name.js';
import {
  RESOURCE_NOT_FOUND,
  type ReadCurrentStateContext,
  type ResourceProvider,
} from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import {
  type ExpectedBaseline,
  baselineHoldingExpected,
} from '../../../deployment/expected-baseline.js';
import { isWithinVersion } from '../../../deployment/unsent-baseline.js';
import { warnUncompared } from '../../../deployment/deploy-engine/observed-capture-expected.js';
import { formatStackRefSafe } from './refs.js';
import { stampCcUnsetKeysAtCapture } from '../../../provisioning/cc-unset-at-capture.js';

export interface AcceptRefusedRequest {
  logicalId: string;
  template: Record<string, unknown>;
  yes: boolean;
}

interface RefreshObservedCounts {
  refreshed: number;
  unsupported: number;
  failed: number;
  notFound: number;
  refusedBaseline: number;
  /** Subset of refusedBaseline that an in-place deploy may not clear. */
  refusedSticky: number;
}

export async function refreshObservedForStack(
  stackName: string,
  region: string,
  stateBackend: S3StateBackend,
  lockManager: LockManager,
  providerRegistry: ProviderRegistry,
  opts: {
    dryRun: boolean;
    logger: ReturnType<typeof getLogger>;
    lockRecovery?: LockRecoveryContext;
    loadOtherStacks?: CrossStackWriterLoader;
    accept?: AcceptRefusedRequest;
  }
): Promise<RefreshObservedCounts> {
  const { logger, lockRecovery, accept } = opts;
  const ref = formatStackRefSafe({ stackName, region });

  const result = await stateBackend.getState(stackName, region);
  if (!result) {
    throw new Error(
      safeMsg`No state found for stack ${ref}. ` +
        `Run ${proseQuoted(cdkdRemedy('cdkd state list'))} to see available stacks.`
    );
  }
  const { state, etag, migrationPending } = result;

  // Refuse, never repair or skip, malformed records; keep these checks above the dry-run branch so
  // plan and run agree.
  refuseMalformedState(state, stackName, region, lockRecovery);
  refuseMalformedResourceEntries(state, stackName, region, lockRecovery);

  let entries = Object.entries(state.resources);

  const acceptId = accept?.logicalId;
  if (accept !== undefined) {
    const record = Object.hasOwn(state.resources, accept.logicalId)
      ? state.resources[accept.logicalId]
      : undefined;
    const resolvedStackName = await resolvedStackNameOf(
      stackName,
      state,
      stateRecordReader(stateBackend, region)
    ).catch(() => undefined);
    const verdict = judgeAcceptRefused(record, accept.logicalId, accept.template, {
      stackName,
      ...(resolvedStackName !== undefined && { resolvedStackName }),
      region,
      resources: state.resources,
    });
    if (!verdict.ok) {
      throw new Error(safeMsg`${ref}: ${verdict.reason}`);
    }
    entries = [[accept.logicalId, record!]];
    if (!opts.dryRun) {
      const assertion = acceptRefusedAssertion(
        accept.logicalId,
        record!.resourceType,
        ref,
        verdict.legacy
      );
      if (accept.yes) {
        logger.warn(safeMsg`${assertion} (asserted with --yes)`);
      } else if (!(await confirmAcceptRefused(assertion))) {
        logger.info('Aborted.');
        return {
          refreshed: 0,
          unsupported: 0,
          failed: 0,
          notFound: 0,
          refusedBaseline: 0,
          refusedSticky: 0,
        };
      }
    }
  }

  if (entries.length === 0) {
    logger.info(safeMsg`✓ ${ref}: no resources in state, skipping`);
    return {
      refreshed: 0,
      unsupported: 0,
      failed: 0,
      notFound: 0,
      refusedBaseline: 0,
      refusedSticky: 0,
    };
  }

  if (opts.dryRun) {
    let wouldRefresh = 0;
    let wouldUnsupported = 0;
    let wouldRefuse = 0;
    let wouldRefuseSticky = 0;
    for (const [logicalId, resource] of entries) {
      // Must apply the same gates in the same order as the real run below.
      if (resource.observedBaselineRefused === true && logicalId !== acceptId) {
        wouldRefuse++;
        if (refusedBaselineRemedy(resource) !== undefined) wouldRefuseSticky++;
        continue;
      }
      let provider;
      try {
        provider = providerRegistry.getProviderFor({
          resourceType: resource.resourceType,
          provisionedBy: resource.provisionedBy,
        }).provider;
      } catch {
        wouldUnsupported++;
        continue;
      }
      if (provider.readCurrentState) wouldRefresh++;
      else wouldUnsupported++;
    }
    if (accept !== undefined && wouldRefresh === 0) {
      throw new Error(
        safeMsg`${ref}: cdkd cannot read ${displayIdent(accept.logicalId)} back from AWS, so no ` +
          `baseline can be captured and its refusal stands.`
      );
    }
    logger.info(
      safeMsg`Plan ${ref}: ${wouldRefresh} resource(s) would be refreshed, ${wouldUnsupported} unsupported` +
        (wouldRefuse > 0 ? safeMsg`, ${wouldRefuse} refused (import baseline refusal)` : '')
    );
    return {
      refreshed: wouldRefresh,
      unsupported: wouldUnsupported,
      failed: 0,
      notFound: 0,
      refusedBaseline: wouldRefuse,
      refusedSticky: wouldRefuseSticky,
    };
  }

  const owner = `${process.env['USER'] || 'unknown'}@${process.env['HOSTNAME'] || 'host'}:${process.pid}`;
  // acquireLock returns false, without throwing, for a live foreign lock.
  const acquired = await lockManager.acquireLock(
    stackName,
    region,
    owner,
    'state-refresh-observed'
  );
  if (!acquired) {
    throw new Error(
      await buildLockContentionMessage({
        lockManager,
        stackName,
        region,
        recovery: lockRecovery,
      })
    );
  }
  try {
    let refreshed = 0;
    let unsupported = 0;
    let failed = 0;
    let notFound = 0;
    let refusedBaseline = 0;
    let refusedSticky = 0;

    const otherStacks =
      (await opts.loadOtherStacks?.(stackName, region, state)) ?? NO_CROSS_STACK_WRITERS;
    const publicSsmProver = new PublicSsmProver(
      region,
      () => driftProducerRegionEvidence(state, stackName, region, stateBackend),
      logger
    );

    const stackInstanceId = stackInstanceIdOf(state, displayStackName(stackName));
    const inScope = (run: () => Promise<void>): Promise<void> =>
      withStackScope(nameScopeOf(stackName, stackInstanceId, state), () =>
        withJournaledBaselines(
          state,
          () => loadJournalRetryingThrottles(stateBackend, stackName, region),
          run
        )
      );
    await inScope(async () => {
      // Log-only needles: provider debug lines and AWS errors can name a secret-derived physical
      // id.
      const printingBagOf = secretNamePrintingBags(state.resources, undefined);
      const tasks = entries.map(([logicalId, resource]) =>
        withPrintingSecrets(printingBagOf(logicalId), async () => {
          // A refused record's properties may hold a wrong literal; capturing against them can
          // persist a decrypted secret.
          if (resource.observedBaselineRefused === true && logicalId !== acceptId) {
            refusedBaseline++;
            if (refusedBaselineRemedy(resource) !== undefined) refusedSticky++;
            return;
          }
          if (providerRegistry.shouldSkipResource(resource.resourceType)) {
            unsupported++;
            return;
          }
          let provider;
          let routedTo: typeof resource.provisionedBy;
          try {
            ({ provider, provisionedBy: routedTo } = providerRegistry.getProviderFor({
              resourceType: resource.resourceType,
              provisionedBy: resource.provisionedBy,
            }));
          } catch {
            unsupported++;
            return;
          }
          if (!provider.readCurrentState) {
            unsupported++;
            return;
          }
          try {
            const contextOf = (): ReadCurrentStateContext => {
              const { unreadAtCapture: _replaced, ...context } = buildReadCurrentStateContext(
                state,
                logicalId,
                otherStacks.siblings
              );
              return context;
            };
            // Rebuilt per attempt: a read notes in it what it could not read.
            let readContext!: ReadCurrentStateContext;
            const readback = await withGuardReadRetry(
              () => {
                readContext = contextOf();
                return provider.readCurrentState!(
                  resource.physicalId,
                  logicalId,
                  resource.resourceType,
                  resource.properties ?? {},
                  readContext
                );
              },
              logicalId,
              { silent: true }
            );
            if (readback === undefined) {
              unsupported++;
              return;
            }
            if (readback === RESOURCE_NOT_FOUND) {
              // Keep the old baseline: a not-found answer may be eventual consistency.
              notFound++;
              logger.warn(
                safeMsg`  ✗ ${displayStackName(stackName)}/${displayIdent(logicalId)} ` +
                  safeMsg`(${displayIdent(resource.resourceType)}): ` +
                  `not found in AWS — it was deleted outside cdkd; 'cdkd drift' reports it as deleted.`
              );
              return;
            }
            const read = withoutSiblingBusStatements(resource, readback, readContext);
            const unreadable = unreadableStacksFor(otherStacks, resource.resourceType);
            const unexplained = (bag: Record<string, unknown>, read?: true): boolean =>
              hasUnexplainedMember(
                resource.resourceType,
                resource.physicalId,
                withoutRedactedSiblingMembers(
                  resource.resourceType,
                  resource.physicalId,
                  bag,
                  resource.properties,
                  readContext.siblings,
                  read && { previous: resource.observedProperties, context: readContext }
                ),
                resource.properties,
                readContext.siblings ?? {},
                { certain: true }
              );
            if (unreadable.length > 0 && unexplained(read, true)) {
              const previous = resource.observedProperties;
              const kept = previous !== undefined && !unexplained(previous);
              if (!kept) failed++;
              logger.warn(
                safeMsg`  ${kept ? '!' : '✗'} ${displayStackName(stackName)}/${displayIdent(logicalId)} ` +
                  safeMsg`(${displayIdent(resource.resourceType)}): not refreshed${kept ? ', its earlier baseline was kept' : ''} — AWS holds a member this stack does not record, ` +
                  safeMsg`and the state of ${unreadable.join(', ')} could not be read, so it may be a secret of that stack. ` +
                  safeMsg`${unreadableStacksRemedy(stackName)}`
              );
              return;
            }
            // Before any step below compares the read with the earlier baseline.
            putDeclaredTagsWhereNeverRead(resource, read);
            // A refused record's properties are distrusted, so its baseline is AWS's read alone.
            const observed =
              logicalId === acceptId
                ? read
                : await keepingDeclaredDrift(
                    logger,
                    logicalId,
                    resource,
                    read,
                    provider,
                    readContext
                  );
            // The readback can hold decrypted secrets: never persist it unredacted. noEchoLeaves
            // positions (*** in properties) are masked first.
            const publicSsmProof = await publicSsmProver.proofBagFor(resource.properties ?? {});
            // Restore recorded literals BEFORE echo masking, so a mask still wins.
            const redacted = keepRecordedLiteralLeaves(
              observed,
              redactForState(
                maskObservedAtCoordinates(
                  observed,
                  resource.properties ?? {},
                  [
                    // Records naming no coordinate can still hold ***; mask those positions too.
                    ...maskedLeafCoordinatesOf(resource.properties ?? {}),
                    ...(noEchoLeavesOf(resource) ?? []),
                  ],
                  resource.resourceType
                ),
                {
                  provenance: 'state-baseline',
                  secrets: publicSsmProof,
                  source: resource.properties ?? {},
                  resourceType: resource.resourceType,
                }
              ),
              resource.properties ?? {}
            );
            const echoes = maskOffTemplateEchoes({
              bag: redacted,
              readback: observed,
              properties: resource.properties ?? {},
              noEchoLeaves: resource.noEchoLeaves,
              physicalId: resource.physicalId,
              // Previously masked positions stay masked: no needle can find a removed secret
              // again.
              previous: leavesInOrderOf(redacted, resource),
              publicTokens: new Set([region, stackName]),
              provenPublic: (token) => provenPublicValue(publicSsmProof, token),
              moved: {
                snapshot: resource.observedProperties,
                neverRead: neverReadPathsOf(provider, resource.resourceType, resource.properties),
                maskedLeaves: resource.observedMaskedLeaves,
              },
            });
            if (echoes.kept.length > 0) {
              logger.warn(
                safeMsg`  ! ${displayStackName(stackName)}/${displayIdent(logicalId)} ` +
                  safeMsg`(${displayIdent(resource.resourceType)}): ${keptPropertiesNote(echoes.kept)}`
              );
            }
            if (echoes.filled.length > 0) {
              logger.warn(
                safeMsg`  ! ${displayStackName(stackName)}/${displayIdent(logicalId)} ` +
                  safeMsg`(${displayIdent(resource.resourceType)}): ${filledPropertiesNote(echoes.filled)}`
              );
            }
            const previous = resource.observedProperties;
            resource.observedProperties = redactForState(echoes.bag, {
              provenance: 'state-baseline',
              secrets: publicSsmProof,
              source: resource.properties ?? {},
              resourceType: resource.resourceType,
            });
            if (echoes.leaves.length > 0) resource.observedMaskedLeaves = echoes.leaves;
            else delete resource.observedMaskedLeaves;
            // Not every provider leaves a sibling's member out.
            Object.assign(
              resource,
              recordWithoutRedactedSiblingMembers(resource, readContext.siblings ?? {}, {
                previous,
                context: readContext,
              })
            );
            stampCcUnsetKeysAtCapture(resource, provider, routedTo);
            settleUnreadKeysAtCapture(
              resource,
              readContext.unreadKeys ?? new Set(),
              previous && { ...resource, observedProperties: previous }
            );
            // Clear BOTH fields, only after a capture: a marker without its reason is re-stamped
            // by the next deploy.
            if (logicalId === acceptId) {
              delete resource.observedBaselineRefused;
              delete resource.observedBaselineRefusalReason;
            }
            refreshed++;
          } catch (err) {
            failed++;
            // A SyntaxError message can quote a body holding plaintext: print only the class, send
            // the text to debug.
            if (err instanceof SyntaxError) {
              logger.debug(
                safeMsg`readCurrentState parse failure for ${displayIdent(logicalId)}: ${parseFailureDebugDetail(err)}`
              );
            }
            const detail =
              err instanceof SyntaxError
                ? 'SyntaxError (its text is withheld: a parse error quotes the body it read)'
                : describeAwsFailure(err).detail;
            logger.warn(
              safeMsg`  ✗ ${displayStackName(stackName)}/${displayIdent(logicalId)} ` +
                safeMsg`(${displayIdent(resource.resourceType)}): ` +
                safeMsg`readCurrentState failed — ${detail}`
            );
          }
        })
      );
      await Promise.all(tasks);
    });

    if (accept !== undefined && refreshed === 0) {
      if (unsupported > 0) {
        throw new Error(
          safeMsg`${ref}: cdkd cannot read ${displayIdent(accept.logicalId)} back from AWS, so no ` +
            `baseline was captured and its refusal stands.`
        );
      }
      return { refreshed, unsupported, failed, notFound, refusedBaseline, refusedSticky };
    }
    state.lastModified = Date.now();
    // Writers outside deploy drop skippedOutputs; gated so a run that refreshes nothing keeps it.
    if (refreshed > 0) delete state.skippedOutputs;
    const saveOptions: { expectedEtag?: string; migrateLegacy?: boolean } = {
      expectedEtag: etag,
    };
    if (migrationPending) saveOptions.migrateLegacy = true;
    await stateBackend.saveState(stackName, region, state, saveOptions);

    logger.info(
      safeMsg`✓ ${ref}: ` +
        safeMsg`${refreshed} refreshed, ${unsupported} unsupported, ${failed} failed` +
        (notFound > 0 ? safeMsg`, ${notFound} not found in AWS` : '') +
        (refusedBaseline > 0 ? safeMsg`, ${refusedBaseline} refused (import baseline refusal)` : '')
    );
    if (accept !== undefined) {
      logger.info(
        safeMsg`Accepted: the observed-baseline refusal on ${displayIdent(accept.logicalId)} was cleared ` +
          `and a baseline was captured.`
      );
    }

    return { refreshed, unsupported, failed, notFound, refusedBaseline, refusedSticky };
  } finally {
    await lockManager.releaseLock(stackName, region).catch((err) => {
      logger.warn(safeMsg`Failed to release lock for ${ref}: ${describeAwsFailure(err).detail}`);
    });
  }
}

/** A declared property AWS holds differently keeps the recorded value, so drift still reports it. */
async function keepingDeclaredDrift(
  logger: ReturnType<typeof getLogger>,
  logicalId: string,
  resource: ResourceState,
  read: Record<string, unknown>,
  provider: ResourceProvider,
  readContext: ReadCurrentStateContext
): Promise<Record<string, unknown>> {
  const declared = resource.properties ?? {};
  const prior = resource.observedProperties;
  const unread = new Set([
    ...unreadAtCaptureOf(resource),
    ...declaredKeysNotCaptured(resource, read),
  ]);
  // AWS moves an engine within the version the template names on its own.
  const keys = Object.keys(declared).filter(
    (key) => key !== 'EngineVersion' || !isWithinVersion(read[key], declared[key])
  );
  const seed = (
    bag: Record<string, unknown>,
    seeded: string[],
    against: 'drift-baseline' | 'template'
  ): Promise<ExpectedBaseline> =>
    baselineHoldingExpected({
      logicalId,
      record: resource,
      read: bag,
      provider,
      readContext,
      against,
      keys: new Set(
        keys.filter((key) => (against === 'template') === (prior === undefined || unread.has(key)))
      ),
    }).then((next) => ({ ...next, seeded: [...seeded, ...next.seeded].sort() }));
  // A key the earlier read failed on has no recorded value to keep; one --accept removed does.
  let expected = await seed(read, [], 'template');
  if (prior !== undefined) {
    const kept = await seed(expected.baseline, expected.seeded, 'drift-baseline');
    expected = { ...kept, compared: kept.compared && expected.compared };
  }
  if (expected.seeded.length > 0) {
    logger.debug(
      safeMsg`${displayIdent(logicalId)}: AWS differs from the record at ${displayIdent(expected.seeded.join(', '))}; the drift baseline keeps the recorded value there, so 'cdkd drift' reports it.`
    );
  }
  if (!expected.compared && prior === undefined) {
    warnUncompared(logger, logicalId, resource.resourceType);
  }
  return expected.baseline;
}
