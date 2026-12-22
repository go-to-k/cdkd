import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';

import {
  GetFunctionConfigurationCommand,
  type FunctionConfiguration,
  type InvocationResponse,
  LambdaClient,
} from '@aws-sdk/client-lambda';
import { PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

import { ambientClientDefaults } from '../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { safeMsg } from '../utils/display-safe.js';
import { pasteableCommand, withheldTargetClause } from '../utils/pasteable-command.js';
import { getLogger } from '../utils/logger.js';
import { synthesizedStacks } from '../synthesis/synthesized-stacks.js';
import { withNestedStacks } from './custom-resource-nested-stacks.js';
import type { StackInfo } from '../synthesis/assembly-reader.js';
import type { TemplateResource } from '../types/resource.js';
import { getCurrentStackName } from '../provisioning/resource-name.js';
import { extractLambdaProperties } from './lambda-resolver/properties.js';
import type { ResolvedZipLambda } from './lambda-resolver/types.js';
import { getActiveWorkloadAwsWiring, setContainerRegion } from './local-aws-wiring.js';
import {
  NO_LOCAL_CUSTOM_RESOURCES_FLAG,
  customResourceStackName,
  localCustomResourceCommand,
  localCustomResourceRuntimeActive,
  resetCustomResourceFailuresForTest,
  setLocalCustomResourceRuntimeEnabled,
} from './custom-resource-runtime-gate.js';
import { responsePresignClient } from '../provisioning/providers/custom-resource-response-endpoint.js';
import {
  dockerBridgeGateway,
  ensureDockerAvailable,
  followContainerLogs,
  imageInLocalCache,
  killAndDrainContainerLogs,
  pickFreePort,
  pullImage,
  removeContainer,
  removeContainersSync,
  runDetached,
  startNamespacePortForwarder,
  type ContainerLogStream,
} from './docker-runner.js';
import { resolveHostGatewayExtraHosts } from './docker-version.js';
import { invokeRie, waitForRieReady } from './rie-client.js';
import { resolveZipImagePlan, type ImagePlan } from '../cli/commands/local-invoke/image-plan.js';
import { resolveRuntimeImage } from './runtime-image.js';
import {
  forwardToEmulator,
  startSecondHopEndpoint,
  type LocalFunction,
  type SecondHopEndpoint,
} from './custom-resource-second-hop.js';

const LOG_TAIL_MAX_BYTES = 4096;

const RESPONSE_URL_EXPIRES_IN_SECONDS = 7200;

const CONTAINER_HOST = '127.0.0.1';

let dockerAvailable: Promise<boolean> | undefined;
const runtimeImages = new Map<string, Promise<boolean>>();
const warnedOnce = new Set<string>();
const exitCleanups = new Set<() => void>();
let exitHookInstalled = false;
let secondHop: Promise<SecondHopEndpoint | undefined> | undefined;
let secondHopDisabled = false;

export function resetLocalCustomResourceRuntimeForTest(): void {
  setLocalCustomResourceRuntimeEnabled(true);
  resetCustomResourceFailuresForTest();
  dockerAvailable = undefined;
  runtimeImages.clear();
  warnedOnce.clear();
  const endpoint = secondHop;
  secondHop = undefined;
  secondHopDisabled = false;
  void endpoint?.then((e) => e?.close());
}

function warnOnce(key: string, message: string): void {
  if (warnedOnce.has(key)) return;
  warnedOnce.add(key);
  getLogger().warn(message);
}

export interface ServiceTokenFunction {
  stack: StackInfo;
  logicalId: string;
  resource: TemplateResource;
}

function serviceTokenTargetLogicalId(serviceToken: unknown): string | undefined {
  if (serviceToken === null || typeof serviceToken !== 'object') return undefined;
  const getAtt = (serviceToken as Record<string, unknown>)['Fn::GetAtt'];
  if (Array.isArray(getAtt) && getAtt.length === 2 && getAtt[1] === 'Arn') {
    return typeof getAtt[0] === 'string' ? getAtt[0] : undefined;
  }
  if (typeof getAtt === 'string' && getAtt.endsWith('.Arn')) {
    return getAtt.slice(0, -'.Arn'.length);
  }
  return undefined;
}

export function findServiceTokenFunctions(
  stacks: readonly StackInfo[],
  customResourceLogicalId: string
): ServiceTokenFunction[] {
  const found: ServiceTokenFunction[] = [];
  for (const stack of stacks) {
    const resources = stack.template.Resources ?? {};
    const custom = Object.hasOwn(resources, customResourceLogicalId)
      ? resources[customResourceLogicalId]
      : undefined;
    if (custom === undefined) continue;
    if (
      !custom.Type.startsWith('Custom::') &&
      custom.Type !== 'AWS::CloudFormation::CustomResource'
    ) {
      continue;
    }
    const target = serviceTokenTargetLogicalId(custom.Properties?.['ServiceToken']);
    if (target === undefined || !Object.hasOwn(resources, target)) continue;
    const resource = resources[target]!;
    if (resource.Type !== 'AWS::Lambda::Function') continue;
    found.push({ stack, logicalId: target, resource });
  }
  return found;
}

function codeIdentity(lambda: ResolvedZipLambda): string {
  return JSON.stringify([
    lambda.codePath,
    lambda.inlineCode ?? null,
    lambda.handler,
    lambda.runtime,
    lambda.architecture,
    lambda.layers.map((l) => (l.kind === 'asset' ? l.assetPath : l.arn)),
  ]);
}

export function chooseServiceTokenFunction(
  candidates: readonly ServiceTokenFunction[],
  deployed: { Handler?: string | undefined; Runtime?: string | undefined },
  currentStackName: string | undefined
): { lambda: ResolvedZipLambda } | { reason: string } {
  const resolved: ResolvedZipLambda[] = [];
  for (const c of candidates) {
    let lambda;
    try {
      lambda = extractLambdaProperties(
        c.stack,
        c.logicalId,
        c.resource,
        c.stack.template.Resources ?? {}
      );
    } catch (err) {
      getLogger().debug(
        safeMsg`${c.stack.stackName}/${c.logicalId} cannot run locally: ${err instanceof Error ? err.message : String(err)}`
      );
      continue;
    }
    if (lambda.kind !== 'zip') continue;
    if (lambda.handler !== deployed.Handler || lambda.runtime !== deployed.Runtime) {
      getLogger().debug(
        safeMsg`${c.stack.stackName}/${c.logicalId} is ${lambda.handler} (${lambda.runtime}) in the assembly, the deployed function ${String(deployed.Handler)} (${String(deployed.Runtime)})`
      );
      continue;
    }
    resolved.push(lambda);
  }
  if (resolved.length === 0) {
    return { reason: 'its function was not found in the local cloud assembly' };
  }
  const pool =
    currentStackName === undefined
      ? resolved
      : resolved.filter((l) => l.stack.stackName === currentStackName);
  if (pool.length === 0) {
    return { reason: 'its function was not found in the stack being deployed' };
  }
  const identities = new Set(pool.map(codeIdentity));
  if (identities.size > 1) {
    return { reason: 'several functions in the local cloud assembly match it' };
  }
  return { lambda: pool[0]! };
}

function runtimeImageAvailable(image: string): Promise<boolean> {
  let ready = runtimeImages.get(image);
  if (ready === undefined) {
    ready = (async (): Promise<boolean> => {
      if (await imageInLocalCache(image)) return true;
      try {
        await pullImage(image, false);
        return true;
      } catch (err) {
        getLogger().debug(safeMsg`Pulling ${image} failed: ${describeAwsFailure(err).detail}`);
        return false;
      }
    })();
    runtimeImages.set(image, ready);
  }
  return ready;
}

async function dockerIsAvailable(): Promise<boolean> {
  dockerAvailable ??= ensureDockerAvailable().then(
    () => true,
    (err: unknown) => {
      getLogger().debug(safeMsg`Docker probe failed: ${describeAwsFailure(err).detail}`);
      return false;
    }
  );
  return dockerAvailable;
}

/**
 * Only a destroy may advise `cdkd destroy`: after a rollback it would delete a stack the user
 * keeps.
 */
export function noAssemblyWarning(command: string | undefined, stackName?: string): string {
  const head =
    `This command did not synthesize the CDK app, so custom resource functions run in AWS ` +
    `Emulator's own Lambda runtime, which can fail.`;
  const topLevel = stackName?.split('~')[0];
  const remedy = (verb: string): { clause: string; command: string } => {
    const built = pasteableCommand(verb, [
      topLevel === undefined || topLevel === ''
        ? { hole: 'stack' }
        : { value: topLevel, hole: 'stack', opts: { plainIdent: true } },
    ]);
    return {
      clause: withheldTargetClause(built, 'stack', verb, "This stack's name"),
      command: built.command,
    };
  };
  if (command === 'destroy' || command === 'state destroy') {
    const destroy = remedy('cdkd destroy');
    return (
      `${head} Run the destroy from the app's directory to run them locally.${destroy.clause}` +
      `\nRun from the app's directory: ${destroy.command}`
    );
  }
  if (command === 'rollback') {
    const deploy = remedy('cdkd deploy');
    return (
      `${head} cdkd rollback never reads the app, so a custom resource that fails here fails the ` +
      `same way on every re-run: deploy forward instead, from the app's directory (Docker ` +
      `running), which runs them locally.${deploy.clause}` +
      `\nDeploy forward with: ${deploy.command}`
    );
  }
  return `${head} Pass ${NO_LOCAL_CUSTOM_RESOURCES_FLAG} to silence this.`;
}

function regionOfFunctionArn(arn: string): string | undefined {
  const parts = arn.split(':');
  return parts.length >= 7 && parts[2] === 'lambda' && parts[3] ? parts[3] : undefined;
}

/** Returns `undefined` only before anything is delivered, so the caller can still use the emulator. */
export async function invokeCustomResourceFunctionLocally(
  clients: { lambda: LambdaClient; s3: S3Client },
  serviceToken: string,
  request: Record<string, unknown>
): Promise<InvocationResponse | undefined> {
  if (!localCustomResourceRuntimeActive()) return undefined;
  const logger = getLogger();
  const customResourceLogicalId =
    typeof request['LogicalResourceId'] === 'string' ? request['LogicalResourceId'] : '';
  const fallback = `it runs in AWS Emulator's own Lambda runtime instead`;

  if (!(await dockerIsAvailable())) {
    warnOnce(
      'docker',
      `Docker is not available, so custom resource functions run in AWS Emulator's own Lambda ` +
        `runtime, which can fail (pass ${NO_LOCAL_CUSTOM_RESOURCES_FLAG} to silence this).`
    );
    return undefined;
  }

  let deployed: FunctionConfiguration;
  try {
    deployed = await clients.lambda.send(
      new GetFunctionConfigurationCommand({ FunctionName: serviceToken })
    );
  } catch (err) {
    logger.debug(safeMsg`GetFunctionConfiguration failed: ${describeAwsFailure(err).detail}`);
    return undefined;
  }
  const stacks = synthesizedStacks();
  if (stacks.length === 0) {
    warnOnce(
      'no-assembly',
      noAssemblyWarning(
        localCustomResourceCommand(),
        customResourceStackName() ?? getCurrentStackName()
      )
    );
    return undefined;
  }
  const choice = chooseServiceTokenFunction(
    findServiceTokenFunctions(withNestedStacks(stacks), customResourceLogicalId),
    deployed,
    getCurrentStackName() ?? customResourceStackName()
  );
  if ('reason' in choice) {
    warnOnce(
      `resolve:${customResourceLogicalId}`,
      safeMsg`Custom resource ${customResourceLogicalId}: ${choice.reason}, so ${fallback}.`
    );
    return undefined;
  }
  const lambda = choice.lambda;
  const image = resolveRuntimeImage(lambda.runtime);
  if (!(await runtimeImageAvailable(image))) {
    warnOnce(
      `image:${image}`,
      safeMsg`The Lambda runtime image ${image} is not available locally and could not be pulled, so ` +
        `${lambda.runtime} custom resource functions run in AWS Emulator's own Lambda runtime instead.`
    );
    return undefined;
  }
  logger.info(
    safeMsg`Running custom resource ${customResourceLogicalId}'s function ${lambda.logicalId} (${lambda.runtime}) in the Lambda runtime image locally`
  );
  const response = await responseUrlForContainer(clients.s3, request['ResponseURL']);
  return runInContainer(
    { lambda, deployed, forwardPort: response.forwardPort },
    serviceToken,
    response.url === undefined ? request : { ...request, ResponseURL: response.url },
    await secondHopEndpoint(clients.lambda)
  );
}

/**
 * The endpoint outlives the event that started it, so pick the client by the function ARN's
 * region.
 */
export function lambdaClientForRegion(
  base: LambdaClient
): (functionName: string) => Promise<LambdaClient> {
  const byRegion = new Map<string, LambdaClient>();
  return async (functionName) => {
    const region = regionOfFunctionArn(functionName);
    if (region === undefined || region === (await base.config.region())) return base;
    let client = byRegion.get(region);
    if (client === undefined) {
      // cdkd-local-role-identity: cdkd's own GetFunctionConfiguration on AWS
      // Emulator (full emulator mode only), as the event's client is; what it
      // resolves never reaches the container.
      client = new LambdaClient({ ...ambientClientDefaults(), region });
      byRegion.set(region, client);
    }
    return client;
  };
}

export function chooseCallerStackFunction(
  caller: LocalFunction,
  logicalId: string,
  deployed: { Handler?: string | undefined; Runtime?: string | undefined }
): { lambda: ResolvedZipLambda } | { reason: string } {
  const resources = caller.lambda.stack.template.Resources ?? {};
  const resource = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
  if (resource === undefined) {
    return { reason: 'its function was not found in the stack being deployed' };
  }
  return chooseServiceTokenFunction(
    [{ stack: caller.lambda.stack, logicalId, resource }],
    deployed,
    caller.lambda.stack.stackName
  );
}

function secondHopEndpoint(lambdaClient: LambdaClient): Promise<SecondHopEndpoint | undefined> {
  if (secondHopDisabled) return Promise.resolve(undefined);
  secondHop ??= (async (): Promise<SecondHopEndpoint | undefined> => {
    const wiring = getActiveWorkloadAwsWiring();
    if (
      wiring === undefined ||
      wiring.emulatorEndpoint === undefined ||
      wiring.emulatorCredentials === undefined ||
      // Loopback only: a remote emulator starts no loopback forwarder for the container.
      !wiring.emulatorEndpoint.loopback
    ) {
      return undefined;
    }
    const clientFor = lambdaClientForRegion(lambdaClient);
    try {
      return await startSecondHopEndpoint({
        getFunctionConfiguration: async (functionName) => {
          try {
            return await (
              await clientFor(functionName)
            ).send(
              new GetFunctionConfigurationCommand({
                FunctionName: functionName,
              })
            );
          } catch (err) {
            getLogger().debug(
              safeMsg`GetFunctionConfiguration(${functionName}) failed: ${describeAwsFailure(err).detail}`
            );
            return undefined;
          }
        },
        chooseFunction: chooseCallerStackFunction,
        imageAvailable: (lambda) => runtimeImageAvailable(resolveRuntimeImage(lambda.runtime)),
        runLocally: async (target, event) =>
          runInContainer(
            target,
            target.deployed.FunctionArn ?? '',
            event,
            await secondHopEndpoint(lambdaClient)
          ),
        forward: forwardToEmulator,
        emulatorCredentials: wiring.emulatorCredentials,
        ...(process.platform === 'linux' && {
          containerGateway: dockerBridgeGateway,
        }),
        sleep: (ms) =>
          new Promise((resolveSleep) => {
            setTimeout(resolveSleep, ms).unref();
          }),
      });
    } catch (err) {
      getLogger().debug(
        safeMsg`The cr.Provider endpoint did not start: ${err instanceof Error ? err.message : String(err)}`
      );
      return undefined;
    }
  })();
  return secondHop;
}

/**
 * CDK's Node.js handlers drop the URL port and use 443, so re-sign for the default port (host is
 * signed).
 */
export async function responseUrlForContainer(
  s3Client: S3Client,
  responseUrl: unknown
): Promise<{ url?: string; forwardPort?: number }> {
  const endpoint = getActiveWorkloadAwsWiring()?.emulatorEndpoint;
  if (typeof responseUrl !== 'string' || endpoint === undefined || !endpoint.loopback) return {};
  const emulatorUrl = endpoint.url;
  let url: URL;
  let emulator: URL;
  try {
    url = new URL(responseUrl);
    emulator = new URL(emulatorUrl);
  } catch {
    return {};
  }
  if (url.origin !== emulator.origin || url.protocol !== 'https:' || url.port === '') return {};
  const [, bucket, ...keyParts] = url.pathname.split('/');
  if (!bucket || keyParts.length === 0) return {};
  const origin = `https://${url.hostname}`;
  const signer = await responsePresignClient(s3Client, {
    url: origin,
    origin,
    httpsOnDefaultPort: true,
  });
  const signed = await getSignedUrl(
    signer,
    new PutObjectCommand({
      Bucket: decodeURIComponent(bucket),
      Key: keyParts.map((p) => decodeURIComponent(p)).join('/'),
    }),
    { expiresIn: RESPONSE_URL_EXPIRES_IN_SECONDS }
  );
  return { url: signed, forwardPort: Number(url.port) };
}

export const SECOND_HOP_ENDPOINT_ENV_KEYS = [
  'AWS_ENDPOINT_URL_LAMBDA',
  'AWS_ENDPOINT_URL_SFN',
] as const;

async function runInContainer(
  fn: LocalFunction,
  functionArn: string,
  request: unknown,
  endpoint: SecondHopEndpoint | undefined
): Promise<InvocationResponse> {
  const { lambda, deployed, forwardPort } = fn;
  const logger = getLogger();
  const hop = endpoint?.register(fn);
  let imagePlan: ImagePlan | undefined;
  let containerId: string | undefined;
  let forwarderId: string | undefined;
  let logStream: ContainerLogStream | undefined;
  const logChunks: Buffer[] = [];
  const tmpDirs = (): string[] =>
    [
      imagePlan?.inlineTmpDir,
      imagePlan?.layersTmpDir,
      ...(imagePlan?.layerArnTmpDirs ?? []),
    ].filter((d): d is string => d !== undefined);
  // A second ^C calls `process.exit`, skipping `finally`: record each container name before
  // `docker run`.
  const containerName = `cdkd-cr-${randomBytes(6).toString('hex')}`;
  const forwarderName = `${containerName}-443`;
  const starting: string[] = [];
  const onExit = (): void => {
    removeContainersSync([...starting].reverse());
    for (const dir of tmpDirs()) rmSync(dir, { recursive: true, force: true });
  };
  exitCleanups.add(onExit);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.on('exit', () => {
      for (const cleanup of exitCleanups) cleanup();
    });
  }
  try {
    imagePlan = await resolveZipImagePlan(lambda, { pull: false });

    const functionEnv = deployed.Environment?.Variables ?? {};
    const timeoutSec = deployed.Timeout ?? lambda.timeoutSec;
    const env: Record<string, string> = {
      AWS_LAMBDA_FUNCTION_NAME: deployed.FunctionName ?? lambda.logicalId,
      AWS_LAMBDA_FUNCTION_MEMORY_SIZE: String(deployed.MemorySize ?? lambda.memoryMb),
      AWS_LAMBDA_FUNCTION_TIMEOUT: String(timeoutSec),
      AWS_LAMBDA_FUNCTION_VERSION: '$LATEST',
      AWS_LAMBDA_LOG_GROUP_NAME: `/aws/lambda/${deployed.FunctionName ?? lambda.logicalId}`,
      AWS_LAMBDA_LOG_STREAM_NAME: 'local',
      ...functionEnv,
    };
    setContainerRegion(env, regionOfFunctionArn(functionArn) ?? lambda.stack.region);
    const hopEnv: Record<string, string> = {};
    if (hop !== undefined) {
      for (const key of SECOND_HOP_ENDPOINT_ENV_KEYS) hopEnv[key] = hop.url;
    }

    const hostPort = await pickFreePort();
    const extraHosts = await resolveHostGatewayExtraHosts();
    starting.push(containerName);
    const plan = imagePlan;
    const runOptions = (name: string, withHop: boolean): Parameters<typeof runDetached>[0] => ({
      name,
      image: plan.image,
      mounts: plan.mounts,
      ...(plan.extraMounts !== undefined && { extraMounts: plan.extraMounts }),
      env,
      // Function env may hold resolved secrets: keep the values off the `docker run` argv.
      sensitiveEnvKeys: new Set(Object.keys(functionEnv)),
      // The docker client reads `AWS_ENDPOINT_URL_*` itself, so these go on argv; the secret key
      // must not.
      ...(withHop &&
        hop !== undefined && {
          envAfterWiring: hopEnv,
          extraLoopbackPorts: [hop.port],
        }),
      ...(extraHosts.length > 0 && { extraHosts }),
      cmd: plan.cmd,
      hostPort,
      host: CONTAINER_HOST,
      ...(plan.platform !== undefined && { platform: plan.platform }),
      ...(plan.tmpfs !== undefined && { tmpfs: plan.tmpfs }),
    });
    try {
      containerId = await runDetached(runOptions(containerName, true));
    } catch (err) {
      if (
        hop === undefined ||
        (err as { code?: unknown } | null)?.code !== 'LOCAL_AWS_EMULATOR_FORWARDER_FAILED'
      ) {
        throw err;
      }
      const retryName = `${containerName}-nohop`;
      starting.push(retryName);
      containerId = await runDetached(runOptions(retryName, false));
      secondHopDisabled = true;
      warnOnce(
        'second-hop',
        safeMsg`The cr.Provider endpoint is not reachable from containers (${err instanceof Error ? err.message : String(err)}), so a cr.Provider's handlers run in AWS Emulator's own Lambda runtime.`
      );
    }
    // Capture, don't relay: the handler may print the event, which carries resource properties.
    logStream = followContainerLogs(containerId, {
      stdout: (chunk) => logChunks.push(chunk),
      stderr: (chunk) => logChunks.push(chunk),
    });
    if (forwardPort !== undefined) {
      starting.push(forwarderName);
      forwarderId = await startNamespacePortForwarder(
        containerId,
        443,
        forwardPort,
        undefined,
        forwarderName
      );
    }
    await waitForRieReady(CONTAINER_HOST, hostPort, 5000);
    const invokeTimeoutMs = Math.max(30_000, timeoutSec * 2 * 1000);
    const result = await invokeRie(CONTAINER_HOST, hostPort, request, invokeTimeoutMs);
    await killAndDrainContainerLogs(containerId, logStream);
    logStream = undefined;
    const logTail = Buffer.concat(logChunks).subarray(-LOG_TAIL_MAX_BYTES);
    return {
      StatusCode: 200,
      ExecutedVersion: '$LATEST',
      Payload: Buffer.from(result.raw) as unknown as InvocationResponse['Payload'],
      ...(isRuntimeError(result.payload) && { FunctionError: 'Unhandled' }),
      ...(logTail.length > 0 && { LogResult: logTail.toString('base64') }),
    };
  } finally {
    await killAndDrainContainerLogs(containerId, logStream).catch(() => undefined);
    if (forwarderId !== undefined) await removeContainer(forwarderId).catch(() => undefined);
    // Fall back to the name: `docker run` can create a container and then fail to start it.
    const toRemove = containerId ?? (starting.includes(containerName) ? containerName : undefined);
    if (toRemove !== undefined) {
      await removeContainer(toRemove).catch((err: unknown) => {
        logger.debug(safeMsg`removeContainer(${toRemove}) failed: ${String(err)}`);
      });
    }
    for (const dir of tmpDirs()) rmSync(dir, { recursive: true, force: true });
    exitCleanups.delete(onExit);
    hop?.release();
  }
}

export function isRuntimeError(payload: unknown): boolean {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const p = payload as Record<string, unknown>;
  return typeof p['errorMessage'] === 'string' && typeof p['errorType'] === 'string';
}
