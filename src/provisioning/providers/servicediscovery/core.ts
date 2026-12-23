import {
  ServiceDiscoveryClient,
  TagResourceCommand,
  UntagResourceCommand,
  GetNamespaceCommand,
  GetOperationCommand,
  type GetOperationCommandOutput,
  type Tag,
} from '@aws-sdk/client-servicediscovery';
import { sdkWaitPolls } from '../../resource-timeout-registry.js';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { describeAwsFailure, describeAwsStatusReason } from '../../../utils/aws-failure-text.js';
import type { RetryLogger } from '../../../deployment/retry.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { derivePartitionAndUrlSuffix } from '../../../utils/aws-partition.js';
import { planTagDiff, tagPlanWarning } from '../../tag-list.js';
import {
  createMaskedRetryLogger,
  maskerOrIdentity,
  type MaskerFn,
} from '../../masked-retry-logger.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import type { SecretMasker } from '../../../types/resource.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { isAuxiliaryFailure } from '../../auxiliary-failure.js';
import type { ServiceDiscoveryProvider } from '../servicediscovery-provider.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';
import { readsStatusAgain } from '../../status-read-again.js';

export function getClient(this: ServiceDiscoveryProvider): ServiceDiscoveryClient {
  if (!this.client) {
    this.client = new ServiceDiscoveryClient({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
  }
  return this.client;
}

export function getStsClient(this: ServiceDiscoveryProvider): STSClient {
  if (!this.stsClient) {
    this.stsClient = new STSClient({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
  }
  return this.stsClient;
}

export function maskedRetryLogger(
  this: ServiceDiscoveryProvider,
  maskSecrets: SecretMasker | undefined
): RetryLogger {
  return createMaskedRetryLogger(this.logger, maskSecrets);
}

export function maskErrorMessage(
  this: ServiceDiscoveryProvider,
  error: unknown,
  maskSecrets: SecretMasker | undefined
): string {
  const mask = maskerOrIdentity(maskSecrets);
  return mask(describeAwsFailure(error).detail);
}

/**
 * Persist only the AWS error class (text can name role ARNs). `build` runs twice: keep it
 * side-effect free and thread `cause`.
 */
export function wrapCaughtError(
  this: ServiceDiscoveryProvider,
  mask: MaskerFn,
  error: unknown,
  build: (maskedText: string) => ProvisioningError
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
  this.logger.debug(mask(build(mask(failure.detail)).message));
  const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
  const wrapped = build(`${mask(failure.summary)}${relay}`);
  return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
}

export function extractSoaTtlProperties(
  this: ServiceDiscoveryProvider,
  properties: Record<string, unknown>
): { DnsProperties: { SOA: { TTL: number } } } | undefined {
  const propsBag = properties['Properties'] as Record<string, unknown> | undefined;
  const dnsProps = propsBag?.['DnsProperties'] as Record<string, unknown> | undefined;
  const soa = dnsProps?.['SOA'] as { TTL?: number } | undefined;
  return soa?.TTL !== undefined ? { DnsProperties: { SOA: { TTL: Number(soa.TTL) } } } : undefined;
}

/** The update change object merges, so a removed TTL must be reset to the per-kind default. */
export function resolveSoaTtlChange(
  this: ServiceDiscoveryProvider,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  defaultTtl: number
): { DnsProperties: { SOA: { TTL: number } } } | undefined {
  const desired = this.extractSoaTtlProperties(properties);
  if (desired) return desired;
  const previous = this.extractSoaTtlProperties(previousProperties);
  if (previous) {
    return { DnsProperties: { SOA: { TTL: defaultTtl } } };
  }
  return undefined;
}

export async function resolveNamespaceArn(
  this: ServiceDiscoveryProvider,
  namespaceId: string
): Promise<string> {
  try {
    const resp = await this.getClient().send(new GetNamespaceCommand({ Id: namespaceId }));
    if (resp.Namespace?.Arn) return resp.Namespace.Arn;
  } catch (err) {
    this.logger.debug(
      `GetNamespace(${namespaceId}) failed while resolving ARN: ${describeAwsFailure(err).detail}`
    );
  }
  return this.buildNamespaceArn(namespaceId);
}

/**
 * TagResource is additive, so removed keys need UntagResource; failures must throw so state is not
 * saved as applied.
 */
export async function syncNamespaceTags(
  this: ServiceDiscoveryProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): Promise<void> {
  const plan = planTagDiff(previousProperties['Tags'], properties['Tags']);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(tagWarning);
  }
  const removedKeys = plan.remove;
  const tagsToAdd: Tag[] = [...plan.set].map(([Key, Value]) => ({ Key, Value }));
  const hasAdds = tagsToAdd.length > 0;

  if (removedKeys.length === 0 && !hasAdds) return;

  const arn = await this.resolveNamespaceArn(physicalId);

  if (removedKeys.length > 0) {
    await this.getClient().send(
      new UntagResourceCommand({ ResourceARN: arn, TagKeys: removedKeys })
    );
  }
  if (hasAdds) {
    await this.getClient().send(new TagResourceCommand({ ResourceARN: arn, Tags: tagsToAdd }));
  }
  this.logger.debug(`Updated tags for namespace ${logicalId} (${physicalId})`);
}

export function wrapOperationFailedError(
  this: ServiceDiscoveryProvider,
  mask: MaskerFn,
  logicalId: string,
  resourceType: string,
  operation: { ErrorCode?: string | undefined; ErrorMessage?: string | undefined } | undefined
): ProvisioningError {
  const reason = describeAwsStatusReason(
    { code: operation?.ErrorCode, message: operation?.ErrorMessage },
    'Unknown error'
  );
  const raw = new Error(reason.detail);
  const build = (text: string): ProvisioningError =>
    new ProvisioningError(
      `Operation failed for ${logicalId}: ${text}`,
      resourceType,
      logicalId,
      undefined,
      raw
    );
  if (!reason.redacted) return build(reason.detail);
  this.logger.debug(mask(build(mask(reason.detail)).message));
  return markRedactedCause(build(`${mask(reason.summary)}${relayedNameCollision(reason.detail)}`));
}

/**
 * Mask ErrorMessage here, raw: callers re-throw ProvisioningError unwrapped, and AWS echoes
 * resolved values back.
 */
export async function pollOperation(
  this: ServiceDiscoveryProvider,
  operationId: string,
  logicalId: string,
  resourceType: string,
  maskSecrets?: SecretMasker
): Promise<string> {
  const client = this.getClient();
  const maxAttempts = sdkWaitPolls(resourceType, 60, 10_000);
  let delay = 1000;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let result: GetOperationCommandOutput | undefined;
    try {
      result = await client.send(new GetOperationCommand({ OperationId: operationId }));
    } catch (error) {
      if (!readsStatusAgain(error, this.logger, `Cloud Map operation for ${logicalId}`))
        throw error;
    }

    const status = result?.Operation?.Status;

    if (status === 'SUCCESS') {
      const targets = result?.Operation?.Targets;
      if (targets) {
        return targets['NAMESPACE'] || targets['SERVICE'] || operationId;
      }
      return operationId;
    }

    if (status === 'FAIL') {
      throw this.wrapOperationFailedError(
        maskerOrIdentity(maskSecrets),
        logicalId,
        resourceType,
        result?.Operation
      );
    }

    await deadlineSleep(delay);
    delay = Math.min(delay * 2, 10000);
  }

  throw new ProvisioningError(
    `Operation timed out for ${logicalId} (operationId: ${operationId})`,
    resourceType,
    logicalId
  );
}

export async function buildNamespaceArn(
  this: ServiceDiscoveryProvider,
  namespaceId: string
): Promise<string> {
  const stsClient = this.getStsClient();
  const identity = await stsClient.send(new GetCallerIdentityCommand({}));
  const accountId = identity.Account || '';
  const region = await this.getClient().config.region();
  const { partition } = derivePartitionAndUrlSuffix(region);
  return `arn:${partition}:servicediscovery:${region}:${accountId}:namespace/${namespaceId}`;
}
