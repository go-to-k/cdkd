import { displayIdent, safeMsg, stringifyJsonLine } from '../../../utils/display-safe.js';
import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import { parseContextOptions } from '../../options.js';
import {
  newTaskIdentity,
  type TaskIdentity,
} from '../../../local/ecs-task-runner/detached-record.js';
import {
  keepWiringTempDirs,
  recordTaskKeepingWiring,
} from '../../../local/ecs-task-runner/detached-wiring.js';
import { dockerEngine, type TaskEngine } from '../../../local/detached-tasks.js';
import { assertEndpointSubnetFree } from '../../../local/detached-task-batch.js';
import {
  DEFAULT_WAIT_TIMEOUT_SECONDS,
  waitForDetachedTask,
  type HealthResult,
} from '../../../local/detached-health.js';
import { getLogger, reserveStdoutForPayload } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { UNNAMED_WORKLOAD } from 'cdk-local/internal';
import {
  activateLocalAwsAndRoleArn,
  getActiveWorkloadAwsWiring,
  mixedModeActive,
} from '../../../local/local-aws-wiring.js';
import { assertFlagRoleArn } from '../../../utils/role-arn.js';
import { checkEmulateRoleVia } from '../../options/emulate-role-via.js';
import { synthesisStatusMessage, type SynthesisOptions } from '../../../synthesis/synthesizer.js';
import { localCommandSynthesizer } from '../local-host-synthesizer.js';
import { refuseFailedLookups } from '../../../synthesis/failed-lookups.js';
import { resolveApp } from '../../config-loader.js';
import { ensureDockerAvailable, flushStdio } from '../../../local/docker-runner.js';
import { resolveHostGatewayExtraHosts } from '../../../local/docker-version.js';
import { strandedProfileCredentialsNotice } from '../local-profile-credentials-file.js';
import {
  onShutdownSignals,
  shutdownSignalExitCode,
  type ShutdownSignal,
} from '../../../utils/shutdown-signals.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { foldRegionOption } from '../../region-options.js';
import {
  assertEcsTaskCommandsResolved,
  assertEcsTaskImagesResolvable,
  detectEcsImageResolutionNeeds,
  parseEcsTarget,
  resolveEcsTaskTarget,
} from '../../../local/ecs-task-resolver.js';
import {
  cleanupEcsRun,
  createEcsRunState,
  describeDetachedForwarders,
  runEcsTask,
  type EcsRunState,
  type RunEcsTaskOptions,
} from '../../../local/ecs-task-runner.js';
import { createLocalStateProvider, resolveCfnFallbackRegion } from '../local-state-source.js';
import type { LocalStateProvider } from '../../../local/local-state-provider.js';
import type { LocalRunTaskOptions } from './types.js';
import {
  assumeTaskRole,
  resolvePlaceholderAccount,
  taskRoleNameIsLogicalIdWarning,
} from './stack-account.js';
import {
  buildEcsImageResolutionContext,
  taskRoleRecordIsEmulatorSide,
  pickCandidateStack,
} from './image-context.js';
import {
  applyPerContainerImages,
  applyPerContainerNames,
  prepareCrossStackPass,
  routingGroupRecords,
  type RoutingGroupRecords,
  runCrossStackPostPass,
} from './per-container.js';

export { applyPerContainerNames };
import { readEnvOverridesFile } from './env-overrides.js';
import { applyHostPortOverrides } from '../../../local/ecs-task-runner/host-ports.js';
import {
  buildRunEcsTaskOptions,
  planTaskRoleCredentials,
  resolveTaskCredentialChannels,
} from './credentials.js';
import { buildRunTaskImageOverride, selectRunTaskImageOverride } from './image-override.js';
import { writeStderr } from '../../../utils/terminal-write.js';

