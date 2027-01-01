import {
  refuseDetachingSource,
  refuseInertDetachedCopy,
} from '../../../deployment/retained-nested-child.js';
import {
  cdkdRemedy,
  commandHole,
  pasteableCommand,
  plainOrDescribed,
  proseQuoted,
} from '../../../utils/pasteable-command.js';
import { CrossPrefixGuard } from '../../../state/stack-registry.js';
import { Command, Option } from 'commander';
import {
  commonOptions,
  regionOption,
  stateOptions,
  resourceTimeoutOptions,
  allowUnsupportedTypesOption,
  skipFinalSnapshotOption,
  noLocalCustomResourcesOption,
  validateResourceTimeouts,
  type ResourceTimeoutOption,
} from '../../options.js';
import { getLogger } from '../../../utils/logger.js';
import {
  CdkdError,
  PartialFailureError,
  StackTerminationProtectionError,
  withErrorHandling,
} from '../../../utils/error-handler.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import {
  asIsMessage,
  displayIdent,
  displayStackName,
  safeMsg,
} from '../../../utils/display-safe.js';
import { accountArgs, withheldAccountClause } from '../../../state/malformed-resources-bag.js';
import { stateWithRegion } from '../../region-options.js';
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
import { runDestroyForStack, type DestroyRunnerResult } from '../destroy-runner.js';
import { failedDestroyMessage, skippedDestroyMessage } from '../destroy-skip-message.js';
import { startRunRecorder, recordRunFailed, recordRunOutcome } from '../deployment-events-run.js';
import type { DeploymentRunResult } from '../../../types/deployment-events.js';
import type { StackState } from '../../../types/state.js';
import { forwardSigtermToSigint, watchCommandInterrupt } from '../../../utils/interrupt-signals.js';
import { removeProtectionTypeList } from '../../../provisioning/remove-protection-types.js';
import {
  stateDestroyTargets,
  formatStackRefSafe,
  listedStackName,
  multipleRegionsError,
} from './refs.js';
import { setupStateBackend, renderRecovery, stackRegionOption } from './setup.js';
import { refuseDestroyTargetsWithoutApp } from '../destroy-runner/emulator-custom-resources.js';
import { orderNamedConsumersFirst } from './destroy-order.js';

async function protectedRootOf(
  stackName: string,
  state: StackState,
  region: string,
  backend: { getState: S3StateBackend['getState'] }
): Promise<string | undefined> {
  let name = stackName;
  let record: StackState | undefined = state;
  const seen = new Set<string>();
  for (let depth = 0; record !== undefined && depth < 32; depth++) {
    if (record.terminationProtection === true) return name;
    const parent: unknown = record.parentStack;
    if (typeof parent !== 'string' || parent === '' || seen.has(parent)) return undefined;
    seen.add(name);
    const parentRegion: string =
      typeof record.parentRegion === 'string' ? record.parentRegion : region;
    name = parent;
    record = (await backend.getState(parent, parentRegion, { readOnly: true }))?.state;
  }
  return undefined;
}

