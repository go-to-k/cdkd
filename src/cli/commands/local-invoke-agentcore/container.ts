import { getLogger } from '../../../utils/logger.js';
import {
  agentCoreTargetRuntimeId,
  resolveAgentCoreTargetWithImageContext,
} from './image-pseudo.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { Synthesizer, type SynthesisOptions } from '../../../synthesis/synthesizer.js';
import { refuseFailedLookups } from '../../../synthesis/failed-lookups.js';
import type { LocalStateProvider, LocalStateRecord } from 'cdk-local';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import { getEmbedConfig } from 'cdk-local';
import {
  AGENTCORE_A2A_PROTOCOL,
  AGENTCORE_MCP_PROTOCOL,
  pickAgentCoreCandidateStack,
  type ResolvedAgentCoreRuntime,
} from '../../../local/agentcore-resolver.js';
import { MCP_CONTAINER_PORT, MCP_PATH } from '../../../local/agentcore-mcp-client.js';
import { A2A_CONTAINER_PORT, A2A_PATH } from '../../../local/agentcore-a2a-client.js';
import { WATCH_INTERRUPTED_CODE } from '../../../local/invoke-agentcore-watch-loop.js';
import { type ImageResolutionContext } from '../../../local/intrinsic-image.js';
import {
  followContainerLogs,
  pickFreePort,
  removeContainer,
  runDetached,
  type ContainerLogStream,
} from '../../../local/docker-runner.js';
import { type ProfileCredentialsFile } from '../local-profile-credentials-file.js';
import { buildContainerEnv, primeDeployedRuntimeRoleArn } from './env.js';
import {
  resolveAgentCoreImage,
  resolveFromS3BucketIntrinsic,
  buildAgentCoreImageContext,
} from './image.js';
import { resolveAgentCorePlatform } from './output.js';
import type { LocalInvokeAgentCoreOptions } from './types.js';

export function isAgentCoreWatchEligible(protocol: string): boolean {
  return protocol !== AGENTCORE_MCP_PROTOCOL && protocol !== AGENTCORE_A2A_PROTOCOL;
}

export interface ContainerStartGuard {
  closing: () => boolean;
  starting: (start: Promise<string>, containerName: string) => void;
}

/**
 * How long `cleanup()` waits for an in-flight `--watch` rebuild's
 * `docker run`, and then for the `docker rm -f` by name that replaces it.
 * Mutable only so a unit test can drive the bound without waiting it out.
 *
 * @internal
 */
export const containerStartWait = { ms: 15_000 };