export async function localRunTaskCommand(
  target: string,
  options: LocalRunTaskOptions
): Promise<void> {
  if (!options.detach && options.wait === false) {
    throw new Error('--no-wait applies only with --detach.');
  }
  if (options.waitTimeout !== undefined && (!options.detach || options.wait === false)) {
    throw new Error('--wait-timeout applies only with --detach, without --no-wait.');
  }
  if (!options.json) return runTask(target, options);
  reserveStdoutForPayload();
  if (!options.detach) throw new Error('Use --json with --detach to print the task ID.');
  // The image builder writes to stdout directly; redirect it so only the task ID reaches stdout.
  const original = Object.getOwnPropertyDescriptor(process.stdout, 'write');
  const write = process.stdout.write.bind(process.stdout);
  try {
    process.stdout.write = process.stderr.write.bind(process.stderr);
    await runTask(target, { ...options, interactiveOverrides: false }, (taskId, health) => {
      write(stringifyJsonLine({ taskId, ...(health && { health }) }) + '\n');
    });
  } finally {
    if (original) Object.defineProperty(process.stdout, 'write', original);
    else Reflect.deleteProperty(process.stdout, 'write');
  }
}

async function runTask(
  target: string,
  options: LocalRunTaskOptions,
  emitId?: (id: string, health?: HealthResult) => void
): Promise<void> {
  let engine: TaskEngine | undefined;
  const logger = getLogger();
  let identity: TaskIdentity | undefined;
  const announce = (task: TaskIdentity): void => {
    logger.info(
      safeMsg`Task ID: ${task.taskId}\nTo clean up, run: ${cdkdRemedy('cdkd local stop-task', task.taskId)}`
    );
  };
  if (options.verbose) logger.setLevel('debug');

  // SDK endpoint resolution is case-sensitive, so fold regions; capture the raw env region first
  // for the bootstrap-marker probe.
  const rawEnvRegion = process.env['AWS_REGION'] ?? process.env['AWS_DEFAULT_REGION'];
  if (rawEnvRegion !== undefined) options.rawEnvRegion = rawEnvRegion;
  foldRegionOption(options);
  // Fold `--stack-region` too (compared case-sensitively), capturing the raw spelling first for
  // the state-record match.
  if (options.stackRegion !== undefined) {
    options.rawStackRegion = options.stackRegion;
    options.stackRegion = canonicalizeRegion(options.stackRegion);
  }

  const state: EcsRunState = createEcsRunState();
  let removeSignalHandlers: (() => void) | undefined;
  let signalCount = 0;
  let firstSignal: ShutdownSignal | undefined;
  let detachedSuccessfully = false;
  let stateProvider: LocalStateProvider | undefined;
  let routingGroups: RoutingGroupRecords | undefined;
  let channels: Awaited<ReturnType<typeof resolveTaskCredentialChannels>> | undefined;
  // Teardown must await an in-flight resolution, or the credentials file written afterwards
  // outlives the run.
  let channelsInFlight: ReturnType<typeof resolveTaskCredentialChannels> | undefined;
  let credsHostPath: string | undefined;
  // `--keep-running` kept the containers, which still mount the file: hand it over, never remove it.
  let credsRetained = false;

  let cleanupPromise: Promise<void> | undefined;
  const cleanup = async (): Promise<void> => {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        const disposeCreds = async (): Promise<void> => {
          const settled = channels ?? (await channelsInFlight?.catch(() => undefined));
          if (!settled?.profileCredsFile) return;
          if (credsRetained) {
            settled.profileCredsFile.release();
            const hostPath = displayIdent(settled.profileCredsFile.hostPath);
            getLogger().info(
              identity
                ? `The mounted AWS credentials file stays at ${hostPath} until stop-task removes it.`
                : strandedProfileCredentialsNotice(settled.profileCredsFile.hostPath)!
            );
            return;
          }
          try {
            await settled.profileCredsFile.dispose();
            credsHostPath = undefined;
          } catch (err) {
            getLogger().debug(
              `Failed to remove profile credentials tmpdir ${settled.profileCredsFile.hostPath}: ${
                describeAwsFailure(err).detail
              }`
            );
          }
        };
        try {
          // Dispose credentials before the log drain, which a second ^C cuts short.
          await cleanupEcsRun(state, {
            keepRunning: options.keepRunning && !options.detach,
            retainTask: () => {
              if (!identity) {
                if (state.startedContainers?.length) {
                  credsRetained = true;
                  // Now, not at the dispose: a second ^C before it would remove the file at exit.
                  channels?.profileCredsFile?.release();
                  const notice = strandedWiringNotice(keepWiringTempDirs());
                  if (notice) getLogger().info(notice);
                }
                return true;
              }
              if (!state.startedContainers.length) return false;
              try {
                recordTaskKeepingWiring(identity, state, credsHostPath);
              } catch (err) {
                getLogger().error(
                  safeMsg`Cannot retain the task for debugging. Removing it now. ${describeAwsFailure(err).detail}`
                );
                process.exitCode ||= 1;
                return false;
              }
              credsRetained = true;
              channels?.profileCredsFile?.release();
              announce(identity);
              return true;
            },
            afterContainersStopped: disposeCreds,
          });
        } catch (err) {
          getLogger().debug(`cleanup failed: ${describeAwsFailure(err).detail}`);
        }
        await disposeCreds();
        // Flush before `process.exit`, which drops writes still queued on a pipe.
        await flushStdio();
      })();
    }
    await cleanupPromise;
  };

  try {
    if (typeof options.assumeTaskRole === 'string') {
      assertFlagRoleArn('--assume-task-role', options.assumeTaskRole);
    }
    if (options.ecrRoleArn !== undefined) {
      assertFlagRoleArn('--ecr-role-arn', options.ecrRoleArn);
    }
    checkEmulateRoleVia(options.emulateRoleVia, {
      roleFlag: '--assume-task-role',
      roleRequested: options.assumeTaskRole === true || typeof options.assumeTaskRole === 'string',
    });
    // Must precede `--role-arn` and every AWS client, so they all follow `--aws-emulator`.
    await activateLocalAwsAndRoleArn(options);
    await ensureDockerAvailable();
    if (options.detach || options.keepRunning) {
      // Launch may fall back to manual cleanup; stop must always verify the engine before touching
      // a recorded task.
      engine = await dockerEngine().catch(() => undefined);
      if (engine) {
        identity = newTaskIdentity(target, options.detach ? 'detach' : 'keep-running', engine.id);
        state.taskId = identity.taskId;
      } else if (options.json) {
        throw new Error(
          'A task ID requires a Docker engine ID. Use Docker or omit --json for manual cleanup.'
        );
      } else {
        logger.warn(
          'No Docker engine ID available. This task will not appear in list-tasks. Remove its containers, network and volumes manually.'
        );
      }
    }
    const checked = await assertEndpointSubnetFree();
    engine ??= checked;

    const appCmd = resolveApp(options.app);
    if (!appCmd) {
      throw new Error('No CDK app specified. Pass --app, set CDKD_APP, or add "app" to cdk.json.');
    }

    logger.info(synthesisStatusMessage(appCmd, 'Synthesizing CDK app...'));
    const synthesizer = localCommandSynthesizer();
    const context = parseContextOptions(options.context);
    const synthOpts: SynthesisOptions = {
      app: appCmd,
      output: options.output,
      ...(options.region && { region: options.region }),
      ...(options.profile && { profile: options.profile }),
      ...(Object.keys(context).length > 0 && { context }),
      ...(options.lookups !== undefined && { lookups: options.lookups }),
      ...(options.stateBucket && { stateBucket: options.stateBucket }),
      ...(options.profile && { macroExpandS3ClientOpts: { profile: options.profile } }),
      failedLookupsCheckedByCaller: true,
    };
    const { stacks, failedLookups } = await synthesizer.synthesize(synthOpts);

    const parsed = parseEcsTarget(target);
    const candidate = pickCandidateStack(parsed, target, stacks);
    refuseFailedLookups(candidate ? [candidate] : [], stacks, failedLookups);
    stateProvider = createLocalStateProvider(
      options,
      candidate?.stackName ?? '',
      await resolveCfnFallbackRegion(options, candidate?.region),
      getActiveWorkloadAwsWiring()?.mixed ? { workload: UNNAMED_WORKLOAD } : {}
    );

    const {
      context: imageContext,
      stateRecordRegion,
      accountLookup,
    } = await buildEcsImageResolutionContext(candidate, stateProvider, options, target);
    const task = resolveEcsTaskTarget(target, stacks, imageContext);
    applyHostPortOverrides(task, options.hostPort);
    routingGroups =
      candidate && imageContext && getActiveWorkloadAwsWiring()?.mixed
        ? routingGroupRecords(task, candidate, options)
        : undefined;
    await applyPerContainerImages(
      task,
      target,
      stacks,
      candidate,
      options,
      imageContext,
      accountLookup,
      routingGroups
    );
    // Register signal handlers before override selection: its prompt can wait on stdin, and a
    // signal must still run `cleanup`.
    const onShutdownSignal = (signal: ShutdownSignal): void => {
      signalCount += 1;
      if (signalCount >= 2) {
        // The credentials file needs no notice: its exit listener removes it, or names it.
        writeStderr(`${forceExitLead(signal, firstSignal)}; container cleanup skipped.\n`);
        process.exit(shutdownSignalExitCode(signal));
      }
      firstSignal = signal;
      logger.info('Stopping task...');
      void cleanup().then(() => process.exit(shutdownSignalExitCode(signal)));
    };
    removeSignalHandlers = onShutdownSignals(onShutdownSignal);

    const imageOverrideSelection = await selectRunTaskImageOverride({
      task,
      target,
      options,
      cwd: process.cwd(),
    });
    const taskStack =
      stacks.find((s) => s.stackName === task.stack.stackName && s.region === task.stack.region) ??
      task.stack;
    const taskNeeds = detectEcsImageResolutionNeeds(taskStack, task.taskDefinitionLogicalId);
    const crossStack =
      stateProvider && taskNeeds.needsCrossStackResolver
        ? prepareCrossStackPass(task, stateProvider, stateRecordRegion, options)
        : undefined;
    const routedApart = await applyPerContainerNames(
      task,
      target,
      stacks,
      candidate,
      options,
      imageContext,
      crossStack,
      routingGroups
    );
    logger.info(
      `Target: ${task.stack.stackName}/${task.taskDefinitionLogicalId} (family=${task.family}, containers=${task.containers.length})`
    );

    if (crossStack) {
      if (task.containers.some((c) => !routedApart.has(c.name))) {
        await runCrossStackPostPass(task, imageContext, crossStack, options, {
          except: routedApart,
        });
      }
    } else if (!stateProvider && taskNeeds.needsCrossStackResolver) {
      logger.warn(
        'Container Environment / Secrets / Command entries contain Fn::ImportValue / Fn::GetStackOutput intrinsics. ' +
          'Pass --from-state (cdkd-deployed) or --from-cfn-stack (cdk-deployed) to substitute them against deployed state.'
      );
    }
    assertEcsTaskCommandsResolved(task);

    const envOverrides = readEnvOverridesFile(options.envVars);
    const roleRequested =
      options.assumeTaskRole === true || typeof options.assumeTaskRole === 'string';
    const plan = planTaskRoleCredentials(task.containers, envOverrides, roleRequested);
    if (plan.ignoredInMixedMode) {
      logger.warn(
        '--assume-task-role has no effect in AWS Emulator mixed mode unless a container marks STS ' +
          'as an exception (AWS_ENDPOINT_URL_STS="real-aws"): calls to the emulator are re-signed ' +
          "with the emulator's keys, so the role is not assumed."
      );
    }
    let assumedCredentials: RunEcsTaskOptions['taskCredentials'];
    let emulatorTaskCredentials: RunEcsTaskOptions['taskCredentials'];
    let resolvedRoleArn: string | undefined;
    const assumes = plan.assumeInRealAws || plan.assumeInEmulator;
    const mixedRoleRefused =
      options.assumeTaskRole === true &&
      assumes &&
      plan.assumeInRealAws &&
      mixedModeActive() &&
      (task.taskRoleUnproven === true || task.taskRoleUnresolved !== undefined);
    if (mixedRoleRefused) {
      logger.warn(
        taskRoleNameIsLogicalIdWarning(
          task.taskRoleUnresolved?.logicalId ?? task.taskDefinitionLogicalId,
          !stateProvider
            ? 'mixed-mode-no-state-source'
            : taskRoleRecordIsEmulatorSide()
              ? 'mixed-mode-emulator-iam'
              : task.taskRoleUnresolved === undefined
                ? 'mixed-mode-unverified-expression'
                : 'mixed-mode-unverified'
        )
      );
    }
    if (options.assumeTaskRole === true && !task.taskRoleArn && assumes && !mixedRoleRefused) {
      throw new Error(
        `--assume-task-role passed without an ARN but the task definition has no resolvable TaskRoleArn. ` +
          `Either the task definition does not set TaskRoleArn, or it points at a resource cdkd cannot resolve to an IAM Role at synth time. ` +
          `Pass the ARN explicitly: --assume-task-role '<arn>'`
      );
    }
    const roleArnTemplate =
      options.assumeTaskRole === true
        ? task.taskRoleArn
        : typeof options.assumeTaskRole === 'string'
          ? options.assumeTaskRole
          : undefined;
    if (roleArnTemplate !== undefined && assumes && !mixedRoleRefused) {
      const realAws = plan.assumeInRealAws;
      if (options.assumeTaskRole === true && task.taskRoleUnresolved !== undefined) {
        const { logicalId, reason } = task.taskRoleUnresolved;
        logger.warn(
          taskRoleNameIsLogicalIdWarning(
            logicalId,
            !stateProvider ? 'no-state-source' : reason === 'no-state' ? 'state-not-read' : reason
          )
        );
      }
      resolvedRoleArn =
        options.assumeTaskRole === true
          ? await resolvePlaceholderAccount(roleArnTemplate, options, { realAws })
          : roleArnTemplate;
      const creds = await assumeTaskRole(
        resolvedRoleArn,
        options.region,
        { realAws },
        options.emulateRoleVia
      );
      if (realAws) assumedCredentials = creds;
      else emulatorTaskCredentials = creds;
    }

    // Teardown may already have run; resolving credentials now would write a file nothing removes.
    if (cleanupPromise || state.closing) return;
    channelsInFlight = resolveTaskCredentialChannels(options, assumedCredentials, {
      ...(identity && { taskId: identity.taskId }),
      onDirCreated: (hostPath) => {
        credsHostPath = hostPath;
      },
      onDirRemoved: () => {
        credsHostPath = undefined;
      },
      emulatorTaskCredentials,
      callerIdentityNeeded: (mixedRoleRefused
        ? planTaskRoleCredentials(task.containers, envOverrides, false)
        : plan
      ).callerIdentityNeeded,
    });
    channels = await channelsInFlight;

    const runOpts = buildRunEcsTaskOptions(options, channels, {
      ...(envOverrides !== undefined && { envOverrides }),
      ...(resolvedRoleArn !== undefined && { resolvedRoleArn }),
      ...(stateRecordRegion !== undefined && { stateRecordRegion }),
    });
    const hostGatewayExtraHosts = await resolveHostGatewayExtraHosts();
    if (hostGatewayExtraHosts.length > 0) runOpts.hostGatewayExtraHosts = hostGatewayExtraHosts;
    if (stateProvider) runOpts.stateSourceGiven = true;
    if (options.hostPort) runOpts.hostPortOverrides = options.hostPort;

    const imageOverrideResult = await buildRunTaskImageOverride(imageOverrideSelection);
    if (imageOverrideResult.imageOverrideByContainer) {
      runOpts.imageOverrideByContainer = imageOverrideResult.imageOverrideByContainer;
    }
    assertEcsTaskImagesResolvable(task, runOpts.imageOverrideByContainer);
    if (!imageOverrideResult.imageOverrideByContainer && imageOverrideResult.pinnedUncovered) {
      logger.warn(
        'Task definition image is pinned to a deployed registry; local source edits will not take ' +
          'effect. Pass --image-override <dockerfile> to rebuild it from local source.'
      );
    }

    // Keep no `await` between this check and the runner call, or a signal can slip in and
    // containers start after teardown.
    if (cleanupPromise || state.closing) return;
    let result: Awaited<ReturnType<typeof runEcsTask>>;
    try {
      result = await runEcsTask(task, runOpts, state);
    } catch (err) {
      if (state.closing) return;
      throw err;
    }

    if (options.detach) {
      // Without a task record, keep the wiring temp files: the running containers still mount
      // them.
      const strandedWiringDirs = identity ? [] : keepWiringTempDirs();
      if (identity)
        recordTaskKeepingWiring(identity, result.state, channels.profileCredsFile?.hostPath);
      detachedSuccessfully = true;
      channels.profileCredsFile?.release();
      if (identity) announce(identity);
      if (!identity) {
        if (channels.profileCredsFile)
          logger.info(strandedProfileCredentialsNotice(channels.profileCredsFile.hostPath)!);
        const wiringNotice = strandedWiringNotice(strandedWiringDirs);
        if (wiringNotice) logger.info(wiringNotice);
      }
      let health: HealthResult | undefined;
      if (options.wait !== false) {
        removeSignalHandlers?.();
        removeSignalHandlers = undefined;
        health = await waitForDetachedTask(task, result.state.startedContainers, {
          timeoutSeconds: options.waitTimeout ?? DEFAULT_WAIT_TIMEOUT_SECONDS,
          containerHost: options.containerHost,
          ...(identity && { stopCommand: cdkdRemedy('cdkd local stop-task', identity.taskId) }),
        });
      }
      if (identity) emitId?.(identity.taskId, health);
      logger.info('Task containers started in detached mode; cdkd is exiting.');
      logger.info(
        safeMsg`Use 'docker ps -a --filter network=${result.state.network?.networkName ?? '<network>'}' to inspect.`
      );
      const forwarderNotice = describeDetachedForwarders(result.state);
      if (forwarderNotice) logger.info(forwarderNotice);
      if (identity && channels.profileCredsFile) {
        logger.info(
          safeMsg`The mounted AWS credentials file stays at ${displayIdent(channels.profileCredsFile.hostPath)} until stop-task removes it.`
        );
      }
      signalCount = 99;
      await flushStdio();
      return;
    }

    if (result.essentialContainerName) {
      logger.info(
        `Essential container '${result.essentialContainerName}' exited with code ${result.exitCode}.`
      );
    }
    if (result.exitCode !== 0) {
      process.exitCode = result.exitCode;
    }
  } finally {
    try {
      if (stateProvider) stateProvider.dispose();
      routingGroups?.dispose();
      // Check `detachedSuccessfully`, not `options.detach`: a failed detach must still clean up,
      // including the credentials file.
      if (!detachedSuccessfully) await cleanup();
      // Remove signal handlers only after teardown, so a ^C during it does not hit Node's default
      // exit and skip cleanup.
      if (removeSignalHandlers) removeSignalHandlers();
    } finally {
      engine?.restore();
    }
  }
}

function forceExitLead(signal: ShutdownSignal, first: ShutdownSignal | undefined): string {
  const label = signal === 'SIGINT' ? '^C' : 'SIGTERM';
  return first !== undefined && first !== signal
    ? `Force-exit on a second signal (${label})`
    : `Force-exit on second ${label}`;
}

function strandedWiringNotice(dirs: readonly string[]): string | undefined {
  if (dirs.length === 0) return undefined;
  return safeMsg`The task containers mount files from ${dirs.map((d) => displayIdent(d)).join(', ')}; remove them after removing the containers.`;
}
