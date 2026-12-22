import { rmSync } from 'node:fs';
import { pasteableCommand, proseQuoted } from '../../../utils/pasteable-command.js';
import { createWatchPredicates, resolveWatchConfig, UNNAMED_WORKLOAD } from 'cdk-local/internal';
import { parseContextOptions, normalizeStartApiAssumeRole } from '../../options.js';
import { getLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  activateLocalAwsAndRoleArn,
  profileCredentialsForWorkload,
} from '../../../local/local-aws-wiring.js';
import { explicitRoleArnOrThrow } from '../../../utils/role-arn.js';
import { checkEmulateRoleVia } from '../../options/emulate-role-via.js';
import { synthesisStatusMessage, type SynthesisOptions } from '../../../synthesis/synthesizer.js';
import { localCommandSynthesizer } from '../local-host-synthesizer.js';
import { refuseFailedLookups } from '../../../synthesis/failed-lookups.js';
import { resolveApp } from '../../config-loader.js';
import { isCfnFlagPresent } from '../local-state-source.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { namedEnvAwsRegion } from '../../../utils/emulator-default-region.js';
import { foldRegionOption } from '../../region-options.js';
import { resolveRuntimeImage } from '../../../local/runtime-image.js';
import { ensureDockerAvailable, pullImage } from '../../../local/docker-runner.js';
import { discoverRoutes } from '../../../local/route-discovery.js';
import { discoverWebSocketApis } from '../../../local/websocket-route-discovery.js';
import {
  createContainerPool,
  type ContainerSpec,
  type ContainerPool,
} from '../../../local/container-pool.js';
import {
  availableApiIdentifiers,
  filterRoutesByApiIdentifier,
} from '../../../local/api-server-grouping.js';
import { describeStack } from '../../stack-matcher.js';
import { createFileWatcher, type FileWatcher } from '../../../local/file-watcher.js';
import {
  attachAuthorizers,
  resolveJwtAuthorizerIntrinsics,
  warnUnenforcedRouteAuthSettings,
} from '../../../local/authorizer-resolver.js';
import { derivePseudoParametersFromRegion } from '../../../local/intrinsic-image.js';
import type { AuthorizerCache } from '../../../local/authorizer-cache.js';
import { createJwksCache } from '../../../local/cognito-jwt.js';
import { defaultCredentialsLoader, type CredentialsLoader } from '../../../local/sigv4-verify.js';
import { singleFlight } from '../../../utils/single-flight.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  writeProfileCredentialsFile,
  type ProfileCredentialsFile,
} from '../local-profile-credentials-file.js';
import { formatAuthority } from '../../../utils/url-authority.js';
import type { LocalStartApiOptions, NextStateMaterial } from './types.js';
import { bootServers } from './boot-servers.js';
import {
  targetStackHint,
  pickTargetStacks,
  fromCfnStackForRedundancyTip,
  tryEmitFromCfnRedundancyTipOnce,
  installFatalShutdownHandlers,
} from './targets.js';
import { assertServedLogicalIdsUnambiguous } from './served-lambdas.js';
import { prewarmJwks, warnVpcConfigLambdas, warnIamRoutes } from './startup-warnings.js';
import { dynamicReferenceSpecOptions } from './assume-role.js';
import { buildContainerSpec } from './container-spec.js';
import { readEnvOverridesFile } from './env.js';
import { resolveProfileCredentials, forceExitShutdownWarning } from './credentials.js';
import {
  attachStageContextPerStack,
  buildCorsConfigByStack,
  buildServedLambdaSpecs,
  printPerServerRouteTables,
  warnUnsupportedRoutes,
  warnSsrfRiskyIntegrations,
} from './servers.js';
import { onShutdownSignals, shutdownSignalExitCode } from '../../../utils/shutdown-signals.js';
import { reloadAllServers } from './reload.js';
import { loadStateForRoutedStacks, stateBundleKey, type StackStateBundle } from './state.js';
import { parseDebugPort, parsePerLambdaConcurrency } from './flags.js';

/** Test fixtures grep this prefix and parse the port; IPv6 hosts must be bracketed. */
export function formatServerListeningBanner(
  scheme: string,
  host: string,
  port: number,
  pathSuffix: string,
  label: string
): string {
  return `Server listening on ${scheme}://${formatAuthority(host, port)}${pathSuffix}  (${label})\n`;
}

