import {
  DeleteAccessLogSettingsCommand,
  DeleteRouteSettingsCommand,
  DeleteRouteRequestParameterCommand,
  TagResourceCommand,
  UntagResourceCommand,
  NotFoundException,
} from '@aws-sdk/client-apigatewayv2';
import { canonicalizeRegion, derivePartitionAndUrlSuffix } from '../../../utils/aws-partition.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { dynamicReferenceTokens, SECRET_MASK } from '../../../deployment/secret-redaction.js';
import { planTagDiff, tagMapAsList, tagPlanWarning } from '../../tag-list.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import { ApiGatewayV2Provider } from '../apigatewayv2-provider.js';
import type { TagChange } from './shared.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

/**
 * AWS re-validates required parameters on every subtype update, so send the declared map; never
 * send `{{resolve:` or `***` stand-ins.
 */
export function serviceIntegrationParameters(
  this: ApiGatewayV2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  sent: Record<string, string> | undefined
): Record<string, string> | undefined {
  if (sent == null) return undefined;
  const redacted = Object.keys(sent).filter((key) => {
    const value: unknown = sent[key];
    return (
      typeof value === 'string' &&
      (dynamicReferenceTokens(value).length > 0 || value === SECRET_MASK)
    );
  });
  if (redacted.length > 0) {
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`${logicalId} (${resourceType}): this update must re-send the service integration's RequestParameters (AWS re-validates the full mapping beside IntegrationSubtype), but the value of ${redacted.join(', ')} is a redacted secret reference that cdkd cannot send. The integration was not updated.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  return sent;
}

/** V2 Update APIs merge. Reset on removal only where CloudFormation does; it is per property. */
export function clearableUpdate<T>(
  this: ApiGatewayV2Provider,
  next: T | undefined,
  previous: T | undefined,
  resetValue: T
): { changed: boolean; value: T | undefined } {
  const resolved = next !== undefined ? next : previous !== undefined ? resetValue : undefined;
  const changed = resolved !== undefined && !this.deepEqual(resolved, previous);
  return { changed, value: resolved };
}

export function droppedKeys(
  this: ApiGatewayV2Provider,
  next: unknown,
  previous: unknown
): string[] {
  if (previous == null || typeof previous !== 'object' || Array.isArray(previous)) return [];
  const prevMap = previous as Record<string, unknown>;
  const nextMap =
    next != null && typeof next === 'object' && !Array.isArray(next)
      ? (next as Record<string, unknown>)
      : {};
  // `hasOwnProperty`, not `in`: keys like `constructor` resolve on the prototype chain.
  return Object.keys(prevMap).filter((key) => !Object.prototype.hasOwnProperty.call(nextMap, key));
}

/**
 * AWS merges struct members, so a dropped list must be sent as `[]` to clear it; CloudFormation
 * keeps dropped scalars.
 */
export function structWithDroppedListsCleared(
  this: ApiGatewayV2Provider,
  next: unknown,
  previous: unknown
): unknown {
  if (next == null || typeof next !== 'object' || Array.isArray(next)) return next;
  const result: Record<string, unknown> = { ...(next as Record<string, unknown>) };
  for (const key of this.droppedKeys(next, previous)) {
    if (Array.isArray((previous as Record<string, unknown>)[key])) result[key] = [];
  }
  return result;
}

/** NotFound counts as success: a re-run re-issues deletes that already applied. */
export async function sendTolerantOfNotFound(
  this: ApiGatewayV2Provider,
  send: () => Promise<unknown>
): Promise<void> {
  try {
    await send();
  } catch (error) {
    if (error instanceof NotFoundException) return;
    throw error;
  }
}

/** UpdateStage merges these two members, so removing them needs the dedicated Delete APIs. */
export async function applyStageRemovals(
  this: ApiGatewayV2Provider,
  apiId: string,
  stageName: string,
  accessLogRemoved: boolean,
  droppedRouteSettingKeys: readonly string[]
): Promise<void> {
  if (accessLogRemoved) {
    await this.sendTolerantOfNotFound(() =>
      this.getClient().send(
        new DeleteAccessLogSettingsCommand({ ApiId: apiId, StageName: stageName })
      )
    );
  }
  for (const routeKey of droppedRouteSettingKeys) {
    throwIfDeadlineExpired();
    await this.sendTolerantOfNotFound(() =>
      this.getClient().send(
        new DeleteRouteSettingsCommand({ ApiId: apiId, StageName: stageName, RouteKey: routeKey })
      )
    );
  }
}

export async function deleteRouteRequestParameters(
  this: ApiGatewayV2Provider,
  apiId: string,
  routeId: string,
  droppedKeys: readonly string[]
): Promise<void> {
  for (const key of droppedKeys) {
    throwIfDeadlineExpired();
    await this.sendTolerantOfNotFound(() =>
      this.getClient().send(
        new DeleteRouteRequestParameterCommand({
          ApiId: apiId,
          RouteId: routeId,
          RequestParameterKey: key,
        })
      )
    );
  }
}

/**
 * For `drift --revert`: these maps merge on AWS, so a dropped key is cleared only by sending it
 * with an empty-string value.
 */
export function mapWithRemovals(
  this: ApiGatewayV2Provider,
  next: unknown,
  previous: unknown
): Record<string, string> | undefined {
  if (this.deepEqual(next, previous)) return undefined;
  const nextMap = (next ?? {}) as Record<string, string>;
  const prevMap = (previous ?? {}) as Record<string, string>;
  const merged: Record<string, string> = { ...nextMap };
  for (const key of Object.keys(prevMap)) {
    if (!Object.hasOwn(nextMap, key)) merged[key] = '';
  }
  return merged;
}

/** A dropped key alone is not a change: CloudFormation keeps it. */
export function mapEntryAddedOrChanged(
  this: ApiGatewayV2Provider,
  next: unknown,
  previous: unknown
): boolean {
  if (next == null || typeof next !== 'object' || Array.isArray(next)) return false;
  const prevMap =
    previous != null && typeof previous === 'object' && !Array.isArray(previous)
      ? (previous as Record<string, unknown>)
      : {};
  return Object.entries(next as Record<string, unknown>).some(
    ([key, value]) =>
      !Object.prototype.hasOwnProperty.call(prevMap, key) || !this.deepEqual(value, prevMap[key])
  );
}

/**
 * AWS silently drops `TlsConfig` on public integrations. Warn, never throw: update may be a
 * state-record replay.
 */
export function warnTlsConfigIgnoredIfPublic(
  this: ApiGatewayV2Provider,
  logicalId: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks
): void {
  if (properties['TlsConfig'] != null && properties['ConnectionType'] !== 'VPC_LINK') {
    log.warn(
      `AWS::ApiGatewayV2::Integration ${logicalId}: TlsConfig is only honored on a ` +
        `VPC_LINK (private) integration — AWS silently ignores it on a public one, and ` +
        `the value will never be readable back from AWS.`
    );
  }
}

export function planTags(
  this: ApiGatewayV2Provider,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  physicalId: string,
  log: MaskedLogSinks
): TagChange {
  const desired = ApiGatewayV2Provider.desiredTags(
    properties['Tags'],
    resourceType,
    logicalId,
    physicalId
  );
  const plan = planTagDiff(tagMapAsList(previousProperties['Tags']), desired);
  const warning = tagPlanWarning(plan, resourceType, logicalId);
  if (warning !== undefined) log.warn(warning);
  const remove = plan.remove.filter((k) => !k.startsWith('aws:'));
  return {
    set: Object.fromEntries(plan.set),
    remove,
    changed: plan.set.size > 0 || remove.length > 0,
  };
}

export async function applyTagDiff(
  this: ApiGatewayV2Provider,
  path: string,
  change: TagChange
): Promise<void> {
  if (!change.changed) return;
  const region = await this.getClient().config.region();
  const { partition } = derivePartitionAndUrlSuffix(region);
  const resourceArn = `arn:${partition}:apigateway:${canonicalizeRegion(region)}::${path}`;
  if (change.remove.length > 0) {
    await this.getClient().send(
      new UntagResourceCommand({ ResourceArn: resourceArn, TagKeys: change.remove })
    );
  }
  if (Object.keys(change.set).length > 0) {
    await this.getClient().send(
      new TagResourceCommand({ ResourceArn: resourceArn, Tags: change.set })
    );
  }
}

export function deepEqual(this: ApiGatewayV2Provider, a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}
