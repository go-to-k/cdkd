import { createHash } from 'node:crypto';
import { ProvisioningError } from '../../utils/error-handler.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import {
  hasReplayMayCollide,
  isAmbiguousOutcomeError,
  markNonRetryable,
  markRedactedCause,
  isRetryableTransientError,
} from '../../deployment/retryable-errors.js';
import { markRefusedBeforeApplying } from '../../deployment/prior-attempt-scope.js';
import {
  deadlineRetrySleep,
  enclosingDeadlineRemainingMs,
} from '../../deployment/resource-deadline.js';
import { startInterruptWatch } from '../interrupt-watch.js';
import { resolvedResourceTimeoutMs } from '../resource-timeout-registry.js';
import { ccOperationBudget } from '../slow-cc-operation-timeouts.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import type { UpdateContext } from '../../types/resource.js';
import type { IdLogSink } from './id-log.js';
import { maskCallerIdentity } from './caller-identity.js';
import { withReplayEvidence } from '../providers/ambiguous-create.js';

export const CODEDEPLOY_ALIAS_POLICY_KEY = 'CodeDeployLambdaAliasUpdate';

export const SHIFT_OVERHEAD_RESERVE_MS = 5 * 60_000;

export const CODEDEPLOY_POLL_MS = 15_000;

export const ACTIVE_DEPLOYMENT_STATUSES = ['Created', 'Queued', 'InProgress', 'Baking', 'Ready'];

export interface SendClient {
  send(command: unknown): Promise<unknown>;
}

export interface CodeDeployAliasClients {
  codeDeploy: SendClient;
  lambda: SendClient;
  commands: {
    GetAlias: new (input: Record<string, unknown>) => unknown;
    UpdateAlias: new (input: Record<string, unknown>) => unknown;
    GetDeploymentGroup: new (input: Record<string, unknown>) => unknown;
    GetDeploymentConfig: new (input: Record<string, unknown>) => unknown;
    ListDeployments: new (input: Record<string, unknown>) => unknown;
    CreateDeployment: new (input: Record<string, unknown>) => unknown;
    GetDeployment: new (input: Record<string, unknown>) => unknown;
    StopDeployment: new (input: Record<string, unknown>) => unknown;
  };
  destroy(): void;
}

export interface CodeDeployAliasHost {
  logger: IdLogSink;
  sleep(ms: number): Promise<void>;
  startedAliasDeployments: Map<string, string>;
  codeDeployAliasClients(): Promise<CodeDeployAliasClients>;
  now?: (() => number) | undefined;
}

function clockOf(host: CodeDeployAliasHost): () => number {
  return () => host.now?.() ?? Date.now();
}