export async function localStartApiCommand(
  target: string | undefined,
  options: LocalStartApiOptions
): Promise<void> {
  const logger = getLogger();
  if (options.verbose) {
    logger.setLevel('debug');
  }
  // AWS SDK endpoint resolution is case-sensitive: fold the region flag and env vars here, before
  // any client.
  foldRegionOption(options);
  if (options.stackRegion !== undefined) {
    options.rawStackRegion = options.stackRegion;
    options.stackRegion = canonicalizeRegion(options.stackRegion);
  }

  let apiFilter: string | undefined = target;
  if (options.api !== undefined) {
    if (target !== undefined) {
      throw new Error(
        `Cannot specify both positional target ('${target}') and --api flag ('${options.api}'). ` +
          `Use one or the other. The positional form is preferred — '--api' is a deprecated alias.`
      );
    }
    logger.warn(
      safeMsg`[deprecated] --api '<id>' will be removed in a future major release. Use the positional argument instead: ${proseQuoted(pasteableCommand('cdkd local start-api', [{ hole: 'id' }]).command)}.`
    );
    apiFilter = options.api;
  }

  if (options.layerRoleArn !== undefined) {
    explicitRoleArnOrThrow('--layer-role-arn', options.layerRoleArn);
  }
  checkEmulateRoleVia(options.emulateRoleVia, {
    roleFlag: '--assume-role or --assume-role-auto',
    roleRequested: options.assumeRole !== undefined || options.assumeRoleAuto === true,
  });
  // Must run before `--role-arn` and every AWS client: `--aws-emulator` redirects them all.
  await activateLocalAwsAndRoleArn(options);

  const normalizedAssumeRole = normalizeStartApiAssumeRole(
    options.assumeRole,
    options.assumeRoleAuto ?? false
  );
  if (normalizedAssumeRole === undefined) {
    delete options.assumeRole;
  } else {
    options.assumeRole = normalizedAssumeRole;
  }

  await ensureDockerAvailable();

  const appCmd = resolveApp(options.app);
  if (!appCmd) {
    throw new Error('No CDK app specified. Pass --app, set CDKD_APP, or add "app" to cdk.json.');
  }

  const overrides = readEnvOverridesFile(options.envVars);
  const debugPortBase = options.debugPortBase ? parseDebugPort(options.debugPortBase) : undefined;
  const perLambdaConcurrency = parsePerLambdaConcurrency(options.perLambdaConcurrency);
  const inlineTmpDirs = new Set<string>();
  const layerTmpDirs = new Set<string>();
  let profileCredsFile: ProfileCredentialsFile | undefined;
  // Set as soon as the tmpdir exists, so a force-exit mid-write can name it; cleared only when a
  // failed write removed the dir, not on a normal dispose.
  let credsHostPath: string | undefined;
  // One authorizer cache per stack: cdk-local keys verdicts by bare logical id, so sharing leaks
  // Allows across stacks.
  const authorizerCaches = new Map<string, AuthorizerCache>();
  const jwksCache = createJwksCache();
  const jwksWarnedAt = new Map<string, number>();
  let sigV4CredentialsLoader: CredentialsLoader | undefined;
  const sigV4WarnedForeignIds = new Set<string>();
  const fromCfnTipEmitted: { value: boolean } = { value: false };

  const jwtIntrinsicWarned = new Set<string>();
  const synthesizeAndBuild = async (): Promise<NextStateMaterial> => {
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

    const cfnStackFallback =
      typeof options.fromCfnStack === 'string' ? options.fromCfnStack : undefined;
    const targetStackPrefix = targetStackHint(target, stacks);
    const targetStacks = pickTargetStacks(
      stacks,
      options.stack,
      cfnStackFallback,
      targetStackPrefix
    );
    if (targetStacks.length === 0) {
      throw new Error(
        "No stacks matched. Pass --stack '<name>' (or --from-cfn-stack '<name>') or run from a single-stack app."
      );
    }
    refuseFailedLookups(targetStacks, stacks, failedLookups);

    const routedStackNames = targetStacks.map((s) => s.stackName);
    tryEmitFromCfnRedundancyTipOnce(
      fromCfnStackForRedundancyTip(options.fromCfnStack),
      routedStackNames,
      fromCfnTipEmitted,
      (routedStackName) => {
        logger.info(
          `tip: --from-cfn-stack value matches the routed stack name (${routedStackName}); you can omit the value: \`cdkd local start-api ... --from-cfn-stack\` (bare flag) resolves to the same value.`
        );
      }
    );

    const routes = discoverRoutes(targetStacks);
    const wsDiscovery = discoverWebSocketApis(targetStacks);
    if (wsDiscovery.errors.length > 0) {
      for (const e of wsDiscovery.errors) {
        logger.warn(`WebSocket discovery: ${e}`);
      }
    }
    const webSocketApis = wsDiscovery.apis;
    if (routes.length === 0 && webSocketApis.length === 0) {
      throw new Error(
        'No supported API routes were discovered. cdkd local start-api supports AWS::ApiGateway::* (REST v1), AWS::ApiGatewayV2::* (HTTP + WebSocket), and AWS::Lambda::Url (Function URL) with AWS_PROXY integrations only.'
      );
    }

    const missingApis = attachStageContextPerStack(targetStacks, routes, options.stage);
    for (const apiId of missingApis) {
      logger.warn(
        `--stage '${options.stage}' did not match any Stage on API '${apiId}'; routes on that API will get stageVariables: null.`
      );
    }

    let routesWithAuth = attachAuthorizers(targetStacks, routes);

    if (apiFilter !== undefined) {
      const isBareId = !apiFilter.includes(':') && !apiFilter.includes('/');
      if (isBareId && targetStacks.length > 1) {
        throw new Error(
          `Multiple stacks in app, target '${apiFilter}' is missing a stack prefix. ` +
            `Use 'StackName:${apiFilter}' or 'StackName/${apiFilter}' (Construct path form). ` +
            `Available stacks: ${targetStacks.map(describeStack).join(', ')}.`
        );
      }
      const filtered = filterRoutesByApiIdentifier(routesWithAuth, apiFilter);
      if (filtered.length === 0) {
        const available = availableApiIdentifiers(routesWithAuth).join(', ') || '(none)';
        throw new Error(
          `Target '${apiFilter}' did not match any discovered API. Available identifiers: ${available}.`
        );
      }
      routesWithAuth = filtered;
    }

    assertServedLogicalIdsUnambiguous(targetStacks, routes, routesWithAuth, webSocketApis, {
      ...(options.assumeRole !== undefined && { assumeRole: options.assumeRole }),
      ...(overrides !== undefined && { overrides }),
    });

    const corsConfigByStack = buildCorsConfigByStack(targetStacks);

    const stateSourceActive = options.fromState || isCfnFlagPresent(options);
    const servedRoutes = routesWithAuth.map((r) => r.route);
    const stateByStack = stateSourceActive
      ? await loadStateForRoutedStacks(
          targetStacks,
          servedRoutes,
          routesWithAuth,
          options,
          webSocketApis,
          overrides
        )
      : new Map<string, StackStateBundle>();
    routesWithAuth = resolveJwtAuthorizerIntrinsics(
      routesWithAuth,
      (stackName) => {
        const bundle = stateByStack.get(stateBundleKey(stackName, UNNAMED_WORKLOAD));
        if (!bundle) return undefined;
        const pseudoParameters =
          bundle.pseudoParameters ?? derivePseudoParametersFromRegion(bundle.region);
        return {
          resources: bundle.state.resources,
          ...(pseudoParameters && { pseudoParameters }),
        };
      },
      jwtIntrinsicWarned
    );
    warnUnenforcedRouteAuthSettings(targetStacks, routesWithAuth, jwtIntrinsicWarned);

    const profileCredentials = await profileCredentialsForWorkload(
      options.profile,
      resolveProfileCredentials
    );

    // Written only on the first build: a `--watch` reload does not rewrite the file, so expired
    // SSO credentials in it need a restart.
    // cdkd-local-env-identity: `--profile`, resolved by
    // `resolveProfileCredentials` through
    // `awsClientDefaults({ ignoreAssumedRole: true })` — the caller's own chain,
    // never the `--role-arn` role. The same identity the env-var overlay writes;
    // the mounted file is the additive channel for `fromIni({ profile })`.
    if (options.profile && profileCredentials && !profileCredsFile) {
      profileCredsFile = await writeProfileCredentialsFile(options.profile, profileCredentials, {
        onDirCreated: (hostPath) => {
          credsHostPath = hostPath;
        },
        onDirRemoved: () => {
          credsHostPath = undefined;
        },
      });
    }

    const specs = await buildServedLambdaSpecs(
      targetStacks,
      servedRoutes,
      routesWithAuth,
      webSocketApis,
      ({ logicalId, stacks, index }) =>
        buildContainerSpec({
          logicalId,
          stacks,
          overrides,
          assumeRole: options.assumeRole,
          containerHost: options.containerHost,
          ...(debugPortBase !== undefined && { debugPort: debugPortBase + index }),
          stsRegion: canonicalizeRegion(
            options.region ?? namedEnvAwsRegion() ?? process.env['AWS_DEFAULT_REGION']
          ),
          inlineTmpDirs,
          layerTmpDirs,
          stateByStack,
          stateSourceActive,
          skipPull: options.pull === false,
          ...(options.layerRoleArn !== undefined && { layerRoleArn: options.layerRoleArn }),
          ...(options.emulateRoleVia !== undefined && { emulateRoleVia: options.emulateRoleVia }),
          ...(profileCredentials && { profileCredentials }),
          ...(profileCredsFile && { profileCredsFile }),
          ...dynamicReferenceSpecOptions(options),
        })
    );

    const distinctImages = new Set<string>();
    for (const spec of specs.values()) {
      if (spec.kind === 'zip') {
        distinctImages.add(resolveRuntimeImage(spec.lambda.runtime));
      }
    }
    for (const image of distinctImages) {
      await pullImage(image, options.pull === false);
    }

    return {
      routes: routesWithAuth,
      specs,
      corsConfigByStack,
      webSocketApis,
      stacks: targetStacks,
    };
  };

  const buildPool = (specs: Map<string, ContainerSpec>): ContainerPool => {
    const pool = createContainerPool(specs, {
      perLambdaConcurrency,
      skipPull: options.pull === false,
    });
    Object.defineProperty(pool, '__cdkdSpecs', {
      value: specs,
      enumerable: false,
      configurable: true,
    });
    return pool;
  };

  const initialMaterial = await synthesizeAndBuild();

  await prewarmJwks(initialMaterial.routes, jwksCache);

  warnVpcConfigLambdas(initialMaterial.routes, initialMaterial.stacks);

  // Construct even with no IAM routes yet: a `--watch` reload can add one.
  sigV4CredentialsLoader = defaultCredentialsLoader();
  warnIamRoutes(initialMaterial.routes);

  const { servers, wsServers } = await bootServers({
    options,
    logger,
    initialMaterial,
    buildPool,
    authorizerCaches,
    jwksCache,
    jwksWarnedAt,
    sigV4CredentialsLoader,
    sigV4WarnedForeignIds,
  });

  printPerServerRouteTables(servers);
  const allRoutes = servers.flatMap((s) => s.group.routes.map((r) => r.route));
  warnUnsupportedRoutes(allRoutes, logger);
  warnSsrfRiskyIntegrations(allRoutes, logger);
  logger.info(
    `Per-Lambda concurrency: ${perLambdaConcurrency} (override with --per-lambda-concurrency)`
  );
  for (const { group, server } of servers) {
    process.stdout.write(
      formatServerListeningBanner(server.scheme, server.host, server.port, '', group.displayName)
    );
  }
  for (const ws of wsServers) {
    const scheme = ws.server.scheme === 'https' ? 'wss' : 'ws';
    process.stdout.write(
      formatServerListeningBanner(
        scheme,
        ws.server.host,
        ws.server.port,
        ws.apiPath,
        `${ws.api.apiLogicalId} (WebSocket API)`
      )
    );
  }
  process.stdout.write('^C to stop and clean up containers.\n');

  let watcher: FileWatcher | undefined;
  let reloadChain: Promise<unknown> = Promise.resolve();
  let closing = false;
  /** `runCleanup` must await these, or `process.exit` leaves their containers behind. */
  const retiredPoolDisposals = new Set<Promise<void>>();
  if (options.watch) {
    const watchRoot = process.cwd();
    const { ignored, shouldTrigger, excludePatterns } = createWatchPredicates({
      watchRoot,
      output: options.output,
      watchConfig: resolveWatchConfig(),
    });
    watcher = createFileWatcher({
      paths: [watchRoot],
      ignored,
      shouldTrigger,
      onChange: () => {
        logger.info('Detected source change; reloading...');
        const next = reloadChain.then(() =>
          reloadAllServers({
            synthesizeAndBuild,
            servers,
            buildPool,
            logger,
            isClosing: () => closing,
            retiredPoolDisposals,
          })
        );
        reloadChain = next.catch(() => undefined);
      },
    });
    logger.info(
      `Watching ${watchRoot} for source changes (excluding ${excludePatterns.join(', ')}).`
    );
  }

  let shutdownStarted = false;
  let firstSignal: string | undefined;
  let firstExitCode = 0;
  let forceExitArmed = false;
  const runCleanup = singleFlight(async (): Promise<void> => {
    closing = true;
    logger.info(`Received ${firstSignal}, shutting down...`);
    if (watcher) {
      try {
        await watcher.close();
      } catch (err) {
        logger.warn(`watcher.close() failed: ${describeAwsFailure(err).detail}`);
      }
    }
    // Close WebSocket servers before the HTTP server, so clients get a clean 1001 close.
    await Promise.allSettled(
      wsServers.map(async (ws) => {
        try {
          await ws.attached.close();
        } catch (err) {
          logger.warn(
            `WebSocket close() failed for ${ws.api.apiLogicalId}: ${describeAwsFailure(err).detail}`
          );
        }
      })
    );
    await Promise.allSettled(
      servers.map(async ({ server, group }) => {
        try {
          await server.close();
        } catch (err) {
          logger.warn(
            `server.close() failed for ${group.displayName}: ${describeAwsFailure(err).detail}`
          );
        }
      })
    );
    await Promise.allSettled(
      wsServers.map(async (ws) => {
        try {
          await ws.server.close();
        } catch (err) {
          logger.warn(
            `WebSocket server.close() failed for ${ws.api.apiLogicalId}: ${describeAwsFailure(err).detail}`
          );
        }
      })
    );
    await Promise.allSettled(
      servers.map(async ({ server, group }) => {
        try {
          await server.getServerState().pool.dispose();
        } catch (err) {
          logger.warn(
            `pool.dispose() failed for ${group.displayName}: ${describeAwsFailure(err).detail}`
          );
        }
      })
    );
    if (retiredPoolDisposals.size > 0) {
      logger.info(
        safeMsg`Waiting for ${retiredPoolDisposals.size} container pool(s) replaced by a reload to finish tearing down...`
      );
      await Promise.allSettled([...retiredPoolDisposals]);
    }
    await Promise.allSettled(
      wsServers.map(async (ws) => {
        try {
          await ws.server.getServerState().pool.dispose();
        } catch (err) {
          logger.warn(
            `WebSocket pool.dispose() failed for ${ws.api.apiLogicalId}: ${describeAwsFailure(err).detail}`
          );
        }
      })
    );
    for (const dir of inlineTmpDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (err) {
        logger.warn(
          `Failed to remove inline-code tmpdir ${dir}: ${describeAwsFailure(err).detail}`
        );
      }
    }
    for (const dir of layerTmpDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (err) {
        logger.warn(
          `Failed to remove merged-layers tmpdir ${dir}: ${describeAwsFailure(err).detail}`
        );
      }
    }
    if (profileCredsFile) {
      try {
        await profileCredsFile.dispose();
      } catch (err) {
        logger.warn(
          `Failed to remove profile credentials tmpdir ${profileCredsFile.hostPath}: ${describeAwsFailure(err).detail}`
        );
      }
    }
  });
  const shutdown = async (signal: string, exitCode: number): Promise<void> => {
    if (shutdownStarted) {
      if (!forceExitArmed) {
        forceExitArmed = true;
        logger.warn(forceExitShutdownWarning(signal, credsHostPath));
        process.exit(130);
      }
      return;
    }
    shutdownStarted = true;
    firstSignal = signal;
    firstExitCode = exitCode;
    await runCleanup();
    process.exit(firstExitCode);
  };

  onShutdownSignals((signal) => {
    void shutdown(signal, shutdownSignalExitCode(signal));
  });
  installFatalShutdownHandlers(logger, shutdown);

  await new Promise<never>(() => undefined);
}