export async function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([
      p.then(
        () => true,
        () => true
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function watchInterruptedError(what: string): CdkdError {
  return new CdkdError(`Interrupted during the --watch rebuild; ${what}.`, WATCH_INTERRUPTED_CODE);
}

export async function bootAgentCoreContainer(args: {
  resolved: ResolvedAgentCoreRuntime;
  options: LocalInvokeAgentCoreOptions;
  assemblyDir: string;
  profileCredentials:
    | { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
    | undefined;
  profileCredsFile: ProfileCredentialsFile | undefined;
  stateProvider: LocalStateProvider | undefined;
  loadedState: LocalStateRecord | undefined;
  imageContext: ImageResolutionContext | undefined;
  isMcp: boolean;
  isA2a: boolean;
  startGuard?: ContainerStartGuard;
}): Promise<{ containerId: string; hostPort: number; logStream: ContainerLogStream }> {
  const logger = getLogger();
  const {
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
    startGuard,
  } = args;

  // Must run before anything calls resolveAssumeRoleArn.
  await primeDeployedRuntimeRoleArn(options, resolved, loadedState, stateProvider);

  // Must precede the image step: the S3 download needs a literal bucket.
  await resolveFromS3BucketIntrinsic(resolved, stateProvider, loadedState, imageContext, options);

  const { platform, source: platformSource } = resolveAgentCorePlatform(
    options.platform,
    resolved.resource
  );
  if (platformSource === 'unresolved') {
    logger.warn(
      safeMsg`AgentCore runtime ${resolved.logicalId}: CpuConfigurations Architecture is not a literal ` +
        'X86_64 / ARM64, so the container runs as linux/arm64 (the AWS default). ' +
        'Pass --platform linux/amd64 for an X86_64 runtime.'
    );
  } else if (platformSource === 'template') {
    logger.debug(safeMsg`Platform ${platform} from the runtime's CpuConfigurations Architecture.`);
  }

  const image = await resolveAgentCoreImage(resolved, options, assemblyDir, platform, loadedState);

  const { env: dockerEnv, sensitiveEnvKeys } = await buildContainerEnv(
    resolved,
    options,
    profileCredentials,
    profileCredsFile,
    stateProvider,
    loadedState,
    imageContext
  );

  const hostPort = await pickFreePort();
  const containerHost = options.containerHost;
  // The `cdkd-local-` name prefix lets the orphan sweep (`docker ps --filter name=cdkd-local-`)
  // find this container.
  const containerName = `${getEmbedConfig().resourceNamePrefix}-agentcore-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const containerPort = isMcp ? MCP_CONTAINER_PORT : isA2a ? A2A_CONTAINER_PORT : undefined;
  const containerPortLabel = isMcp
    ? `${MCP_CONTAINER_PORT}${MCP_PATH}`
    : isA2a
      ? `${A2A_CONTAINER_PORT}${A2A_PATH}`
      : '8080';
  if (startGuard?.closing()) throw watchInterruptedError('not starting a new container');
  logger.info(
    `Starting agent container (image=${image}, port=${hostPort} -> ${containerPortLabel})...`
  );
  const start = (async (): Promise<string> => {
    const id = await runDetached({
      image,
      mounts: [],
      env: dockerEnv,
      cmd: [],
      hostPort,
      host: containerHost,
      platform,
      name: containerName,
      ...(containerPort !== undefined && { containerPort }),
      // Keeps decrypted SecureString SSM values off the `docker run` argv.
      ...(sensitiveEnvKeys.size > 0 && { sensitiveEnvKeys }),
    });
    if (startGuard?.closing()) {
      await removeContainer(id).catch(() => {});
      throw watchInterruptedError('removed the container it had just started');
    }
    return id;
  })();
  startGuard?.starting(start, containerName);
  // No macrotask yield from here until the caller records containerId, or a ^C leaks the
  // container.
  const containerId = await start;

  let logStream: ContainerLogStream;
  try {
    logStream = followContainerLogs(containerId);
  } catch (err) {
    await removeContainer(containerId).catch(() => {});
    throw err;
  }
  return { containerId, hostPort, logStream };
}

export async function rebuildAgentCoreContainer(args: {
  cleanupBefore: () => Promise<void>;
  startGuard: ContainerStartGuard;
  resolvedTarget: string;
  options: LocalInvokeAgentCoreOptions;
  synthesizer: Pick<Synthesizer, 'synthesize'>;
  synthOpts: SynthesisOptions;
  profileCredentials:
    | { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
    | undefined;
  profileCredsFile: ProfileCredentialsFile | undefined;
  stateProvider: LocalStateProvider | undefined;
  isMcp: boolean;
  isA2a: boolean;
}): Promise<{
  containerId: string;
  hostPort: number;
  logStream: ContainerLogStream;
  stacks: StackInfo[];
}> {
  const {
    cleanupBefore,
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
  } = args;

  await cleanupBefore();

  const {
    stacks: newStacks,
    assemblyDir: newAssemblyDir,
    failedLookups: newFailed,
  } = await synthesizer.synthesize(synthOpts);
  const newCandidate = pickAgentCoreCandidateStack(resolvedTarget, newStacks);
  refuseFailedLookups(newCandidate ? [newCandidate] : [], newStacks, newFailed);
  const { context: newImageContext, loaded: newLoaded } =
    stateProvider && newCandidate
      ? await buildAgentCoreImageContext(
          newCandidate,
          stateProvider,
          options,
          agentCoreTargetRuntimeId(resolvedTarget, newStacks)
        )
      : { context: undefined, loaded: undefined };
  const newResolved = resolveAgentCoreTargetWithImageContext(
    resolvedTarget,
    newStacks,
    newImageContext
  );

  const boot = await bootAgentCoreContainer({
    resolved: newResolved,
    options,
    assemblyDir: newAssemblyDir,
    profileCredentials,
    profileCredsFile,
    stateProvider,
    loadedState: newLoaded,
    imageContext: newImageContext,
    isMcp,
    isA2a,
    startGuard,
  });
  return { ...boot, stacks: newStacks };
}
