import type { ELBv2Provider } from '../elbv2-provider.js';
import { LambdaClient } from '@aws-sdk/client-lambda';
import {
  ElasticLoadBalancingV2Client,
  DescribeLoadBalancersCommand,
  DescribeTargetGroupsCommand,
  DescribeListenersCommand,
  type TargetDescription,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { RetryLogger } from '../../../deployment/retry.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { waitForLambdaFunctionActive } from '../custom-resource-provider.js';
import { CdkdError, ProvisioningError } from '../../../utils/error-handler.js';
import type { DeleteContext } from '../../region-check.js';
import {
  createMaskedRetryLogger,
  maskerOrIdentity,
  type MaskerFn,
} from '../../masked-retry-logger.js';
import type {
  ResourceCreateResult,
  ResourceUpdateResult,
  CreateContext,
  UpdateContext,
  SecretMasker,
  ResourceIdentityVerdict,
} from '../../../types/resource.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { isAuxiliaryFailure } from '../../auxiliary-failure.js';
import {
  wrapMaskedAwsError,
  markRedactedCause,
  relayedNameCollision,
} from '../../../deployment/retryable-errors.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { hasErrorName } from '../create-ownership.js';
import { loadBalancerNameFromArn, recordedNameMask, elbv2ArnScope } from './shared.js';
import { loadBalancerCreatePreflight } from './load-balancer.js';
import { targetGroupCreatePreflight } from './target-group.js';
import { listenerCreatePreflight } from './listener.js';

/** `build` must pass `error` as `cause` and be side-effect free: it runs twice. */
export function wrapCaughtError(
  this: ELBv2Provider,
  mask: MaskerFn,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
  this.logger.debug(mask(build(mask(failure.detail)).message));
  const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
  const wrapped = build(`${mask(failure.summary)}${relay}`);
  return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
}

export function getClient(this: ELBv2Provider): ElasticLoadBalancingV2Client {
  if (!this.elbv2Client) {
    this.elbv2Client = new ElasticLoadBalancingV2Client({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
  }
  return this.elbv2Client;
}

/** RegisterTargets rejects a Lambda still `Pending`, which the Lambda create can return. */
export async function waitForLambdaTargetsActive(
  this: ELBv2Provider,
  logicalId: string,
  targetType: unknown,
  targets: TargetDescription[]
): Promise<void> {
  if (targetType !== 'lambda') return;
  for (const target of targets) {
    const parts = typeof target.Id === 'string' ? target.Id.split(':') : [];
    if (parts[0] !== 'arn' || parts[2] !== 'lambda' || !parts[3]) {
      this.logger.debug(
        `Skipping the Active wait for target ${String(target.Id)} of ${logicalId}: not a Lambda function ARN`
      );
      continue;
    }
    const region = parts[3];
    let client = this.lambdaClients.get(region);
    if (!client) {
      client = new LambdaClient({ ...ambientClientDefaults(), region });
      this.lambdaClients.set(region, client);
    }
    const watch = startInterruptWatch(`ELBv2 TargetGroup ${logicalId} Lambda target wait`);
    const abort = new AbortController();
    const poll = setInterval(() => {
      if (watch.isInterrupted()) abort.abort();
    }, 1000);
    try {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      await waitForLambdaFunctionActive(client, target.Id as string, abort.signal);
    } catch (error) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      throw error;
    } finally {
      clearInterval(poll);
      watch.dispose();
    }
    this.logger.debug(`Lambda target ${target.Id} of ${logicalId} is Active`);
  }
}

export function maskedRetryLogger(
  this: ELBv2Provider,
  maskSecrets: SecretMasker | undefined
): RetryLogger {
  return createMaskedRetryLogger(this.logger, maskSecrets);
}

/**
 * Mask `error.message` alone, not the sentence: only a whole-value match catches secrets under 4
 * characters.
 */
export function maskErrorMessage(
  this: ELBv2Provider,
  error: unknown,
  maskSecrets: SecretMasker | undefined
): string {
  const mask = maskerOrIdentity(maskSecrets);
  return mask(describeAwsFailure(error).detail);
}

export function cleanupFailureText(
  this: ELBv2Provider,
  head: string,
  cleanupError: unknown,
  maskSecrets: SecretMasker | undefined
): string {
  const failure = describeAwsFailure(cleanupError);
  if (!failure.redacted) return `${this.maskErrorMessage(cleanupError, maskSecrets)}.`;
  const mask = maskerOrIdentity(maskSecrets);
  this.logger.debug(mask(`${head}${mask(failure.detail)}`));
  return mask(failure.summary);
}

/**
 * A journaled orphan's delete clears its only record, so only the type's not-found error NAME
 * means gone.
 */
export function isDeleteTargetGone(
  this: ELBv2Provider,
  error: unknown,
  context: DeleteContext | undefined,
  notFoundName: string
): boolean {
  return context?.failedCreateOrphan === true
    ? hasErrorName(error, [notFoundName])
    : this.isNotFoundError(error);
}

export function logDeleteTargetGone(
  this: ELBv2Provider,
  context: DeleteContext | undefined,
  what: string,
  physicalId: string,
  logicalId: string,
  debugText: string
): void {
  if (context?.failedCreateOrphan === true) {
    this.logger.info(
      safeMsg`  ${what} ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
    );
  } else {
    this.logger.debug(debugText);
  }
}

/**
 * Must make no AWS call: a destroy-then-create replacement runs it before deleting the old
 * resource.
 */
export function createPreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): void {
  switch (resourceType) {
    case 'AWS::ElasticLoadBalancingV2::LoadBalancer':
      loadBalancerCreatePreflight(logicalId, resourceType, properties, context);
      return;
    case 'AWS::ElasticLoadBalancingV2::TargetGroup':
      targetGroupCreatePreflight(logicalId, resourceType, properties, context);
      return;
    case 'AWS::ElasticLoadBalancingV2::Listener':
      listenerCreatePreflight(logicalId, resourceType, properties, context);
      return;
    default:
      return;
  }
}

export async function create(
  this: ELBv2Provider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  switch (resourceType) {
    case 'AWS::ElasticLoadBalancingV2::LoadBalancer':
      return this.createLoadBalancer(logicalId, resourceType, properties, context?.maskSecrets);
    case 'AWS::ElasticLoadBalancingV2::TargetGroup':
      return this.createTargetGroup(logicalId, resourceType, properties, context?.maskSecrets);
    case 'AWS::ElasticLoadBalancingV2::Listener':
      return this.createListener(
        logicalId,
        resourceType,
        properties,
        context?.maskSecrets,
        context?.replayingState === true
      );
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId
      );
  }
}

export async function update(
  this: ELBv2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  try {
    return await this.applyUpdate(
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  } catch (error) {
    // Rethrow cdkd errors as is: the deploy engine matches ResourceUpdateNotSupportedError by
    // class.
    if (error instanceof CdkdError) throw error;
    const cause = error instanceof Error ? error : undefined;
    const mask =
      resourceType === 'AWS::ElasticLoadBalancingV2::LoadBalancer'
        ? recordedNameMask(
            context?.maskSecrets,
            previousProperties['Name'],
            loadBalancerNameFromArn(physicalId)
          )
        : maskerOrIdentity(context?.maskSecrets);
    throw this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update ELBv2 resource ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function applyUpdate(
  this: ELBv2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  switch (resourceType) {
    case 'AWS::ElasticLoadBalancingV2::LoadBalancer':
      return this.updateLoadBalancer(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context?.maskSecrets,
        context?.desiredFromAwsReadback === true
      );
    case 'AWS::ElasticLoadBalancingV2::TargetGroup':
      return this.updateTargetGroup(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context?.maskSecrets,
        context?.desiredFromAwsReadback === true
      );
    case 'AWS::ElasticLoadBalancingV2::Listener':
      return this.updateListener(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context
      );
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

export async function deleteImpl(
  this: ELBv2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  switch (resourceType) {
    case 'AWS::ElasticLoadBalancingV2::LoadBalancer':
      return this.deleteLoadBalancer(logicalId, physicalId, resourceType, context);
    case 'AWS::ElasticLoadBalancingV2::TargetGroup':
      return this.deleteTargetGroup(logicalId, physicalId, resourceType, context);
    case 'AWS::ElasticLoadBalancingV2::Listener':
      return this.deleteListener(logicalId, physicalId, resourceType, context);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

/** Compare ARNs, never names (names are reusable); answer `unknown` whenever unsure. */
export async function isSameResource(
  this: ELBv2Provider,
  journaledPhysicalId: string,
  record: { physicalId: string },
  resourceType: string,
  context: { expectedRegion: string }
): Promise<ResourceIdentityVerdict> {
  const journaledScope = elbv2ArnScope(resourceType, journaledPhysicalId);
  const recordScope = elbv2ArnScope(resourceType, record.physicalId);
  if (journaledScope === undefined || journaledScope !== recordScope) return 'unknown';
  if (journaledPhysicalId === record.physicalId) return 'same';
  if (journaledScope.split(':')[1] !== context.expectedRegion) return 'unknown';
  const clientRegion = await this.getClient().config.region();
  if (clientRegion !== context.expectedRegion) return 'unknown';
  if ((await this.readElbv2ArnIfExists(resourceType, record.physicalId)) !== record.physicalId) {
    return 'unknown';
  }
  const journaledLive = await this.readElbv2ArnIfExists(resourceType, journaledPhysicalId);
  if (journaledLive === record.physicalId) return 'same';
  return journaledLive === undefined || journaledLive === journaledPhysicalId
    ? 'different'
    : 'unknown';
}

/** Only the type's not-found error name means gone; "could not read" must throw. */
export async function readElbv2ArnIfExists(
  this: ELBv2Provider,
  resourceType: string,
  arn: string
): Promise<string | undefined> {
  let notFoundName: string;
  let read: () => Promise<Array<string | undefined> | undefined>;
  switch (resourceType) {
    case 'AWS::ElasticLoadBalancingV2::LoadBalancer':
      notFoundName = 'LoadBalancerNotFoundException';
      read = async () =>
        (
          await this.getClient().send(new DescribeLoadBalancersCommand({ LoadBalancerArns: [arn] }))
        ).LoadBalancers?.map((lb) => lb.LoadBalancerArn);
      break;
    case 'AWS::ElasticLoadBalancingV2::TargetGroup':
      notFoundName = 'TargetGroupNotFoundException';
      read = async () =>
        (
          await this.getClient().send(new DescribeTargetGroupsCommand({ TargetGroupArns: [arn] }))
        ).TargetGroups?.map((tg) => tg.TargetGroupArn);
      break;
    case 'AWS::ElasticLoadBalancingV2::Listener':
      notFoundName = 'ListenerNotFoundException';
      read = async () =>
        (
          await this.getClient().send(new DescribeListenersCommand({ ListenerArns: [arn] }))
        ).Listeners?.map((l) => l.ListenerArn);
      break;
    default:
      throw new Error(`No ELBv2 identity read for ${resourceType}`);
  }
  let arns: Array<string | undefined> | undefined;
  try {
    arns = await read();
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === notFoundName) return undefined;
    throw error;
  }
  const found = arns ?? [];
  if (found.length !== 1 || typeof found[0] !== 'string' || found[0] === '') {
    throw new Error('ELBv2 did not return exactly the resource asked for');
  }
  return found[0];
}

export function isNotFoundError(this: ELBv2Provider, error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = (error.message || '').toLowerCase();
  const name = (error as { name?: string }).name ?? '';
  return (
    message.includes('not found') ||
    message.includes('does not exist') ||
    name === 'LoadBalancerNotFoundException' ||
    name === 'TargetGroupNotFoundException' ||
    name === 'ListenerNotFoundException'
  );
}
