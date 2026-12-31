import type { RDSDBProxyProvider } from '../rds-dbproxy-provider.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import {
  ModifyDBProxyCommand,
  DescribeDBProxiesCommand,
  AddTagsToResourceCommand,
  RemoveTagsFromResourceCommand,
  type Tag,
} from '@aws-sdk/client-rds';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import {
  planTagDiff,
  tagPlanWarning,
  refuseMalformedDesiredTags,
  DBPROXY_TAG_OPTIONS,
  DBPROXY_TAGS_WHAT,
} from '../../tag-list.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { unchangedBehindSecretReference } from '../../secret-reference-immutable.js';
import {
  createMaskedLogSinks,
  maskerOrIdentity,
  withDerivedNameMasks,
  type MaskerFn,
} from '../../masked-retry-logger.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { injectiveKey } from '../../../state/record-keys.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import {
  POLL_TIMEOUT_MS,
  pauseBeforeNextPoll,
  RETAINED_ON_REMOVAL,
  CFN_KEEPS_ON_REMOVAL,
  authRemovalRefused,
  leavesProxyWithoutAuth,
} from './shared.js';
import { keptFields } from '../../kept-list-members.js';
import { waitReads } from '../../status-read-again.js';

export async function update(
  this: RDSDBProxyProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  refuseMalformedDesiredTags(
    properties['Tags'],
    resourceType,
    logicalId,
    physicalId,
    'Tags',
    DBPROXY_TAGS_WHAT,
    DBPROXY_TAG_OPTIONS
  );
  if (
    context?.replayingState !== true &&
    context?.desiredFromAwsReadback !== true &&
    this.removedRetained(properties, previousProperties, context).includes('Auth') &&
    authRemovalRefused(properties, previousProperties)
  ) {
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`${logicalId} (${resourceType}): Auth was removed from the template, but AWS requires Auth while DefaultAuthScheme is NONE or unset, and CloudFormation's update fails on the same change. Declare Auth again; nothing was changed.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  if (
    context?.replayingState !== true &&
    context?.desiredFromAwsReadback !== true &&
    leavesProxyWithoutAuth(properties, previousProperties)
  ) {
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`${logicalId} (${resourceType}): the update leaves the proxy with no Auth while DefaultAuthScheme is NONE or unset, and AWS requires Auth then. Declare Auth; nothing was changed.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }

  const client = this.getClient();
  const { mask } = withDerivedNameMasks(
    this.logger,
    createMaskedLogSinks(this.logger, context?.maskSecrets),
    [[previousProperties['DBProxyName'], physicalId]]
  );

  for (const field of [
    'DBProxyName',
    'EngineFamily',
    'VpcSubnetIds',
    'EndpointNetworkType',
    'TargetConnectionNetworkType',
  ]) {
    if (
      JSON.stringify(properties[field]) !== JSON.stringify(previousProperties[field]) &&
      !(await unchangedBehindSecretReference({
        resourceType,
        key: field,
        desired: properties[field],
        previous: previousProperties[field],
        physicalName: field === 'DBProxyName' ? physicalId : undefined,
        maskSecrets: context?.maskSecrets,
      }))
    ) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `${field} is immutable on AWS::RDS::DBProxy — destroy + redeploy to change it`
      );
    }
  }

  const input: Record<string, unknown> = { DBProxyName: physicalId };
  let hasModify = false;
  const mutableFields: Array<keyof typeof properties> = [
    'Auth',
    'DefaultAuthScheme',
    'RequireTLS',
    'IdleClientTimeout',
    'DebugLogging',
    'RoleArn',
    'VpcSecurityGroupIds',
  ];
  for (const key of mutableFields) {
    if (properties[key] === undefined) continue;
    if (JSON.stringify(properties[key]) !== JSON.stringify(previousProperties[key])) {
      const sdkKey = key === 'VpcSecurityGroupIds' ? 'SecurityGroups' : key;
      input[sdkKey] = properties[key];
      hasModify = true;
    }
  }

  if (hasModify) {
    this.logger.debug(
      `Updating DBProxy ${mask(physicalId)}: ${Object.keys(input)
        .filter((k) => k !== 'DBProxyName')
        .join(', ')}`
    );
    try {
      await client.send(new ModifyDBProxyCommand(input as never));
    } catch (error) {
      throw this.wrapCaughtError(error, 'UPDATE', resourceType, logicalId, physicalId, mask);
    }
    // Wait for `available`: a dependent's update or next modify fails with
    // InvalidDBProxyStateFault while `modifying`.
    await this.waitForAvailableAfterModify(physicalId, resourceType, logicalId, mask);
  }

  this.invalidateAttributeCache(physicalId);

  await this.applyTagDiff(
    physicalId,
    previousProperties['Tags'],
    properties['Tags'],
    resourceType,
    logicalId,
    mask
  );

  this.warnOnRetainedRemovals(logicalId, resourceType, properties, previousProperties, context);

  return { physicalId, wasReplaced: false, ...keptFields(resourceType, properties) };
}

