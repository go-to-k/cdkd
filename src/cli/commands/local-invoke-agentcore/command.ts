import { randomUUID } from 'node:crypto';
import {
  agentCoreTargetRuntimeId,
  resolveAgentCoreTargetWithImageContext,
} from './image-pseudo.js';
import { parseContextOptions } from '../../options.js';
import { getLogger, reserveStdoutForPayload } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { onShutdownSignals, shutdownSignalExitCode } from '../../../utils/shutdown-signals.js';
import { foldRegionOption } from '../../region-options.js';
import {
  activateLocalAwsAndRoleArn,
  profileCredentialsForWorkload,
} from '../../../local/local-aws-wiring.js';
import { assertFlagRoleArn, explicitRoleArnOrThrow } from '../../../utils/role-arn.js';
import { checkEmulateRoleVia } from '../../options/emulate-role-via.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { listTargets } from 'cdk-local';
import { resolveSingleTarget } from '../../../local/target-picker.js';
import { synthesisStatusMessage, type SynthesisOptions } from '../../../synthesis/synthesizer.js';
import { localCommandSynthesizer } from '../local-host-synthesizer.js';
import { refuseFailedLookups } from '../../../synthesis/failed-lookups.js';
import { resolveApp } from '../../config-loader.js';
import { readCdkPathOrUndefined } from '../../cdk-path.js';
import { createLocalStateProvider, resolveCfnFallbackRegion } from '../local-state-source.js';
import type { LocalStateProvider } from 'cdk-local';
import { getEmbedConfig } from 'cdk-local';
import { logMixedModeForWorkload } from 'cdk-local/internal';
import {
  AGENTCORE_A2A_PROTOCOL,
  AGENTCORE_AGUI_PROTOCOL,
  AGENTCORE_MCP_PROTOCOL,
  pickAgentCoreCandidateStack,
} from '../../../local/agentcore-resolver.js';
import { invokeAgentCore, waitForAgentCorePing } from '../../../local/agentcore-client.js';
import { mcpInvokeOnce, MCP_PATH } from '../../../local/agentcore-mcp-client.js';
import { a2aInvokeOnce, A2A_PATH } from '../../../local/agentcore-a2a-client.js';
import { invokeAgentCoreWs } from '../../../local/agentcore-ws-client.js';
import {
  runAgentCoreWatchLoop,
  softReloadAgentContainer,
} from '../../../local/invoke-agentcore-watch-loop.js';
import {
  ensureDockerAvailable,
  flushStdio,
  killAndDrainContainerLogs,
  removeContainer,
  type ContainerLogStream,
} from '../../../local/docker-runner.js';
import { singleFlight } from '../../../utils/single-flight.js';
import { resolveProfileCredentials } from '../local-start-api.js';
import {
  writeProfileCredentialsFile,
  type ProfileCredentialsFile,
} from '../local-profile-credentials-file.js';
import {
  isAgentCoreWatchEligible,
  type ContainerStartGuard,
  containerStartWait,
  settlesWithin,
  watchInterruptedError,
  bootAgentCoreContainer,
  rebuildAgentCoreContainer,
} from './container.js';
import { readEvent, readStdinLines, wrapWsOnMessage } from './event-input.js';
import { buildAgentCoreImageContext } from './image.js';
import {
  emitResult,
  emitWsResult,
  buildMcpRequest,
  emitMcpResult,
  buildA2aRequest,
  emitA2aResult,
} from './output.js';
import { resolveInboundAuthorization, buildSigV4HeadersIfRequested } from './sigv4.js';
import type { LocalInvokeAgentCoreOptions } from './types.js';