async function stateDestroyCommand(
  stackArgs: string[],
  options: {
    all?: boolean;
    yes: boolean;
    removeProtection?: boolean;
    skipFinalSnapshot?: boolean;
    stateBucket?: string;
    statePrefix: string;
    region?: string;
    stackRegion?: string;
    profile?: string;
    roleArn?: string;
    verbose: boolean;
    allowUnsupportedTypes?: string[];
    resourceWarnAfter?: ResourceTimeoutOption;
    resourceTimeout?: ResourceTimeoutOption;
  }
): Promise<void> {
  // Refuse `--all` before anything else, even alongside stack names: the caller expected the old
  // meaning.
  if (options.all) {
    throw new CdkdError(
      'cdkd state destroy no longer accepts --all: it destroyed every stack in the state ' +
        'bucket, which every CDK app deployed to this account shares, so one command ' +
        'reached across apps. Name each stack to destroy: ' +
        `${pasteableCommand('cdkd state destroy', [{ hole: 'stacks...' }]).command} (${cdkdRemedy('cdkd state list')} shows them), ` +
        `or run ${cdkdRemedy('cdkd destroy', '--all')} from the CDK app, which destroys only that app's top-level ` +
        "stacks (cdkd destroy '**' destroys its CDK Stage stacks too).",
      'STATE_DESTROY_ALL_REMOVED'
    );
  }

  // Load before the stack client scope is set, so provider construction stays synchronous.
  const providerClasses = await loadProviderClasses();

  const logger = getLogger();
  if (options.verbose) {
    logger.setLevel('debug');
    process.env['CDKD_NO_LIVE'] = '1';
  }

  // Mutates `options.resourceWarnAfter` when auto-lowering it.
  validateResourceTimeouts(options);
  setResolvedResourceTimeouts(options.resourceTimeout, options.resourceWarnAfter);

  if (stackArgs.length === 0) {
    throw new Error(
      `Stack name is required. Usage: ${pasteableCommand('cdkd state destroy', [{ hole: 'stacks...' }]).command}`
    );
  }

  const setup = await setupStateBackend(options);
  // Providers capture ambientRegion() at construction: export the region, or `--region` runs
  // delete by name in the shell's region.
  if (options.region) {
    process.env['AWS_REGION'] = setup.region;
    process.env['AWS_DEFAULT_REGION'] = setup.region;
  }
  const providerRegistry = new ProviderRegistry();
  registerAllProviders(providerRegistry, providerClasses);
  providerRegistry.setCustomResourceResponseBucket(setup.bucket);
  if (options.allowUnsupportedTypes?.length) {
    providerRegistry.allowUnsupportedTypes(options.allowUnsupportedTypes);
  }

  // Register before the SIGTERM forwarder, so a forwarded signal always finds a handler.
  const interruptWatch = watchCommandInterrupt({ command: 'cdkd state destroy' });

  let unforwardSigterm: () => void;
  try {
    unforwardSigterm = forwardSigtermToSigint();
  } catch (error) {
    interruptWatch.dispose();
    throw error;
  }

  const deferredTails: Array<Promise<void>> = [];
  let deferRegistryTail: ((released: Promise<void>) => void) | undefined;
  try {
    const stateRefs = await setup.stateBackend.listStacks();
    const knownStackNames = new Set(stateRefs.map((r) => r.stackName));
    const missing = stackArgs.filter((name) => !knownStackNames.has(name));
    if (missing.length > 0) {
      throw new Error(
        `No state found for stack(s): ${missing.map(listedStackName).join(', ')}.\n` +
          `Run ${proseQuoted(cdkdRemedy('cdkd state list'))} to see available stacks.`
      );
    }
    const stackNames = await orderNamedConsumersFirst(
      stackArgs,
      stateRefs,
      options.stackRegion,
      setup
    );

    logger.info(
      safeMsg`Found ${stackNames.length} stack(s) to destroy: ${stackNames.map(listedStackName).join(', ')}`
    );

    let totalErrors = 0;
    let totalRefused = 0;
    let totalSkipped = 0;
    let totalBlocked = 0;
    let totalOrphanSkips = 0;
    let interrupted = false;
    // Keep the `interrupted ||`: the runner's reported outcome is not subsumed by the watch.
    const runInterrupted = (): boolean => interrupted || interruptWatch.interrupted();
    // Set only when a target is left unprocessed: a late signal must not report a completed
    // destroy as unfinished.
    let stoppedEarly = false;
    /** A remaining index is not a remaining target: `--stack-region` can skip later stacks. */
    const targetRemainsAfter = (stackIndex: number): boolean =>
      stackNames.slice(stackIndex + 1).some((name) => {
        const laterRefs = stateRefs.filter((r) => r.stackName === name);
        if (!options.stackRegion) return laterRefs.length > 0;
        return laterRefs.some((r) => r.region === options.stackRegion || !r.region);
      });
    const crossPrefixCheck = { cache: new CrossPrefixGuard(setup.stateBackend) };
    if (stackNames.length > 1) deferRegistryTail = (released) => deferredTails.push(released);
    const customResourceTargets: Array<{ stackName: string; region: string }> = [];
    for (const name of stackNames) {
      const refs = stateRefs.filter((r) => r.stackName === name);
      for (const ref of stateDestroyTargets(refs, options.stackRegion) ?? []) {
        const targetRegion = ref.region ?? (await setup.regionFor(name));
        void crossPrefixCheck.cache.full(name, targetRegion, 'prestart');
        customResourceTargets.push({ stackName: name, region: targetRegion });
      }
    }
    await refuseDestroyTargetsWithoutApp(
      customResourceTargets,
      setup.stateBackend,
      setup.awsClients
    );
    const appStackRecords = new AppStackRecords(
      () => savedStackRefs(stateRefs),
      setup.stateBackend
    );
    const runStack = <T>(run: () => Promise<T>): Promise<T> =>
      withAppStackRecords(appStackRecords, () => interruptWatch.runStack(run));
    for (const [stackIndex, stackName] of stackNames.entries()) {
      const refs = stateRefs.filter((r) => r.stackName === stackName);
      let targets: typeof refs;
      const planned = stateDestroyTargets(refs, options.stackRegion);
      if (options.stackRegion) {
        targets = planned ?? [];
        if (targets.length === 0) {
          logger.warn(
            // Name the stack only if plain: this line carries a pasteable flag.
            safeMsg`Skipping ${plainOrDescribed(stackName, 'stack name')} (no state record matches ` +
              safeMsg`--stack-region ${displayIdent(options.stackRegion)})`
          );
          continue;
        }
      } else if (planned !== undefined) {
        targets = planned;
      } else {
        throw multipleRegionsError(
          stackName,
          refs,
          `Use --stack-region ${commandHole('region')} to pick one.`
        );
      }

      for (const [refIndex, ref] of targets.entries()) {
        logger.info(safeMsg`\nPreparing to destroy stack: ${formatStackRefSafe(ref)}`);

        const refRegion = ref.region ?? (await setup.regionFor(stackName));
        const stateResult = await setup.stateBackend.getState(stackName, refRegion);
        if (!stateResult) {
          logger.warn(
            safeMsg`No state found for stack ${displayStackName(stackName)}` +
              (ref.region ? safeMsg` in ${displayIdent(ref.region)}` : '') +
              ', skipping'
          );
          continue;
        }
        try {
          refuseDetachingSource(stackName, stateResult.state);
          await refuseInertDetachedCopy(setup.stateBackend, stackName, stateResult.state);
        } catch (err) {
          logger.error(
            safeMsg`  ✗ ${asIsMessage(err instanceof Error ? err.message : String(err))}`
          );
          totalRefused++;
          continue;
        }

        const protectedRoot = await protectedRootOf(
          stackName,
          stateResult.state,
          refRegion,
          setup.stateBackend
        );
        if (protectedRoot !== undefined) {
          if (options.removeProtection === true) {
            logger.warn(
              safeMsg`Stack ${displayStackName(protectedRoot)} was deployed with terminationProtection: true — bypassing because --remove-protection set`
            );
          } else {
            const recovery = renderRecovery(options, setup);
            const err = new StackTerminationProtectionError(
              stackName,
              undefined,
              {
                args: accountArgs(recovery),
                clause: withheldAccountClause(recovery, 'the command below prints'),
              },
              {
                command: 'cdkd state destroy',
                stackRegion: refRegion,
                ...(protectedRoot !== stackName && { root: protectedRoot }),
              }
            );
            logger.error(safeMsg`  ✗ ${asIsMessage(err.message)}`);
            totalRefused++;
            continue;
          }
        }

        if (runInterrupted()) {
          stoppedEarly = true;
          break;
        }

        // Create below the interrupt check, or a break finalizes a run for an untouched target.
        const eventRecorder = startRunRecorder({
          backend: setup.stateBackend,
          stackName,
          region: refRegion,
          command: 'destroy',
        })!;
        let destroyRunResult: DeploymentRunResult = 'SUCCEEDED';
        let result: DestroyRunnerResult;
        try {
          // runStack makes a second Ctrl-C escalate through the runner's handler, the only one
          // that can release the lock.
          result = await runStack(() =>
            withNestedStackContext(
              {
                stateBackend: setup.stateBackend,
                lockManager: setup.lockManager,
                providerRegistry,
                parentStackName: stackName,
                parentRegion: refRegion,
                accountId: 'unknown',
                awsClients: setup.awsClients,
                stateBucket: setup.bucket,
                exportIndexStore: setup.exportIndexStore,
                destroyOptions: {
                  ...(options.profile && { profile: options.profile }),
                  statePrefix: options.statePrefix,
                  purgeStateHistory: true,
                  ...(options.removeProtection === true && { removeProtection: true }),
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
                runDestroyForStack(stackName, stateWithRegion(stateResult.state, refRegion), {
                  stateBackend: setup.stateBackend,
                  lockManager: setup.lockManager,
                  providerRegistry,
                  baseAwsClients: setup.awsClients,
                  baseRegion: setup.region,
                  // getState adopts the key's region, so this is the only trace of a divergent
                  // body region.
                  ...(stateResult.divergentBodyRegion !== undefined && {
                    divergentBodyRegion: stateResult.divergentBodyRegion,
                  }),
                  ...(options.profile && { profile: options.profile }),
                  stateBucket: setup.bucket,
                  statePrefix: options.statePrefix,
                  skipConfirmation: options.yes,
                  removeProtection: options.removeProtection === true,
                  stateDestroy: true,
                  skipFinalSnapshot: options.skipFinalSnapshot === true,
                  resolveSecretDerivedPrincipals: {},
                  stackDestroy: true,
                  // Only `state destroy` purges earlier `state.json` versions; `cdkd destroy`
                  // keeps them.
                  purgeStateHistory: true,
                  crossPrefixCheck,
                  ...(deferRegistryTail !== undefined && { deferRegistryTail }),
                  exportIndexStore: setup.exportIndexStore,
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
          destroyRunResult =
            result.errorCount > 0 || result.skippedCount > 0 ? 'FAILED' : 'SUCCEEDED';
          recordRunOutcome(eventRecorder, stackName, destroyRunResult, {
            created: 0,
            updated: 0,
            deleted: result.deletedCount,
            ...(result.errorCount > 0 && { failed: result.errorCount }),
            ...(result.skippedCount > 0 && { skipped: result.skippedCount }),
          });
        } catch (destroyError) {
          destroyRunResult = 'FAILED';
          recordRunFailed(eventRecorder, stackName, destroyError);
          throw destroyError;
        } finally {
          appStackRecords.changed({ stackName, region: refRegion });
          await eventRecorder.finalize(destroyRunResult);
        }
        totalErrors += result.errorCount;
        totalBlocked += result.blockedCount + (result.heldChildTargets?.length ?? 0);
        totalSkipped += result.skippedCount;
        totalOrphanSkips += result.journaledOrphanSkips;
        if (result.interrupted) interrupted = true;
        if (runInterrupted()) {
          if (refIndex < targets.length - 1) stoppedEarly = true;
          break;
        }
      }

      if (runInterrupted()) {
        if (targetRemainsAfter(stackIndex)) stoppedEarly = true;
        break;
      }
    }

    if (totalErrors > 0 || totalRefused > 0) {
      throw new PartialFailureError(
        failedDestroyMessage(totalErrors, totalBlocked, 'cdkd state destroy', totalRefused)
      );
    }
    if (interrupted || (interruptWatch.interrupted() && stoppedEarly)) {
      throw new PartialFailureError(
        `Destroy interrupted by Ctrl-C. State preserved — re-run ${proseQuoted(cdkdRemedy('cdkd state destroy'))} to finish.`
      );
    }
    if (totalSkipped > 0) {
      throw new PartialFailureError(
        skippedDestroyMessage(totalSkipped, totalOrphanSkips, 'cdkd state destroy')
      );
    }
  } finally {
    await Promise.allSettled(deferredTails);
    unforwardSigterm();
    interruptWatch.dispose();
    setup.dispose();
  }
}

export function createStateDestroyCommand(): Command {
  const cmd = new Command('destroy')
    .description(
      "Destroy a stack's AWS resources and remove its state record without requiring the CDK app. " +
        "For removing only the state record (keeping AWS resources intact), use 'cdkd state orphan'."
    )
    .argument('[stacks...]', 'Stack name(s) to destroy (physical CloudFormation names)')
    // `--all` stays declared but hidden, so it reaches the refusal instead of commander's
    // unknown-option error.
    .addOption(new Option('--all').hideHelp())
    .option(
      '--remove-protection',
      'Destroy a stack deployed with terminationProtection: true, and bypass deletion ' +
        'protection on protected resources by flipping the per-resource protection flag ' +
        `off in-place before delete. Covers ${removeProtectionTypeList()}.`,
      false
    )
    .addOption(stackRegionOption())
    .addHelpText(
      'after',
      [
        '',
        'Examples:',
        '  cdkd state destroy MyStack',
        '  cdkd state destroy MyStack OtherStack',
        '  cdkd state destroy MyStack --state-bucket cdkd-state-test',
        '  cdkd state destroy MyStack --stack-region us-west-2',
        '',
        "For removing only the state record (keeping AWS resources intact), use 'cdkd state orphan'.",
      ].join('\n')
    )
    .action(withErrorHandling(stateDestroyCommand));

  [
    ...commonOptions,
    ...stateOptions,
    ...resourceTimeoutOptions,
    allowUnsupportedTypesOption,
    skipFinalSnapshotOption,
    noLocalCustomResourcesOption,
  ].forEach((opt) => cmd.addOption(opt));

  cmd.addOption(regionOption);

  return cmd;
}