export async function waitForAvailableAfterModify(
  this: RDSDBProxyProvider,
  physicalId: string,
  resourceType: string,
  logicalId: string,
  mask: (s: string) => string
): Promise<void> {
  const client = this.getClient();
  const deadline = Date.now() + sdkWaitCapMs('AWS::RDS::DBProxy', POLL_TIMEOUT_MS);
  let status: string | undefined;
  const reads = waitReads(this.logger, `DBProxy ${physicalId}`, 'ends-on-interrupt', mask);
  const watch = startInterruptWatch(mask(`DBProxy ${physicalId} wait after modify`));
  try {
    while (Date.now() < deadline) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      try {
        const describe = await reads.next(() =>
          client.send(new DescribeDBProxiesCommand({ DBProxyName: physicalId }))
        );
        const proxy = describe?.DBProxies?.[0];
        if (describe && !proxy) {
          throw new ProvisioningError(
            mask(`DBProxy ${physicalId} was not found while waiting for it after modify`),
            resourceType,
            logicalId,
            physicalId
          );
        }
        if (proxy) status = proxy.Status;
      } catch (error) {
        if (error instanceof ProvisioningError) throw error;
        throw this.wrapCaughtError(
          error,
          'UPDATE (poll)',
          resourceType,
          logicalId,
          physicalId,
          mask
        );
      }
      if (status === 'available') return;
      if (status === 'incompatible-network' || status === 'insufficient-resource-limits') {
        throw new ProvisioningError(
          mask(`DBProxy ${physicalId} entered terminal failure state after modify: ${status}`),
          resourceType,
          logicalId,
          physicalId
        );
      }
      if (!(await pauseBeforeNextPoll(deadline, watch))) break;
    }
  } finally {
    watch.dispose();
  }
  throw new ProvisioningError(
    mask(
      `Timed out waiting for DBProxy ${physicalId} to become available after modify (last status: ${status ?? 'unknown'})${reads.note()}`
    ),
    resourceType,
    logicalId,
    physicalId
  );
}

export function warnOnRetainedRemovals(
  this: RDSDBProxyProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): void {
  const retained = this.removedRetained(properties, previousProperties, context);
  if (retained.length === 0) return;
  const one = retained.length === 1;
  const names = `${one ? 'property' : 'properties'} ${retained.join(', ')}`;
  this.logger.warn(
    context?.replayingState === true
      ? safeMsg`${logicalId} (${resourceType}): ${names} ${one ? 'is' : 'are'} absent from the state being restored; ModifyDBProxy keeps a setting it is not sent, so the rollback leaves any value the failed deploy applied in place.`
      : retained.every((key) => CFN_KEEPS_ON_REMOVAL.has(key))
        ? safeMsg`${logicalId} (${resourceType}): ${names} ${one ? 'was' : 'were'} removed from the template and ${one ? 'keeps its' : 'keep their'} current AWS value, as CloudFormation leaves ${one ? 'it' : 'them'}; ModifyDBProxy keeps a setting it is not sent. Declare the property with the value you want to change it.`
        : safeMsg`${logicalId} (${resourceType}): ${names} ${one ? 'was' : 'were'} removed from the template; ModifyDBProxy keeps a setting it is not sent, so the proxy keeps its current value. Declare the property with the value you want to change it.`
  );
}

export function removedRetained(
  this: RDSDBProxyProvider,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): string[] {
  const removed = context?.removedProperties;
  const retained: string[] = [];
  for (const key of RETAINED_ON_REMOVAL) {
    const isRemoved =
      removed !== undefined
        ? removed.has(key)
        : previousProperties[key] !== undefined && properties[key] === undefined;
    if (isRemoved) retained.push(key);
  }
  return retained;
}

export async function applyTagDiff(
  this: RDSDBProxyProvider,
  physicalId: string,
  oldTags: unknown,
  newTags: unknown,
  resourceType: string,
  logicalId: string,
  maskSecrets?: MaskerFn
): Promise<void> {
  const plan = planTagDiff(oldTags, newTags, DBPROXY_TAG_OPTIONS);

  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(tagWarning);
  }
  if (plan.set.size === 0 && plan.remove.length === 0) return;

  const client = this.getClient();

  const arnCacheKey = injectiveKey(physicalId, 'DBProxyArn');
  let arn = this.attributeCache.get(arnCacheKey) as string | undefined;
  if (!arn) {
    try {
      const describe = await client.send(new DescribeDBProxiesCommand({ DBProxyName: physicalId }));
      arn = describe.DBProxies?.[0]?.DBProxyArn;
      if (arn) this.attributeCache.set(arnCacheKey, arn);
    } catch (error) {
      this.logger.debug(
        maskerOrIdentity(maskSecrets)(
          `Skipping tag diff for ${maskerOrIdentity(maskSecrets)(physicalId)} (no ARN): ${describeAwsFailure(error).detail}`
        )
      );
      return;
    }
  }
  if (!arn) return;

  const toRemove = plan.remove;
  const toAdd: Tag[] = [...plan.set].map(([Key, Value]) => ({ Key, Value }));

  if (toRemove.length > 0) {
    try {
      await client.send(
        new RemoveTagsFromResourceCommand({ ResourceName: arn, TagKeys: toRemove })
      );
    } catch (error) {
      throw this.wrapCaughtError(
        error,
        'UPDATE (remove tags)',
        resourceType,
        logicalId,
        physicalId,
        maskerOrIdentity(maskSecrets)
      );
    }
  }
  if (toAdd.length > 0) {
    try {
      await client.send(new AddTagsToResourceCommand({ ResourceName: arn, Tags: toAdd }));
    } catch (error) {
      throw this.wrapCaughtError(
        error,
        'UPDATE (add tags)',
        resourceType,
        logicalId,
        physicalId,
        maskerOrIdentity(maskSecrets)
      );
    }
  }
}