export interface AliasDeploymentPolicy {
  applicationName: string;
  deploymentGroupName: string;
  beforeAllowTrafficHook?: string | undefined;
  afterAllowTrafficHook?: string | undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function readAliasDeploymentPolicy(
  updatePolicy: Readonly<Record<string, unknown>> | undefined
): AliasDeploymentPolicy | { unusable: string } | undefined {
  const policy = updatePolicy?.[CODEDEPLOY_ALIAS_POLICY_KEY];
  if (policy === undefined) return undefined;
  if (!isObject(policy)) return { unusable: 'it is not an object' };
  const applicationName = nonEmptyString(policy['ApplicationName']);
  const deploymentGroupName = nonEmptyString(policy['DeploymentGroupName']);
  if (applicationName === undefined || deploymentGroupName === undefined) {
    return { unusable: 'its ApplicationName and DeploymentGroupName must both be names' };
  }
  const hooks: Record<string, string | undefined> = {};
  for (const key of ['BeforeAllowTrafficHook', 'AfterAllowTrafficHook'] as const) {
    const value = policy[key];
    if (value === undefined || value === null) continue;
    const name = nonEmptyString(value);
    if (name === undefined) return { unusable: `its ${key} must be a function name` };
    hooks[key] = name;
  }
  return {
    applicationName,
    deploymentGroupName,
    ...(hooks['BeforeAllowTrafficHook'] !== undefined && {
      beforeAllowTrafficHook: hooks['BeforeAllowTrafficHook'],
    }),
    ...(hooks['AfterAllowTrafficHook'] !== undefined && {
      afterAllowTrafficHook: hooks['AfterAllowTrafficHook'],
    }),
  };
}

function versionText(value: unknown): string | undefined {
  const text = typeof value === 'number' ? String(value) : value;
  return typeof text === 'string' && /^[1-9][0-9]*$/.test(text) ? text : undefined;
}

export function functionNameOf(physicalId: string, functionName: unknown): string | undefined {
  const fromArn = (arn: string): string | undefined => {
    const parts = arn.split(':');
    return parts.length >= 7 && parts[0] === 'arn' && parts[5] === 'function'
      ? nonEmptyString(parts[6])
      : undefined;
  };
  const fromId = fromArn(physicalId);
  if (fromId !== undefined) return fromId;
  const declared = nonEmptyString(functionName);
  if (declared === undefined) return undefined;
  if (declared.startsWith('arn:')) return fromArn(declared);
  const parts = declared.split(':');
  return parts[1] === 'function' ? nonEmptyString(parts[2]) : nonEmptyString(parts[0]);
}

export function aliasAppSpec(
  resourceName: string,
  functionName: string,
  aliasName: string,
  currentVersion: string,
  targetVersion: string,
  policy: AliasDeploymentPolicy
): string {
  const hooks: Array<Record<string, string>> = [];
  if (policy.beforeAllowTrafficHook !== undefined) {
    hooks.push({ BeforeAllowTraffic: policy.beforeAllowTrafficHook });
  }
  if (policy.afterAllowTrafficHook !== undefined) {
    hooks.push({ AfterAllowTraffic: policy.afterAllowTrafficHook });
  }
  // `version` is prepended by hand: JSON.stringify would write `0.0` as `0`.
  const body = JSON.stringify({
    Resources: [
      {
        [resourceName]: {
          Type: 'AWS::Lambda::Function',
          Properties: {
            Name: functionName,
            Alias: aliasName,
            CurrentVersion: currentVersion,
            TargetVersion: targetVersion,
          },
        },
      },
    ],
    ...(hooks.length > 0 && { Hooks: hooks }),
  });
  return `{"version":0.0,${body.slice(1)}`;
}

/** The wait must end, and stop the deployment, before the engine's resource timeout. */
export function deploymentWaitCapMs(resourceType: string, elapsedMs = 0): number {
  const { timeoutMs, marginMs } = deploymentTimeouts(resourceType);
  // The emulator's alias provider runs this on the SDK route, whose deadline is shorter.
  const leftMs = Math.min(timeoutMs - Math.max(0, elapsedMs), enclosingDeadlineRemainingMs());
  return Math.max(0, leftMs - marginMs);
}

/** Floor of margin minus 30s keeps a failed deployment's rollback waited for inside the timeout. */
export function settleWaitCapMs(resourceType: string, elapsedMs = 0): number {
  const { marginMs } = deploymentTimeouts(resourceType);
  return Math.max(deploymentWaitCapMs(resourceType, elapsedMs), marginMs - 30_000, 0);
}

function deploymentTimeouts(resourceType: string): { timeoutMs: number; marginMs: number } {
  const timeoutMs =
    resolvedResourceTimeoutMs(resourceType) ?? ccOperationBudget(resourceType, 'UPDATE').deadlineMs;
  return { timeoutMs, marginMs: Math.min(2 * 60_000, Math.floor(timeoutMs / 10)) };
}

export interface AliasShiftInput {
  logicalId: string;
  physicalId: string;
  resourceType: string;
  properties: Readonly<Record<string, unknown>>;
  previousProperties: Readonly<Record<string, unknown>>;
  context: UpdateContext | undefined;
  mask: MaskerFn;
}

export type AliasShiftOutcome = 'shifted' | 'none';

export async function shiftAliasThroughCodeDeploy(
  host: CodeDeployAliasHost,
  input: AliasShiftInput,
  again?: { startedAt: number }
): Promise<AliasShiftOutcome> {
  const stoppedOwn = again !== undefined;
  const { logicalId, physicalId, resourceType, properties, previousProperties, context, mask } =
    input;
  if (resourceType !== 'AWS::Lambda::Alias') return 'none';
  const read = readAliasDeploymentPolicy(context?.updatePolicy);
  if (read === undefined) return 'none';
  const desiredVersion = properties['FunctionVersion'];
  if (String(desiredVersion) === String(previousProperties['FunctionVersion'])) return 'none';

  const replaying = context?.replayingState === true;
  const fail = (text: string, cause?: unknown): ProvisioningError =>
    markNonRetryable(
      new ProvisioningError(
        mask(`Failed to update Lambda alias ${logicalId}: ${text}`),
        resourceType,
        logicalId,
        physicalId,
        cause instanceof Error ? cause : undefined
      )
    );
  // Mark refused-before-applying only if no earlier deployment started on this alias: the mark
  // drops the attempted bag.
  const earlierDeployment = host.startedAliasDeployments.has(physicalId);
  const refuse = (text: string, cause?: unknown): ProvisioningError =>
    earlierDeployment ? fail(text, cause) : markRefusedBeforeApplying(fail(text, cause));
  // A replay's bag is a state record: refusing would block rollback, so warn and update directly.
  const unusable = (text: string): AliasShiftOutcome => {
    if (!replaying) {
      throw refuse(
        `UpdatePolicy ${CODEDEPLOY_ALIAS_POLICY_KEY} cannot be applied: ${text}. Fix the template, or deploy without --update-policy to switch the alias directly.`
      );
    }
    host.logger.warn(
      mask(
        `${logicalId}: UpdatePolicy ${CODEDEPLOY_ALIAS_POLICY_KEY} cannot be applied on the rollback (${text}); the alias is switched directly.`
      )
    );
    return 'none';
  };

  if ('unusable' in read) return unusable(read.unusable);
  const policy = read;
  const targetVersion = versionText(desiredVersion);
  if (targetVersion === undefined) {
    return unusable('the new FunctionVersion is not a published version number');
  }
  const aliasName = nonEmptyString(properties['Name']);
  const functionName = functionNameOf(physicalId, properties['FunctionName']);
  if (aliasName === undefined || functionName === undefined) {
    return unusable('the alias Name or FunctionName could not be read');
  }

  const now = clockOf(host);
  const startedAt = again?.startedAt ?? now();
  const clients = await host.codeDeployAliasClients();
  try {
    // Read the live version from Lambda: after a CodeDeploy rollback the record is wrong.
    let liveError: unknown;
    const live = await liveAliasState(clients, functionName, aliasName, (error) => {
      liveError = error;
      host.logger.debug(
        mask(
          `GetAlias for ${logicalId} failed: ${maskCallerIdentity(describeAwsFailure(error).detail)}`
        )
      );
    });
    if (
      live === undefined &&
      liveError instanceof Error &&
      isRetryableTransientError(liveError, liveError.message)
    ) {
      // Not refused-before-applying: an earlier attempt may have shifted the alias.
      throw markRedactedCause(
        new ProvisioningError(
          mask(`Failed to update Lambda alias ${logicalId}: lambda:GetAlias failed transiently.`),
          resourceType,
          logicalId,
          physicalId,
          liveError
        )
      );
    }

    const active = await activeDeployments(clients, policy, mask, host, logicalId);
    if (active === UNREADABLE) {
      throw refuse(
        `cdkd could not list the running deployments of deployment group ${policy.deploymentGroupName}, so it cannot tell whether one is running. Grant codedeploy:ListDeployments, then ${replaying ? 'run the rollback again' : 'deploy again'}.`
      );
    }
    if (active.length > 0) {
      const ours = host.startedAliasDeployments.get(physicalId);
      if (stoppedOwn || !replaying || ours === undefined || !active.includes(ours)) {
        throw refuse(
          `deployment ${active.join(', ')} is already running on deployment group ${policy.deploymentGroupName}, and CodeDeploy runs one at a time. Wait for it to finish or stop it, then ${replaying ? 'run the rollback again' : 'deploy again'}.`
        );
      }
      host.logger.info(
        mask(
          `${logicalId}: stopping CodeDeploy deployment ${ours}, still running from the failed deploy, before reverting the alias.`
        )
      );
      await stopDeployment(clients, ours, host, logicalId, mask);
      await settleGroup(
        clients,
        policy,
        host,
        logicalId,
        mask,
        settleWaitCapMs(resourceType, now() - startedAt)
      );
      return await shiftAliasThroughCodeDeploy(host, input, { startedAt });
    }

    if (live === undefined || live.version === undefined) {
      return unusable(
        "the alias's current version could not be read (lambda:GetAlias), so the deployment's CurrentVersion is unknown"
      );
    }

    // Check for a split only when no deployment is running.
    let weighted = live.weighted;
    if (weighted && replaying && properties['RoutingConfig'] == null) {
      await clearRoutingConfig(clients, functionName, aliasName, fail);
      host.logger.info(
        mask(`${logicalId}: cleared the traffic split a stopped deployment left on the alias.`)
      );
      weighted = false;
    }
    const currentVersion = live.version;
    if (currentVersion === targetVersion) {
      host.logger.debug(
        mask(`${logicalId}: the alias already serves version ${targetVersion}; no deployment`)
      );
      if (weighted && properties['RoutingConfig'] == null) {
        host.logger.warn(
          mask(
            `${logicalId}: the alias serves version ${targetVersion} but still splits traffic to other versions (RoutingConfig) with no CodeDeploy deployment running; cdkd leaves the split as it is.`
          )
        );
      }
      return 'shifted';
    }

    const totalMs = await trafficShiftMs(clients, policy, host, logicalId, mask);
    const capAtStart = deploymentWaitCapMs(resourceType, now() - startedAt);
    if (totalMs !== undefined && totalMs + SHIFT_OVERHEAD_RESERVE_MS >= capAtStart) {
      const minutes = Math.ceil((totalMs + SHIFT_OVERHEAD_RESERVE_MS) / 60_000) + 5;
      const tooLong = `the deployment group's configuration shifts traffic over ${formatDuration(totalMs)}, which with ${formatDuration(SHIFT_OVERHEAD_RESERVE_MS)} for the deployment's start-up and hooks does not fit the ${formatDuration(capAtStart)} the resource timeout leaves for it`;
      if (!replaying) {
        throw refuse(
          `UpdatePolicy ${CODEDEPLOY_ALIAS_POLICY_KEY}: ${tooLong}. Raise the timeout with --resource-timeout ${resourceType}=${minutes}m, or deploy without --update-policy to switch the alias directly.`
        );
      }
      host.logger.warn(
        mask(
          `${logicalId}: on the rollback, ${tooLong}; the alias is switched directly, without the gradual shift and with its hooks skipped.`
        )
      );
      return 'none';
    }

    const content = aliasAppSpec(
      logicalId,
      functionName,
      aliasName,
      currentVersion,
      targetVersion,
      policy
    );
    let deploymentId: string;
    try {
      deploymentId = await createDeployment(clients, host, policy, content, logicalId, mask);
    } catch (error) {
      // AWS error text can quote the caller's principal and is persisted in events: mask it.
      throw refuse(
        `CodeDeploy did not start the deployment on deployment group ${policy.deploymentGroupName}: ${maskCallerIdentity(describeAwsFailure(error).detail)}`,
        error
      );
    }
    host.startedAliasDeployments.set(physicalId, deploymentId);
    host.logger.info(
      mask(
        `${logicalId}: UpdatePolicy ${CODEDEPLOY_ALIAS_POLICY_KEY}: CodeDeploy deployment ${deploymentId} started (version ${currentVersion} -> ${targetVersion}, deployment group ${policy.deploymentGroupName}).`
      )
    );
    // Wait even under --no-wait: the same deploy can delete the version still serving traffic.
    const capMs = deploymentWaitCapMs(resourceType, now() - startedAt);
    const ended = await waitForDeployment(
      clients,
      host,
      deploymentId,
      capMs,
      logicalId,
      mask,
      policy
    );
    if (ended.status === 'Succeeded') {
      host.logger.info(mask(`${logicalId}: CodeDeploy deployment ${deploymentId} succeeded.`));
      return 'shifted';
    }
    if (ended.status === 'timeout') {
      const stopped = await stopDeployment(clients, deploymentId, host, logicalId, mask);
      if (stopped) {
        await settleGroup(
          clients,
          policy,
          host,
          logicalId,
          mask,
          settleWaitCapMs(resourceType, now() - startedAt)
        );
      }
      throw fail(
        `CodeDeploy deployment ${deploymentId} did not finish within ${formatDuration(capMs)} and ${stopped ? 'was stopped' : 'could not be confirmed stopped (check aws deploy get-deployment)'}. Raise the limit with --resource-timeout ${resourceType}=<duration>.`
      );
    }
    await settleGroup(
      clients,
      policy,
      host,
      logicalId,
      mask,
      settleWaitCapMs(resourceType, now() - startedAt)
    );
    const after = await liveAliasState(clients, functionName, aliasName);
    throw fail(
      `CodeDeploy deployment ${deploymentId} ended ${ended.status}${ended.reason !== undefined ? `: ${maskCallerIdentity(ended.reason)}` : ''}. ` +
        (after === undefined
          ? 'cdkd could not read the alias afterwards.'
          : `The alias serves version ${after.version ?? 'unknown'}${after.weighted ? ', with traffic still split across versions' : ''}.`)
    );
  } finally {
    clients.destroy();
  }
}

const UNREADABLE = Symbol('unreadable');

async function trafficShiftMs(
  clients: CodeDeployAliasClients,
  policy: AliasDeploymentPolicy,
  host: CodeDeployAliasHost,
  logicalId: string,
  mask: MaskerFn
): Promise<number | undefined> {
  try {
    const group = (await clients.codeDeploy.send(
      new clients.commands.GetDeploymentGroup({
        applicationName: policy.applicationName,
        deploymentGroupName: policy.deploymentGroupName,
      })
    )) as { deploymentGroupInfo?: { deploymentConfigName?: unknown } };
    const configName = nonEmptyString(group.deploymentGroupInfo?.deploymentConfigName);
    if (configName === undefined) return undefined;
    const config = (await clients.codeDeploy.send(
      new clients.commands.GetDeploymentConfig({ deploymentConfigName: configName })
    )) as { deploymentConfigInfo?: { trafficRoutingConfig?: Record<string, unknown> } };
    return trafficRoutingMs(config.deploymentConfigInfo?.trafficRoutingConfig);
  } catch (error) {
    host.logger.warn(
      mask(
        `${logicalId}: cdkd could not read deployment group ${policy.deploymentGroupName}'s configuration, so it does not check the deployment fits the resource timeout: ${maskCallerIdentity(describeAwsFailure(error).detail)}`
      )
    );
    return undefined;
  }
}

export function trafficRoutingMs(config: Record<string, unknown> | undefined): number | undefined {
  if (!isObject(config)) return undefined;
  const positive = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
  if (config['type'] === 'AllAtOnce') return 0;
  if (config['type'] === 'TimeBasedCanary') {
    const canary = config['timeBasedCanary'] as Record<string, unknown> | undefined;
    const interval = positive(canary?.['canaryInterval']);
    return interval === undefined ? undefined : interval * 60_000;
  }
  if (config['type'] === 'TimeBasedLinear') {
    const linear = config['timeBasedLinear'] as Record<string, unknown> | undefined;
    const interval = positive(linear?.['linearInterval']);
    const percentage = positive(linear?.['linearPercentage']);
    if (interval === undefined || percentage === undefined) return undefined;
    return (Math.ceil(100 / percentage) - 1) * interval * 60_000;
  }
  return undefined;
}

async function clearRoutingConfig(
  clients: CodeDeployAliasClients,
  functionName: string,
  aliasName: string,
  fail: (text: string, cause?: unknown) => ProvisioningError
): Promise<void> {
  try {
    await clients.lambda.send(
      new clients.commands.UpdateAlias({
        FunctionName: functionName,
        Name: aliasName,
        RoutingConfig: { AdditionalVersionWeights: {} },
      })
    );
  } catch (error) {
    throw fail(
      `the alias still splits traffic from a stopped CodeDeploy deployment, and clearing it failed: ${maskCallerIdentity(describeAwsFailure(error).detail)}`,
      error
    );
  }
}

async function activeDeployments(
  clients: CodeDeployAliasClients,
  policy: AliasDeploymentPolicy,
  mask: MaskerFn,
  host: CodeDeployAliasHost,
  logicalId: string
): Promise<string[] | typeof UNREADABLE> {
  try {
    const ids: string[] = [];
    let nextToken: string | undefined;
    for (let page = 0; page < 20; page++) {
      const response = (await clients.codeDeploy.send(
        new clients.commands.ListDeployments({
          applicationName: policy.applicationName,
          deploymentGroupName: policy.deploymentGroupName,
          includeOnlyStatuses: ACTIVE_DEPLOYMENT_STATUSES,
          ...(nextToken !== undefined && { nextToken }),
        })
      )) as { deployments?: unknown; nextToken?: unknown };
      if (Array.isArray(response.deployments)) {
        ids.push(...response.deployments.filter((id): id is string => typeof id === 'string'));
      }
      nextToken = nonEmptyString(response.nextToken);
      if (nextToken === undefined) return ids;
    }
    return UNREADABLE;
  } catch (error) {
    host.logger.debug(
      mask(
        `ListDeployments for ${logicalId} failed: ${maskCallerIdentity(describeAwsFailure(error).detail)}`
      )
    );
    return UNREADABLE;
  }
}

async function activeIds(...args: Parameters<typeof activeDeployments>): Promise<string[]> {
  const active = await activeDeployments(...args);
  return active === UNREADABLE ? [] : active;
}

async function deployedAppSpec(
  clients: CodeDeployAliasClients,
  deploymentId: string
): Promise<string | undefined> {
  try {
    const { deploymentInfo: info } = (await clients.codeDeploy.send(
      new clients.commands.GetDeployment({ deploymentId })
    )) as { deploymentInfo?: { revision?: { appSpecContent?: { content?: string } } } };
    return info?.revision?.appSpecContent?.content;
  } catch {
    return undefined;
  }
}

const CREATE_ATTEMPTS = 3;

async function createDeployment(
  clients: CodeDeployAliasClients,
  host: CodeDeployAliasHost,
  policy: AliasDeploymentPolicy,
  content: string,
  logicalId: string,
  mask: MaskerFn
): Promise<string> {
  const sha256 = createHash('sha256').update(content).digest('hex');
  let answerLost = false;
  for (let attempt = 1; ; attempt++) {
    try {
      const response = (await clients.codeDeploy.send(
        withReplayEvidence(
          new clients.commands.CreateDeployment({
            applicationName: policy.applicationName,
            deploymentGroupName: policy.deploymentGroupName,
            revision: { revisionType: 'AppSpecContent', appSpecContent: { content, sha256 } },
          }) as object
        )
      )) as { deploymentId?: unknown };
      const id = nonEmptyString(response.deploymentId);
      if (id === undefined) throw new Error('CreateDeployment returned no deploymentId');
      return id;
    } catch (error) {
      answerLost ||= isAmbiguousOutcomeError(error) || hasReplayMayCollide(error);
      if (answerLost && (error as Error).name === 'DeploymentLimitExceededException') {
        // The one deployment a group runs at a time may be what an earlier attempt started.
        const [running, ...others] = await activeIds(clients, policy, mask, host, logicalId);
        if (running !== undefined && others.length === 0) {
          const revision = await deployedAppSpec(clients, running);
          if (revision === content) return running;
        }
      }
      const transient = error instanceof Error && isRetryableTransientError(error, error.message);
      if (!transient || attempt >= CREATE_ATTEMPTS) throw error;
      await deadlineRetrySleep(2_000 * attempt, error, (ms) => host.sleep(ms));
    }
  }
}

async function readDeployment(
  clients: CodeDeployAliasClients,
  deploymentId: string
): Promise<{ status: string | undefined; reason: string | undefined } | undefined> {
  try {
    const response = (await clients.codeDeploy.send(
      new clients.commands.GetDeployment({ deploymentId })
    )) as {
      deploymentInfo?: { status?: unknown; errorInformation?: { message?: unknown } };
    };
    const info = response.deploymentInfo;
    return {
      status: typeof info?.status === 'string' ? info.status : undefined,
      reason: nonEmptyString(info?.errorInformation?.message),
    };
  } catch {
    return undefined;
  }
}

async function waitForDeployment(
  clients: CodeDeployAliasClients,
  host: CodeDeployAliasHost,
  deploymentId: string,
  capMs: number,
  logicalId: string,
  mask: MaskerFn,
  policy: AliasDeploymentPolicy
): Promise<{ status: string; reason?: string | undefined }> {
  const now = clockOf(host);
  const deadline = now() + capMs;
  const watch = startInterruptWatch(`The CodeDeploy deployment of Lambda alias ${logicalId}`);
  try {
    do {
      for (
        let slept = 0;
        slept < CODEDEPLOY_POLL_MS && (slept === 0 || now() < deadline);
        slept += 1_000
      ) {
        if (watch.isInterrupted()) {
          await stopOnInterrupt(clients, deploymentId, host, logicalId, mask, policy);
          throw watch.onInterrupted();
        }
        await host.sleep(1_000);
      }
      if (watch.isInterrupted()) {
        await stopOnInterrupt(clients, deploymentId, host, logicalId, mask, policy);
        throw watch.onInterrupted();
      }
      const read = await readDeployment(clients, deploymentId);
      if (read === undefined) {
        host.logger.debug(mask(`GetDeployment ${deploymentId} for ${logicalId} failed`));
        continue;
      }
      if (read.status === 'Succeeded' || read.status === 'Failed' || read.status === 'Stopped') {
        return { status: read.status, reason: read.reason };
      }
    } while (now() < deadline);
  } finally {
    watch.dispose();
  }
  return { status: 'timeout' };
}

export const INTERRUPT_SETTLE_MS = 60_000;

async function stopOnInterrupt(
  clients: CodeDeployAliasClients,
  deploymentId: string,
  host: CodeDeployAliasHost,
  logicalId: string,
  mask: MaskerFn,
  policy: AliasDeploymentPolicy
): Promise<void> {
  if (await stopDeployment(clients, deploymentId, host, logicalId, mask)) {
    host.logger.info(
      mask(
        `${logicalId}: stopped CodeDeploy deployment ${deploymentId}; waiting up to ${INTERRUPT_SETTLE_MS / 1_000} seconds for its rollback.`
      )
    );
    await settleGroup(clients, policy, host, logicalId, mask, INTERRUPT_SETTLE_MS, false);
  }
}

async function stopDeployment(
  clients: CodeDeployAliasClients,
  deploymentId: string,
  host: CodeDeployAliasHost,
  logicalId: string,
  mask: MaskerFn
): Promise<boolean> {
  try {
    await clients.codeDeploy.send(
      new clients.commands.StopDeployment({ deploymentId, autoRollbackEnabled: true })
    );
    return true;
  } catch (error) {
    const name = (error as { name?: unknown } | null)?.name;
    if (name === 'DeploymentAlreadyCompletedException') return true;
    host.logger.warn(
      mask(
        `${logicalId}: StopDeployment ${deploymentId} failed: ${maskCallerIdentity(describeAwsFailure(error).detail)}`
      )
    );
    return false;
  }
}

async function settleGroup(
  clients: CodeDeployAliasClients,
  policy: AliasDeploymentPolicy,
  host: CodeDeployAliasHost,
  logicalId: string,
  mask: MaskerFn,
  capMs: number,
  honorInterrupt = true
): Promise<void> {
  const now = clockOf(host);
  const deadline = now() + capMs;
  const watch = startInterruptWatch(`The CodeDeploy rollback wait of Lambda alias ${logicalId}`);
  try {
    for (;;) {
      if (honorInterrupt && watch.isInterrupted()) throw watch.onInterrupted();
      const active = await activeDeployments(clients, policy, mask, host, logicalId);
      if (active !== UNREADABLE && active.length === 0) return;
      if (now() + CODEDEPLOY_POLL_MS > deadline) break;
      await host.sleep(CODEDEPLOY_POLL_MS);
    }
  } finally {
    watch.dispose();
  }
  host.logger.warn(
    mask(
      `${logicalId}: deployment group ${policy.deploymentGroupName} still runs a deployment; continuing without waiting for it.`
    )
  );
}

async function liveAliasState(
  clients: CodeDeployAliasClients,
  functionName: string,
  aliasName: string,
  onError?: (error: unknown) => void
): Promise<{ version: string | undefined; weighted: boolean } | undefined> {
  try {
    const alias = (await clients.lambda.send(
      new clients.commands.GetAlias({ FunctionName: functionName, Name: aliasName })
    )) as { FunctionVersion?: unknown; RoutingConfig?: { AdditionalVersionWeights?: unknown } };
    const weights = alias.RoutingConfig?.AdditionalVersionWeights;
    return {
      version: versionText(alias.FunctionVersion),
      weighted: isObject(weights) && Object.keys(weights).length > 0,
    };
  } catch (error) {
    onError?.(error);
    return undefined;
  }
}

function formatDuration(ms: number): string {
  return ms >= 120_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms / 1_000)} seconds`;
}

export async function buildCodeDeployAliasClients(
  regionOf: () => Promise<string | undefined>
): Promise<CodeDeployAliasClients> {
  let region: string | undefined;
  try {
    region = canonicalizeRegion((await regionOf())?.trim());
  } catch {
    region = undefined;
  }
  if (region === undefined || region === '') {
    throw markRefusedBeforeApplying(
      markNonRetryable(
        new Error(
          "cdkd could not resolve the Cloud Control client's region, so it cannot address the CodeDeploy deployment. Re-run with --region set to the stack's region."
        )
      )
    );
  }
  const {
    CodeDeployClient,
    CreateDeploymentCommand,
    GetDeploymentCommand,
    GetDeploymentConfigCommand,
    GetDeploymentGroupCommand,
    ListDeploymentsCommand,
    StopDeploymentCommand,
  } = await import('@aws-sdk/client-codedeploy');
  const { LambdaClient, GetAliasCommand, UpdateAliasCommand } =
    await import('@aws-sdk/client-lambda');
  const codeDeploy = new CodeDeployClient({ ...ambientClientDefaults(), region });
  const lambda = new LambdaClient({ ...ambientClientDefaults(), region });
  return {
    codeDeploy: codeDeploy as unknown as SendClient,
    lambda: lambda as unknown as SendClient,
    commands: {
      GetAlias: GetAliasCommand as never,
      UpdateAlias: UpdateAliasCommand as never,
      GetDeploymentGroup: GetDeploymentGroupCommand as never,
      GetDeploymentConfig: GetDeploymentConfigCommand as never,
      ListDeployments: ListDeploymentsCommand as never,
      CreateDeployment: CreateDeploymentCommand as never,
      GetDeployment: GetDeploymentCommand as never,
      StopDeployment: StopDeploymentCommand as never,
    },
    destroy() {
      codeDeploy.destroy();
      lambda.destroy();
    },
  };
}