export async function localInvokeAgentCoreCommand(
  target: string | undefined,
  options: LocalInvokeAgentCoreOptions
): Promise<void> {
  const logger = getLogger();
  if (options.verbose) logger.setLevel('debug');

  // stdout is the agent's response: reserve it unconditionally, at command entry.
  reserveStdoutForPayload();

  // This folds only --region and the AWS region env vars; every region fallback chain must
  // canonicalize its own result.
  foldRegionOption(options);
  // Capture the raw spelling first: the state-record match honors an exactly-spelled region.
  if (options.stackRegion !== undefined) {
    options.rawStackRegion = options.stackRegion;
    options.stackRegion = canonicalizeRegion(options.stackRegion);
  }

  let containerId: string | undefined;
  let logStream: ContainerLogStream | undefined;
  let removeSignalHandlers: (() => void) | undefined;
  let profileCredsFile: ProfileCredentialsFile | undefined;
  let stateProvider: LocalStateProvider | undefined;

  let drainInFlight: Promise<void> | undefined;
  let closing = false;
  /**
   * cleanup() awaits this, else its process.exit leaves behind the container an in-flight `docker
   * run` is starting.
   */
  let startInFlight: Promise<void> | undefined;
  let startPending = false;
  let startName: string | undefined;
  const startGuard: ContainerStartGuard = {
    closing: () => closing,
    starting: (start, containerName) => {
      startPending = true;
      startName = containerName;
      // Must never reject: that ends cleanup() before it disposes the credentials file and flushes
      // stdio.
      startInFlight = start.then(
        () => undefined,
        () => undefined
      );
      void startInFlight.then(() => {
        startPending = false;
      });
    },
  };
  const drainLogs = (): Promise<void> => {
    if (!drainInFlight) {
      const stream = logStream;
      logStream = undefined;
      drainInFlight = killAndDrainContainerLogs(containerId, stream)
        .catch((err: unknown) => {
          getLogger().debug(safeMsg`container log drain failed: ${describeAwsFailure(err).detail}`);
        })
        .finally(() => {
          drainInFlight = undefined;
        });
    }
    return drainInFlight;
  };

  const teardownForRebuild = async (): Promise<void> => {
    await drainLogs();
    if (containerId) {
      await removeContainer(containerId);
      containerId = undefined;
    }
    if (closing) throw watchInterruptedError('not starting a new container');
  };

  const cleanup = singleFlight(
    async (): Promise<void> => {
      closing = true;
      if (stateProvider) {
        try {
          stateProvider.dispose();
        } catch (err) {
          getLogger().debug(`state provider dispose failed: ${describeAwsFailure(err).detail}`);
        }
      }
      if (startPending) {
        getLogger().info('Waiting for the in-flight docker run so its container can be removed...');
      }
      // Bounded: `docker run` has no timeout, and a hung daemon must not stop ^C from exiting.
      if (startInFlight && !(await settlesWithin(startInFlight, containerStartWait.ms))) {
        const secs = containerStartWait.ms / 1000;
        if (startName) {
          await settlesWithin(removeContainer(startName), containerStartWait.ms);
          getLogger().warn(
            safeMsg`The in-flight docker run did not finish within ${secs}s; removed '${startName}' if it existed, but a docker run that completes later can still start it -- run 'docker rm -f ${startName}' if it appears.`
          );
        } else {
          getLogger().warn(safeMsg`The in-flight docker run did not finish within ${secs}s.`);
        }
      }
      await drainLogs();
      if (containerId) {
        try {
          await removeContainer(containerId);
        } catch (err) {
          getLogger().debug(
            `removeContainer(${containerId}) failed: ${describeAwsFailure(err).detail}`
          );
        }
      }
      if (profileCredsFile) {
        try {
          await profileCredsFile.dispose();
        } catch (err) {
          getLogger().debug(
            `Failed to remove profile credentials tmpdir ${profileCredsFile.hostPath}: ${
              describeAwsFailure(err).detail
            }`
          );
        }
      }
      // Flush: process.exit drops writes still queued on a pipe, including the drained container
      // logs.
      await flushStdio();
    },
    (err) => {
      getLogger().debug(`cleanup failed: ${describeAwsFailure(err).detail}`);
    }
  );

  try {
    if (typeof options.assumeRole === 'string') {
      explicitRoleArnOrThrow(
        '--assume-role',
        options.assumeRole,
        (message) => new CdkdError(message, 'LOCAL_INVOKE_AGENTCORE_ASSUME_ROLE_INVALID')
      );
    }
    if (options.ecrRoleArn !== undefined) {
      assertFlagRoleArn(
        '--ecr-role-arn',
        options.ecrRoleArn,
        (message) => new CdkdError(message, 'LOCAL_INVOKE_AGENTCORE_ECR_ROLE_ARN_INVALID')
      );
    }
    checkEmulateRoleVia(options.emulateRoleVia, {
      roleFlag: '--assume-role',
      roleRequested: options.assumeRole === true || typeof options.assumeRole === 'string',
    });
    // Must precede --role-arn and every AWS client, so they follow --aws-emulator.
    await activateLocalAwsAndRoleArn({ ...options, singleWorkload: true });
    await ensureDockerAvailable();

    const profileCredentials = await profileCredentialsForWorkload(
      options.profile,
      resolveProfileCredentials
    );
    // cdkd-local-env-identity: `--profile`, resolved by
    // `resolveProfileCredentials` through
    // `awsClientDefaults({ ignoreAssumedRole: true })` — the caller's own chain,
    // never the `--role-arn` role. The same identity the env-var overlay writes;
    // the mounted file is the additive channel for `fromIni({ profile })`.
    if (options.profile && profileCredentials) {
      profileCredsFile = await writeProfileCredentialsFile(options.profile, profileCredentials);
    }

    const appCmd = resolveApp(options.app);
    if (!appCmd) {
      throw new CdkdError(
        `No CDK app specified. Pass --app, set ${getEmbedConfig().envPrefix}_APP, or add "app" to cdk.json.`,
        'LOCAL_INVOKE_AGENTCORE_NO_APP'
      );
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
      failedLookupsCheckedByCaller: true,
    };
    const { stacks, assemblyDir, failedLookups } = await synthesizer.synthesize(synthOpts);

    const resolvedTarget = await resolveSingleTarget(target, {
      entries: listTargets(stacks).agentCoreRuntimes,
      message: 'Select an AgentCore Runtime to invoke',
      noun: 'AgentCore Runtimes',
      onMissing: () =>
        new CdkdError(
          `${getEmbedConfig().cliName} invoke-agentcore requires a <target> (an AgentCore Runtime display path or logical ID). ` +
            `Run \`${getEmbedConfig().cliName} list\` to see them, or run it in a TTY to pick interactively.`,
          'LOCAL_INVOKE_AGENTCORE_TARGET_REQUIRED'
        ),
    });

    const candidate = pickAgentCoreCandidateStack(resolvedTarget, stacks);
    // Check before any state read, so an expired credential does not hide the lookup failure.
    refuseFailedLookups(candidate ? [candidate] : [], stacks, failedLookups);
    stateProvider = createLocalStateProvider(
      options,
      candidate?.stackName ?? '',
      await resolveCfnFallbackRegion(options, candidate?.region),
      { workload: agentCoreTargetWorkload(resolvedTarget, stacks) }
    );
    const { context: imageContext, loaded: loadedState } =
      stateProvider && candidate
        ? await buildAgentCoreImageContext(
            candidate,
            stateProvider,
            options,
            agentCoreTargetRuntimeId(resolvedTarget, stacks)
          )
        : { context: undefined, loaded: undefined };

    const resolved = resolveAgentCoreTargetWithImageContext(resolvedTarget, stacks, imageContext);
    logger.info(`Target: ${resolved.stack.stackName}/${resolved.logicalId} (${resolved.protocol})`);
    logMixedModeForWorkload(
      { logicalId: resolved.logicalId, cdkPath: readCdkPathOrUndefined(resolved.resource) },
      `AgentCore runtime ${resolved.stack.stackName}/${resolved.logicalId}`
    );
    const isMcp = resolved.protocol === AGENTCORE_MCP_PROTOCOL;
    const isA2a = resolved.protocol === AGENTCORE_A2A_PROTOCOL;
    const isAgui = resolved.protocol === AGENTCORE_AGUI_PROTOCOL;
    if (isAgui) {
      logger.info(
        'AGUI runtime: routing through the HTTP /invocations + /ws path (AG-UI wire is SSE / WebSocket on port 8080).'
      );
    }
    if ((isMcp || isA2a) && options.ws) {
      logger.warn(
        `--ws applies only to the HTTP / AGUI protocols; ignoring it for this ${resolved.protocol} runtime.`
      );
    }
    if (options.sigv4 && (isMcp || isA2a || options.ws)) {
      logger.warn(
        '--sigv4 signs the HTTP /invocations request only; ignoring it for the ' +
          (isMcp ? 'MCP' : isA2a ? 'A2A' : '/ws WebSocket') +
          ' path.'
      );
    }

    const sessionId = options.sessionId ?? randomUUID();
    const event = await readEvent(options);
    const mcpRequest = isMcp ? buildMcpRequest(event) : undefined;
    const a2aRequest = isA2a ? buildA2aRequest(event) : undefined;

    let authorization: string | undefined;
    if (isMcp || isA2a) {
      if (resolved.jwtAuthorizer || options.bearerToken) {
        const pathLabel = isMcp ? MCP_PATH : A2A_PATH;
        logger.info(
          `${resolved.protocol} runtime: invoking the local container's ${pathLabel} directly (vanilla ${resolved.protocol}). ` +
            `An inbound JWT / --bearer-token is an AgentCore managed-plane concern and is not applied locally.`
        );
      }
    } else {
      authorization = await resolveInboundAuthorization(resolved, options);
    }

    const watchEligible = isAgentCoreWatchEligible(resolved.protocol);
    const watchActive = options.watch === true && watchEligible;
    if (options.watch === true && !watchEligible) {
      logger.warn(
        `--watch is supported only on the HTTP / AGUI protocols; ` +
          `ignoring it for this ${resolved.protocol} runtime (its single shot runs once and exits).`
      );
    }

    const containerHost = options.containerHost;

    const boot = await bootAgentCoreContainer({
      resolved,
      options,
      assemblyDir,
      profileCredentials,
      profileCredsFile,
      stateProvider,
      loadedState,
      imageContext,
      isMcp,
      isA2a,
    });
    containerId = boot.containerId;
    const hostPort = boot.hostPort;
    logStream = boot.logStream;

    removeSignalHandlers = onShutdownSignals((signal) => {
      void cleanup().then(() => process.exit(shutdownSignalExitCode(signal)));
    });

    if (isMcp && mcpRequest) {
      logger.info(`MCP request: ${mcpRequest.method}`);
      const mcp = await mcpInvokeOnce(containerHost, hostPort, mcpRequest, {
        requestTimeoutMs: options.timeout,
      });
      // Drain before emitting, so container log lines reach stderr before the result reaches
      // stdout.
      await drainLogs();
      emitMcpResult(mcp);
    } else if (isA2a && a2aRequest) {
      logger.info(`A2A request: ${a2aRequest.method}`);
      const a2a = await a2aInvokeOnce(containerHost, hostPort, a2aRequest, {
        requestTimeoutMs: options.timeout,
      });
      await drainLogs();
      emitA2aResult(a2a);
    } else if (options.ws) {
      const interactive = process.stdin.isTTY === true;
      // The prompt goes to stdout (the payload stream), so require a TTY on stdout as well as
      // stdin.
      const promptOnStdout = interactive && process.stdout.isTTY === true;
      if (watchActive) {
        await runAgentCoreWatchLoop({
          containerHost,
          hostPort,
          options,
          resolvedTarget,
          resolved,
          synthesizer,
          synthOpts,
          stacks,
          invokeOnce: async ({ hostPort: port, abortSignal, firstIteration }) => {
            const frameSource = interactive ? readStdinLines() : undefined;
            logger.info(
              firstIteration
                ? interactive
                  ? 'Opening the agent /ws WebSocket (interactive — stdin lines = follow-up frames; Ctrl-D to end)...'
                  : 'Opening the agent /ws WebSocket and streaming frames...'
                : interactive
                  ? 'Re-opening the agent /ws WebSocket (interactive) against the rebuilt container...'
                  : 'Re-opening the agent /ws WebSocket against the rebuilt container...'
            );
            const wsResult = await invokeAgentCoreWs(containerHost, port, event, {
              sessionId,
              timeoutMs: options.timeout,
              onMessage: wrapWsOnMessage((text) => process.stdout.write(text), promptOnStdout),
              abortSignal,
              ...(authorization && { authorization }),
              ...(frameSource && { frameSource }),
            });
            // No drain here: the container serves the next iteration. The delay lets its log lines
            // land before the result.
            await new Promise((r) => setTimeout(r, 250));
            emitWsResult(wsResult);
            return { pendingReload: abortSignal.aborted };
          },
          rebuild: async () => {
            const result = await rebuildAgentCoreContainer({
              cleanupBefore: teardownForRebuild,
              startGuard,
              resolvedTarget,
              options,
              synthesizer,
              synthOpts,
              profileCredentials,
              profileCredsFile,
              stateProvider,
              isMcp,
              isA2a,
            });
            containerId = result.containerId;
            logStream = result.logStream;
            return {
              containerId: result.containerId,
              hostPort: result.hostPort,
              stacks: result.stacks,
            };
          },
          softReload: async (newSourceDir) => {
            if (!containerId) {
              throw new CdkdError(
                'softReload: no live container to docker cp / docker restart into.',
                'LOCAL_INVOKE_AGENTCORE_WATCH_NO_CONTAINER'
              );
            }
            await softReloadAgentContainer(containerId, newSourceDir);
            const { stacks: newStacks, failedLookups: newFailed } =
              await synthesizer.synthesize(synthOpts);
            refuseFailedLookups(
              newStacks.filter((st) => st.stackName === resolved.stack.stackName),
              newStacks,
              newFailed
            );
            return { stacks: newStacks };
          },
        });
      } else {
        await waitForAgentCorePing(containerHost, hostPort);
        const frameSource = interactive ? readStdinLines() : undefined;
        logger.info(
          interactive
            ? 'Opening the agent /ws WebSocket (interactive — stdin lines = follow-up frames; Ctrl-D to end)...'
            : 'Opening the agent /ws WebSocket and streaming frames...'
        );
        const wsResult = await invokeAgentCoreWs(containerHost, hostPort, event, {
          sessionId,
          timeoutMs: options.timeout,
          onMessage: wrapWsOnMessage((text) => process.stdout.write(text), promptOnStdout),
          ...(authorization && { authorization }),
          ...(frameSource && { frameSource }),
        });
        await drainLogs();
        emitWsResult(wsResult);
      }
    } else if (watchActive) {
      await runAgentCoreWatchLoop({
        containerHost,
        hostPort,
        options,
        resolvedTarget,
        resolved,
        synthesizer,
        synthOpts,
        stacks,
        invokeOnce: async ({ hostPort: port, abortSignal }) => {
          const additionalHeaders = await buildSigV4HeadersIfRequested(
            options,
            resolved,
            loadedState,
            containerHost,
            port,
            event,
            sessionId
          );
          const result = await invokeAgentCore(containerHost, port, event, {
            sessionId,
            timeoutMs: options.timeout,
            onChunk: (text) => process.stdout.write(text),
            ...(authorization && { authorization }),
            ...(additionalHeaders && { additionalHeaders }),
          });
          await new Promise((r) => setTimeout(r, 250));
          emitResult(result);
          return { pendingReload: abortSignal.aborted };
        },
        rebuild: async () => {
          const result = await rebuildAgentCoreContainer({
            cleanupBefore: teardownForRebuild,
            startGuard,
            resolvedTarget,
            options,
            synthesizer,
            synthOpts,
            profileCredentials,
            profileCredsFile,
            stateProvider,
            isMcp,
            isA2a,
          });
          containerId = result.containerId;
          logStream = result.logStream;
          return {
            containerId: result.containerId,
            hostPort: result.hostPort,
            stacks: result.stacks,
          };
        },
        softReload: async (newSourceDir) => {
          if (!containerId) {
            throw new CdkdError(
              'softReload: no live container to docker cp / docker restart into.',
              'LOCAL_INVOKE_AGENTCORE_WATCH_NO_CONTAINER'
            );
          }
          await softReloadAgentContainer(containerId, newSourceDir);
          const { stacks: newStacks, failedLookups: newFailed } =
            await synthesizer.synthesize(synthOpts);
          refuseFailedLookups(
            newStacks.filter((st) => st.stackName === resolved.stack.stackName),
            newStacks,
            newFailed
          );
          return { stacks: newStacks };
        },
      });
    } else {
      await waitForAgentCorePing(containerHost, hostPort);

      const additionalHeaders = await buildSigV4HeadersIfRequested(
        options,
        resolved,
        loadedState,
        containerHost,
        hostPort,
        event,
        sessionId
      );

      const result = await invokeAgentCore(containerHost, hostPort, event, {
        sessionId,
        timeoutMs: options.timeout,
        onChunk: (text) => process.stdout.write(text),
        ...(authorization && { authorization }),
        ...(additionalHeaders && { additionalHeaders }),
      });

      await drainLogs();
      emitResult(result);
    }
  } finally {
    // Remove the handlers only after cleanup: a ^C during the drain must not take Node's default
    // exit.
    await cleanup();
    if (removeSignalHandlers) removeSignalHandlers();
  }
}

export function agentCoreTargetWorkload(
  target: string,
  allStacks: readonly Parameters<typeof listTargets>[0][number][]
): { logicalId: string; cdkPath: string | undefined } | undefined {
  const candidate = pickAgentCoreCandidateStack(target, [...allStacks]);
  const stacks = candidate ? [candidate] : allStacks;
  const hits = listTargets([...stacks]).agentCoreRuntimes.filter(
    (e) => e.qualifiedId === target || e.displayPath === target || e.logicalId === target
  );
  if (hits.length !== 1) return undefined;
  const hit = hits[0]!;
  const resource = stacks.find((s) => s.stackName === hit.stackName)?.template.Resources?.[
    hit.logicalId
  ];
  const path = (resource?.Metadata as Record<string, unknown> | undefined)?.['aws:cdk:path'];
  return { logicalId: hit.logicalId, cdkPath: typeof path === 'string' ? path : undefined };
}
