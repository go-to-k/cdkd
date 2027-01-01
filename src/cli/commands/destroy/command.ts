import { CrossPrefixGuard } from '../../../state/stack-registry.js';
import { refuseInertDetachedCopy } from '../../../deployment/retained-nested-child.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { validateResourceTimeouts, type ResourceTimeoutOption } from '../../options.js';
import { getLogger } from '../../../utils/logger.js';
import { asIsMessage, displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { applyRoleArnIfSet } from '../../../utils/role-arn.js';
import {
  exportInferredRegionForSdk,
  foldRegionOption,
  legacyStateBucketFallbackRegion,
  resolveEffectiveRegion,
  stackRegionResolver,
  stateWithRegion,
} from '../../region-options.js';
import {
  NestedStackChildDirectDestroyError,
  PartialFailureError,
  StackTerminationProtectionError,
} from '../../../utils/error-handler.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import { accountArgs, withheldAccountClause } from '../../../state/malformed-resources-bag.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import type { DeploymentRunResult } from '../../../types/deployment-events.js';
import { startRunRecorder, recordRunFailed } from '../deployment-events-run.js';
import { DeploymentEventsReader } from '../../../state/deployment-events-store.js';
import { commandExportIndex } from '../../export-index.js';
import { LockManager } from '../../../state/lock-manager.js';
import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../provisioning/register-providers.js';
import { setResolvedResourceTimeouts } from '../../../provisioning/resource-timeout-registry.js';
import {
  AppStackRecords,
  savedStackRefs,
  withAppStackRecords,
} from '../../../deployment/app-stack-records.js';
import { withNestedStackContext } from '../../../provisioning/nested-stack-context.js';
import { setAwsClients, AwsClients } from '../../../utils/aws-clients.js';
import { forwardSigtermToSigint, watchCommandInterrupt } from '../../../utils/interrupt-signals.js';
import { resolveStateBucketWithDefault } from '../../config-loader.js';
import { describeStack, renderNotInAppWarning } from '../../stack-matcher.js';
import { runDestroyForStack } from '../destroy-runner.js';
import { failedDestroyMessage, skippedDestroyMessage } from '../destroy-skip-message.js';
import { TemplateNoEchoReresolver } from '../../../deployment/noecho-delete-reresolution.js';
import { selectDestroyTargets, orderDestroyTargets, type DestroyTarget } from './select-targets.js';
import {
  multiRegionRefusal,
  namedDestroyRegion,
  otherRegionSkipWarning,
  plannedDestroyRegion,
  protectionNotNamed,
  purgeEventsAfterDestroy,
  targetedDestroyRegion,
} from './helpers.js';
import { refuseDestroyTargetsWithoutApp } from '../destroy-runner/emulator-custom-resources.js';
import { withGuardReadRetry } from '../../../deployment/guard-read-retry.js';

export async function destroyCommand(
  stackArgs: string[],
  options: {
    app?: string;
    output?: string;
    stateBucket?: string;
    statePrefix: string;
    stack?: string;
    all?: boolean;
    exclusively?: boolean;
    region?: string;
    profile?: string;
    roleArn?: string;
    yes: boolean;
    force: boolean;
    removeProtection?: boolean;
    skipFinalSnapshot?: boolean;
    purgeEvents?: boolean;
    verbose: boolean;
    context?: string[];
    lookups?: boolean;
    allowUnsupportedTypes?: string[];
    resourceWarnAfter?: ResourceTimeoutOption;
    resourceTimeout?: ResourceTimeoutOption;
  }
): Promise<void> {
  // Await before the stack client scope / globals are set, so provider construction stays
  // synchronous.
  const providerClasses = await loadProviderClasses();
  const logger = getLogger();

  if (options.verbose) {
    logger.setLevel('debug');
    process.env['CDKD_NO_LIVE'] = '1';
  }

  validateResourceTimeouts(options);
  setResolvedResourceTimeouts(options.resourceTimeout, options.resourceWarnAfter);

  foldRegionOption(options);
  await applyRoleArnIfSet({ roleArn: options.roleArn, region: options.region });

  const effectiveRegion = await resolveEffectiveRegion(options);
  exportInferredRegionForSdk(effectiveRegion);
  const region = effectiveRegion.region;
  const stateBucket = await resolveStateBucketWithDefault(
    options.stateBucket,
    region,
    legacyStateBucketFallbackRegion(effectiveRegion)
  );
  const accountRecovery: LockRecoveryContext = {
    profile: options.profile,
    stateBucket,
    statePrefix: options.statePrefix,
  };
  const stateCommandAccount = {
    args: accountArgs(accountRecovery),
    clause: withheldAccountClause(accountRecovery, 'the command lines below print'),
  };

  logger.info('Starting stack destruction...');
  logger.debug('Options:', options);

  if (options.region) {
    process.env['AWS_REGION'] = options.region;
    process.env['AWS_DEFAULT_REGION'] = options.region;
  }
  const awsClients = new AwsClients({
    region: effectiveRegion.region,
    ...(options.profile && { profile: options.profile }),
  });
  setAwsClients(awsClients);

  // Register before the SIGTERM forwarder, so a forwarded signal always finds a handler.
  const interruptWatch = watchCommandInterrupt({ command: 'cdkd destroy' });

  // Guarded: a leaked SIGINT listener changes how forwardSigtermToSigint treats SIGTERM for later
  // commands.
  let unforwardSigterm: () => void;
  try {
    unforwardSigterm = forwardSigtermToSigint();
  } catch (error) {
    interruptWatch.dispose();
    throw error;
  }

  // The backend may replace its S3 client with a bucket-region one that awsClients.destroy() does
  // not reach.
  let stateBackendForCleanup: S3StateBackend | undefined;
  const deferredTails: Array<Promise<void>> = [];
  let deferRegistryTail: ((released: Promise<void>) => void) | undefined;
  try {
    const stateConfig = {
      bucket: stateBucket,
      prefix: options.statePrefix,
    };
    const stateBackend = new S3StateBackend(awsClients.s3, stateConfig, {
      ...(options.region && { region: options.region }),
      ...(options.profile && { profile: options.profile }),
    });
    stateBackendForCleanup = stateBackend;
    await stateBackend.verifyBucketExists();
    const lockManager = new LockManager(awsClients.s3, stateConfig);
    const exportIndexStore = await commandExportIndex({
      effective: effectiveRegion,
      s3: awsClients.s3,
      bucket: stateBucket,
      prefix: options.statePrefix,
      profile: options.profile,
      stateBackend,
      logger,
    });
    const regionForStack = stackRegionResolver({
      effective: effectiveRegion,
      probe: stateBackend,
      logger,
    });
    const providerRegistry = new ProviderRegistry();

    registerAllProviders(providerRegistry, providerClasses);

    providerRegistry.setCustomResourceResponseBucket(stateBucket);

    if (options.allowUnsupportedTypes?.length) {
      providerRegistry.allowUnsupportedTypes(options.allowUnsupportedTypes);
    }

    const selection = await selectDestroyTargets(stackArgs, options, stateBackend, logger);
    if (selection === undefined) return;
    const { appStacks, synthScanStacks, stackPatterns, allStateRefs, namesAppStack } = selection;
    let targets = selection.targets;

    let totalErrors = 0;
    let totalRefused = 0;
    let totalSkipped = 0;
    let totalBlocked = 0;
    let totalOrphanSkips = 0;
    let interrupted = false;
    // Call runInterrupted() at each decision point, never cache it; keep `interrupted ||`, the
    // runner's own report.
    const runInterrupted = (): boolean => interrupted || interruptWatch.interrupted();
    // Set only when a break leaves a stack unprocessed: a signal after the last stack finished
    // must not exit 2.
    let stoppedEarly = false;

    if (targets.length === 0) {
      if (stackPatterns.length > 0) {
        const allStateNamesSet = new Set(allStateRefs.map((r) => r.stackName));
        const notInApp: string[] = [];
        for (const pattern of stackPatterns) {
          if (pattern.includes('*') || pattern.includes('?') || pattern.includes('/')) continue;
          if (!allStateNamesSet.has(pattern)) continue;
          if (namesAppStack.has(pattern)) continue;
          const refRegion =
            allStateRefs.find((r) => r.stackName === pattern)?.region ??
            (await regionForStack(pattern));
          const stateOnlyResult = await stateBackend.getState(pattern, refRegion);
          if (stateOnlyResult?.state.parentStack) {
            const err = new NestedStackChildDirectDestroyError(
              pattern,
              stateOnlyResult.state.parentStack,
              stateOnlyResult.state.parentLogicalId,
              undefined,
              stateCommandAccount
            );
            logger.error(`  ✗ ${err.message}`);
            totalRefused++;
          } else if (appStacks.length > 0 && !notInApp.includes(pattern)) {
            notInApp.push(pattern);
          }
        }
        if (totalRefused > 0) {
          throw new PartialFailureError(failedDestroyMessage(0, 0, 'cdkd destroy', totalRefused));
        }
        if (notInApp.length > 0) logger.warn(renderNotInAppWarning(notInApp));
      }
      logger.info('No matching stacks found in state');
      return;
    }

    const ordering = await orderDestroyTargets(
      targets,
      appStacks,
      synthScanStacks,
      regionForStack,
      logger
    );
    targets = ordering.targets;
    const { uniqueNames, strictRegion, describeTarget, dependentsOf } = ordering;
    const notDestroyed = new Set<DestroyTarget>();

    // 'unknown' accountId: destroy never synthesizes the ARN, and an STS call fails without
    // credentials.
    const accountId = 'unknown';

    const stateRefsByName = new Map<string, typeof allStateRefs>();
    for (const ref of allStateRefs) {
      const arr = stateRefsByName.get(ref.stackName) ?? [];
      arr.push(ref);
      stateRefsByName.set(ref.stackName, arr);
    }

    const crossPrefixCheck = { cache: new CrossPrefixGuard(stateBackend) };
    if (targets.length > 1) deferRegistryTail = (released) => deferredTails.push(released);
    const fallbackRegionByName = new Map<string, string>();
    for (const name of uniqueNames) {
      if ((stateRefsByName.get(name) ?? []).some((r) => !r.region)) {
        fallbackRegionByName.set(name, await regionForStack(name));
      }
    }
    // Two Stages pinned to different accounts can share name and region, so the other account's
    // record may be found.
    const wrongAccount = new Set<DestroyTarget>();
    let callerAccountUnreadable = false;
    const accountPinned = [...strictRegion.keys()].filter((t) => t.synth?.account !== undefined);
    if (accountPinned.length > 0) {
      let callerAccount: string | undefined;
      callerAccountUnreadable = true;
      try {
        const { GetCallerIdentityCommand } = await import('@aws-sdk/client-sts');
        callerAccount = (
          await withGuardReadRetry(
            () => awsClients.sts.send(new GetCallerIdentityCommand({})),
            'GetCallerIdentity'
          )
        ).Account;
        callerAccountUnreadable = callerAccount === undefined;
      } catch (err) {
        logger.debug(safeMsg`Could not read the caller account: ${describeAwsFailure(err).detail}`);
      }
      for (const t of accountPinned) if (t.synth!.account !== callerAccount) wrongAccount.add(t);
    }
    const namedRegion = namedDestroyRegion(effectiveRegion);
    const targetedRegionFor = (target: DestroyTarget): string | undefined =>
      targetedDestroyRegion(target.synth?.region, namedRegion);
    const plannedRegionFor = (target: DestroyTarget): string | undefined => {
      if (wrongAccount.has(target)) return undefined;
      const refs = stateRefsByName.get(target.stackName) ?? [];
      const strict = strictRegion.get(target);
      if (strict !== undefined) return refs.some((r) => r.region === strict) ? strict : undefined;
      return plannedDestroyRegion(
        refs,
        targetedRegionFor(target),
        fallbackRegionByName.get(target.stackName) ?? region
      );
    };
    const customResourceTargets: Array<{ stackName: string; region: string }> = [];
    for (const target of targets) {
      if (
        target.synth?.terminationProtection === true &&
        !(options.removeProtection === true && target.dependsOnSelected === undefined)
      ) {
        continue;
      }
      const planned = plannedRegionFor(target);
      if (planned !== undefined) {
        void crossPrefixCheck.cache.full(target.stackName, planned, 'prestart');
        customResourceTargets.push({ stackName: target.stackName, region: planned });
      }
    }
    await refuseDestroyTargetsWithoutApp(customResourceTargets, stateBackend, awsClients);
    const appStackRecords = new AppStackRecords(
      () =>
        savedStackRefs(
          allStateRefs,
          appStacks.length > 0 ? new Set(appStacks.map((s) => s.stackName)) : undefined
        ),
      stateBackend
    );
    const runStack = <T>(run: () => Promise<T>): Promise<T> =>
      withAppStackRecords(appStackRecords, () => interruptWatch.runStack(run));
    for (const [stackIndex, target] of targets.entries()) {
      const stackName = target.stackName;
      logger.info(`\nPreparing to destroy stack: ${describeTarget(target)}`);
      // --remove-protection applies only to stacks the user named, not ones added as dependents.
      const removeProtection =
        options.removeProtection === true && target.dependsOnSelected === undefined;
      if (wrongAccount.has(target)) {
        logger.error(
          callerAccountUnreadable
            ? safeMsg`  ✗ Stack ${describeTarget(target)} is pinned to account ${target.synth!.account!}, and the account this run's credentials resolve to could not be read (STS GetCallerIdentity failed), so it was not destroyed: another stack of the app shares its name, and only that account's credentials address its record. Check the credentials (aws sts get-caller-identity) and re-run destroy.`
            : safeMsg`  ✗ Stack ${describeTarget(target)} is pinned to account ${target.synth!.account!}, which is not the account this run's credentials resolve to; not destroyed. Run destroy with that account's credentials.`
        );
        notDestroyed.add(target);
        totalRefused++;
        continue;
      }

      const refs = stateRefsByName.get(stackName) ?? [];
      const synthStack = target.synth;

      if (synthStack?.terminationProtection === true) {
        if (removeProtection) {
          logger.warn(
            `Stack ${displaySafe(stackName)} has terminationProtection: true — bypassing because --remove-protection set`
          );
        } else {
          const err = new StackTerminationProtectionError(stackName, undefined, {
            args: stateCommandAccount.args,
            clause: withheldAccountClause(accountRecovery, 'the command below prints'),
          });
          logger.error(`  ✗ ${err.message}`);
          if (options.removeProtection === true && target.dependsOnSelected !== undefined) {
            logger.error(protectionNotNamed(target.dependsOnSelected));
          }
          notDestroyed.add(target);
          totalRefused++;
          continue;
        }
      }
      const plannedRegion = plannedRegionFor(target);
      const strict = strictRegion.get(target);
      let stackTargetRegion: string;
      if (refs.length === 0) {
        logger.warn(`No state found for stack ${displaySafe(stackName)}, skipping`);
        continue;
      } else if (strict !== undefined && plannedRegion === undefined) {
        logger.warn(safeMsg`No state found for stack ${describeTarget(target)}, skipping`);
        continue;
      } else if (plannedRegion !== undefined) {
        stackTargetRegion = plannedRegion;
      } else if (
        targetedRegionFor(target) !== undefined &&
        refs.every((r) => r.region !== undefined)
      ) {
        logger.warn(
          otherRegionSkipWarning({
            target: describeTarget(target),
            stackName,
            targeted: targetedRegionFor(target)!,
            pinned: Boolean(target.synth?.region),
            regions: refs.map((r) => r.region!),
            accountArgs: stateCommandAccount.args,
            accountClause: withheldAccountClause(accountRecovery, 'the command below prints'),
          })
        );
        continue;
      } else {
        throw new Error(
          multiRegionRefusal({
            stackName,
            regions: refs.map((r) => r.region),
            accountArgs: stateCommandAccount.args,
            accountClause: withheldAccountClause(accountRecovery, 'the command below prints'),
          })
        );
      }

      const stateResult = await stateBackend.getState(stackName, stackTargetRegion);
      if (!stateResult) {
        logger.warn(`No state found for stack ${displaySafe(stackName)}, skipping`);
        continue;
      }

      if (
        synthStack?.terminationProtection !== true &&
        stateResult.state.terminationProtection === true
      ) {
        if (removeProtection) {
          logger.warn(
            safeMsg`Stack ${stackName} was deployed with terminationProtection: true — bypassing because --remove-protection set`
          );
        } else {
          const err = new StackTerminationProtectionError(
            stackName,
            undefined,
            {
              args: stateCommandAccount.args,
              clause: withheldAccountClause(accountRecovery, 'the command below prints'),
            },
            { command: 'cdkd destroy' }
          );
          logger.error(safeMsg`  ✗ ${asIsMessage(err.message)}`);
          if (options.removeProtection === true && target.dependsOnSelected !== undefined) {
            logger.error(protectionNotNamed(target.dependsOnSelected));
          }
          notDestroyed.add(target);
          totalRefused++;
          continue;
        }
      }

      // Destroying a nested child directly leaves the parent's record pointing at deleted
      // resources. `cdkd state destroy` intentionally bypasses this guard.
      if (stateResult.state.parentStack) {
        const err = new NestedStackChildDirectDestroyError(
          stackName,
          stateResult.state.parentStack,
          stateResult.state.parentLogicalId,
          undefined,
          stateCommandAccount
        );
        logger.error(`  ✗ ${err.message}`);
        notDestroyed.add(target);
        totalRefused++;
        continue;
      }
      try {
        await refuseInertDetachedCopy(stateBackend, stackName, stateResult.state);
      } catch (err) {
        logger.error(safeMsg`  ✗ ${asIsMessage(err instanceof Error ? err.message : String(err))}`);
        notDestroyed.add(target);
        totalRefused++;
        continue;
      }

      const keptDependents = (dependentsOf.get(target) ?? []).filter((d) => notDestroyed.has(d));
      if (keptDependents.length > 0) {
        logger.warn(
          safeMsg`Not destroying stack ${describeTarget(target)}: ${keptDependents.map(describeTarget).join(', ')} depends on it and was not destroyed in this run.`
        );
        notDestroyed.add(target);
        continue;
      }

      // Must stay above startRunRecorder, or an untouched stack is recorded as a SUCCEEDED run.
      if (runInterrupted()) {
        stoppedEarly = true;
        break;
      }

      const eventRecorder = startRunRecorder({
        backend: stateBackend,
        stackName,
        region: stackTargetRegion,
        command: 'destroy',
      })!;
      let destroyRunResult: DeploymentRunResult = 'SUCCEEDED';
      let stackInterrupted = false;
      let stackCancelled = false;

      try {
        const result = await runStack(() =>
          withNestedStackContext(
            {
              stateBackend,
              lockManager,
              providerRegistry,
              parentStackName: stackName,
              parentRegion: stackTargetRegion,
              accountId,
              awsClients,
              stateBucket,
              exportIndexStore,
              destroyOptions: {
                ...(options.profile && { profile: options.profile }),
                statePrefix: options.statePrefix,
                ...(removeProtection && { removeProtection: true }),
                ...(options.skipFinalSnapshot === true && { skipFinalSnapshot: true }),
                ...(options.resourceWarnAfter?.globalMs !== undefined && {
                  resourceWarnAfterMs: options.resourceWarnAfter.globalMs,
                }),
                ...(options.resourceTimeout?.globalMs !== undefined && {
                  resourceTimeoutMs: options.resourceTimeout.globalMs,
                }),
                ...(options.resourceWarnAfter?.perTypeMs && {
                  resourceWarnAfterByType: options.resourceWarnAfter.perTypeMs,
                }),
                ...(options.resourceTimeout?.perTypeMs && {
                  resourceTimeoutByType: options.resourceTimeout.perTypeMs,
                }),
              },
            },
            () =>
              runDestroyForStack(stackName, stateWithRegion(stateResult.state, stackTargetRegion), {
                stateBackend,
                lockManager,
                providerRegistry,
                baseAwsClients: awsClients,
                baseRegion: region,
                ...(stateResult.divergentBodyRegion !== undefined && {
                  divergentBodyRegion: stateResult.divergentBodyRegion,
                }),
                ...(options.profile && { profile: options.profile }),
                preflightStateRefs: allStateRefs,
                stateBucket,
                statePrefix: options.statePrefix,
                skipConfirmation: options.yes || options.force,
                ...(target.dependsOnSelected !== undefined && {
                  confirmationNote: `it depends on ${describeStack(target.dependsOnSelected)}`,
                }),
                removeProtection,
                skipFinalSnapshot: options.skipFinalSnapshot === true,
                resolveSecretDerivedPrincipals: {},
                stackDestroy: true,
                crossPrefixCheck,
                ...(deferRegistryTail !== undefined && { deferRegistryTail }),
                exportIndexStore,
                ...(TemplateNoEchoReresolver.usable(synthStack?.template) &&
                  (synthStack.region === undefined || synthStack.region === stackTargetRegion) && {
                    noEchoReresolver: new TemplateNoEchoReresolver({
                      template: synthStack.template,
                      stackName,
                      region: stackTargetRegion,
                      ...(synthStack.nestedTemplates !== undefined && {
                        nestedTemplates: synthStack.nestedTemplates,
                      }),
                    }),
                  }),
                ...(options.allowUnsupportedTypes?.length && {
                  allowUnsupportedTypes: options.allowUnsupportedTypes,
                }),
                ...(options.resourceWarnAfter?.globalMs !== undefined && {
                  resourceWarnAfterMs: options.resourceWarnAfter.globalMs,
                }),
                ...(options.resourceTimeout?.globalMs !== undefined && {
                  resourceTimeoutMs: options.resourceTimeout.globalMs,
                }),
                ...(options.resourceWarnAfter?.perTypeMs && {
                  resourceWarnAfterByType: options.resourceWarnAfter.perTypeMs,
                }),
                ...(options.resourceTimeout?.perTypeMs && {
                  resourceTimeoutByType: options.resourceTimeout.perTypeMs,
                }),
                eventRecorder,
              })
          )
        );
        totalErrors += result.errorCount;
        totalBlocked += result.blockedCount + (result.heldChildTargets?.length ?? 0);
        totalSkipped += result.skippedCount;
        totalOrphanSkips += result.journaledOrphanSkips;
        stackInterrupted = result.interrupted;
        stackCancelled = result.cancelled === true;
        if (result.interrupted) interrupted = true;
        if (
          result.errorCount > 0 ||
          result.skippedCount > 0 ||
          result.interrupted ||
          result.cancelled === true
        ) {
          notDestroyed.add(target);
        }

        destroyRunResult =
          result.errorCount > 0 || result.skippedCount > 0 ? 'FAILED' : 'SUCCEEDED';
        eventRecorder.record({
          eventType: 'RUN_FINISHED',
          stackName,
          result: destroyRunResult,
          counts: {
            created: 0,
            updated: 0,
            deleted: result.deletedCount,
            ...(result.errorCount > 0 && { failed: result.errorCount }),
            ...(result.skippedCount > 0 && { skipped: result.skippedCount }),
          },
        });
      } catch (destroyError) {
        destroyRunResult = 'FAILED';
        recordRunFailed(eventRecorder, stackName, destroyError);
        throw destroyError;
      } finally {
        appStackRecords.changed({ stackName, region: stackTargetRegion });
        await eventRecorder.finalize(destroyRunResult);
      }

      // Skip the purge if this stack was interrupted or cancelled: a declined prompt reports no
      // errors or skips, yet its resources remain.
      await purgeEventsAfterDestroy(
        new DeploymentEventsReader(stateBackend),
        stackName,
        stackTargetRegion,
        {
          purgeEvents: options.purgeEvents,
          runResult: destroyRunResult,
          interrupted: stackInterrupted || stackCancelled,
        },
        logger
      );

      if (runInterrupted()) {
        if (stackIndex < targets.length - 1) stoppedEarly = true;
        break;
      }
    }

    if (totalErrors > 0 || totalRefused > 0) {
      throw new PartialFailureError(
        failedDestroyMessage(totalErrors, totalBlocked, 'cdkd destroy', totalRefused)
      );
    }
    if (interrupted || (interruptWatch.interrupted() && stoppedEarly)) {
      // Not runInterrupted(): a signal after a fully completed run must not report an incomplete
      // destroy.
      throw new PartialFailureError(
        `Destroy interrupted by Ctrl-C. State preserved — re-run ${proseQuoted(cdkdRemedy('cdkd destroy'))} to finish.`
      );
    }
    if (totalSkipped > 0) {
      throw new PartialFailureError(
        skippedDestroyMessage(totalSkipped, totalOrphanSkips, 'cdkd destroy')
      );
    }
  } finally {
    // Await deferred writes and lock releases before any handler or client goes away.
    await Promise.allSettled(deferredTails);
    unforwardSigterm();
    // Dispose last: the runner drops its own SIGINT listener before its lock release and return.
    interruptWatch.dispose();
    awsClients.destroy();
    stateBackendForCleanup?.destroyClient();
  }
}
