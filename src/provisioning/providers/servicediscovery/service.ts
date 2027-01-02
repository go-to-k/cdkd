import { isDeepStrictEqual } from 'node:util';
import {
  TagResourceCommand,
  UntagResourceCommand,
  CreateServiceCommand,
  type CreateServiceCommandOutput,
  UpdateServiceCommand,
  DeleteServiceCommand,
  UpdateServiceAttributesCommand,
  DeleteServiceAttributesCommand,
  GetServiceCommand,
  ListInstancesCommand,
  NamespaceNotFound,
  ServiceNotFound,
  type DnsConfig,
  type DnsConfigChange,
  type HealthCheckCustomConfig,
  type HealthCheckConfig,
  type ServiceChange,
  type Tag,
  type ServiceTypeOption,
} from '@aws-sdk/client-servicediscovery';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { withRetry } from '../../../deployment/retry.js';
import { isInterruptedWaitError, startInterruptWatch } from '../../interrupt-watch.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { generatedNameFor } from '../../resource-name.js';
import { planTagDiff, tagPlanWarning, refuseMalformedDesiredTags } from '../../tag-list.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import type {
  ResourceCreateResult,
  ResourceUpdateResult,
  SecretMasker,
} from '../../../types/resource.js';
import { definedAttributes } from '../../attribute-map.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { detachKeptServiceHolders } from '../ecs/service-removal-keep.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import type { ServiceDiscoveryProvider } from '../servicediscovery-provider.js';
import {
  CREATE_SERVICE_NAMESPACE_LAG_MAX_RETRIES,
  CREATE_SERVICE_NAMESPACE_LAG_INITIAL_DELAY_MS,
  CREATE_SERVICE_NAMESPACE_LAG_MAX_DELAY_MS,
  CREATE_SERVICE_NAMESPACE_LAG_BACKOFF_SECONDS,
  sameAsRecorded,
  unappliedDnsConfigMembers,
  markNotGoneOnNotFoundClass,
} from './shared.js';
import {
  continueAfterDeadline,
  deadlineSleep,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { waitReads } from '../../status-read-again.js';

export function serviceCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>
): Tag[] {
  return refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
}

export async function createService(
  this: ServiceDiscoveryProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  maskSecrets?: SecretMasker
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating service discovery service ${logicalId}`);
  const tags = serviceCreatePreflight(logicalId, resourceType, properties);
  const client = this.getClient();

  const name =
    (properties['Name'] as string | undefined) ||
    generatedNameFor('AWS::ServiceDiscovery::Service', logicalId);
  const declaredDns = properties['DnsConfig'] as DnsConfig | undefined;
  // CreateService refuses a DnsConfig without records.
  const dnsConfig = declaresNoRecords(declaredDns) ? undefined : declaredDns;
  const namespaceId = (properties['NamespaceId'] ??
    (dnsConfig === undefined ? declaredDns?.NamespaceId : undefined)) as string | undefined;
  const description = properties['Description'] as string | undefined;
  const healthCheckCustomConfig = properties['HealthCheckCustomConfig'] as
    | HealthCheckCustomConfig
    | undefined;
  const healthCheckConfig = properties['HealthCheckConfig'] as HealthCheckConfig | undefined;
  const type = properties['Type'] as ServiceTypeOption | undefined;

  let leftBehindServiceId: string | undefined;
  try {
    // Cloud Map can answer NamespaceNotFound just after namespace creation; retrying only that
    // error cannot duplicate the service.
    const watch = startInterruptWatch(`Cloud Map service ${logicalId}`);
    let response: CreateServiceCommandOutput;
    try {
      response = await withRetry(
        () =>
          client.send(
            new CreateServiceCommand({
              Name: name,
              ...(namespaceId && { NamespaceId: namespaceId }),
              ...(description && { Description: description }),
              ...(dnsConfig && { DnsConfig: dnsConfig }),
              ...(healthCheckCustomConfig && {
                HealthCheckCustomConfig: healthCheckCustomConfig,
              }),
              ...(healthCheckConfig && { HealthCheckConfig: healthCheckConfig }),
              ...(tags.length > 0 && { Tags: tags }),
              ...(type && { Type: type }),
            })
          ),
        logicalId,
        {
          stopAtResourceDeadline: true,
          maxRetries: CREATE_SERVICE_NAMESPACE_LAG_MAX_RETRIES,
          initialDelayMs: CREATE_SERVICE_NAMESPACE_LAG_INITIAL_DELAY_MS,
          maxDelayMs: CREATE_SERVICE_NAMESPACE_LAG_MAX_DELAY_MS,
          isRetryable: (_text, error) => error instanceof NamespaceNotFound,
          logger: this.maskedRetryLogger(maskSecrets),
          isInterrupted: watch.isInterrupted,
          onInterrupted: watch.onInterrupted,
        }
      );
    } finally {
      watch.dispose();
    }

    const service = response.Service;
    if (!service || !service.Id) {
      throw new Error('CreateService did not return Service ID');
    }
    const serviceId = service.Id;
    leftBehindServiceId = serviceId;
    reportCreatedResource(logicalId, resourceType, serviceId);

    this.logger.debug(`Successfully created service discovery service ${logicalId}: ${serviceId}`);

    // CreateService does not accept ServiceAttributes; if that follow-up call fails, delete the
    // service.
    try {
      const attrs = this.normalizeServiceAttributes(properties['ServiceAttributes']);
      if (Object.keys(attrs).length > 0) {
        const watch = startInterruptWatch(`Cloud Map service ${logicalId} attributes`);
        try {
          await withRetry(
            () =>
              client.send(
                new UpdateServiceAttributesCommand({ ServiceId: serviceId, Attributes: attrs })
              ),
            logicalId,
            {
              stopAtResourceDeadline: true,
              logger: this.maskedRetryLogger(maskSecrets),
              isInterrupted: watch.isInterrupted,
              onInterrupted: watch.onInterrupted,
            }
          );
        } finally {
          watch.dispose();
        }
        this.logger.debug(
          `Applied ${Object.keys(attrs).length} ServiceAttribute(s) for ${logicalId}`
        );
      }
    } catch (innerError) {
      // An orphaned service blocks namespace deletion, so print its id before attempting the
      // cleanup.
      if (isInterruptedWaitError(innerError)) {
        this.logger.warn(
          maskerOrIdentity(maskSecrets)(
            `Interrupted after creating ServiceDiscovery Service ${logicalId} (${serviceId}) ` +
              `but before its ServiceAttributes were applied. Nothing in cdkd state refers to ` +
              `it, so cdkd is deleting it now — left behind it would fail the next deploy on a ` +
              `name collision AND block deletion of its namespace with ResourceInUse. If that ` +
              `delete fails, outside a rollback's re-create, the failed deploy's rollback journal records it for ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')}; otherwise remove it yourself: ` +
              `${pasteableAwsCommand(maskSecrets)`aws servicediscovery delete-service --id ${serviceId}`.render()}`
          )
        );
      }
      try {
        await continueAfterDeadline(async () => {
          await client.send(new DeleteServiceCommand({ Id: serviceId }));
          leftBehindServiceId = undefined;
          retractCreatedResource(logicalId, resourceType, serviceId);
          this.logger.debug(
            `Cleaned up partially-created ServiceDiscovery Service ${logicalId} (${serviceId}) after ServiceAttributes wiring failure`
          );
        });
      } catch (cleanupError) {
        const cleanupFailure = describeAwsFailure(cleanupError);
        const cleanupHead =
          `Failed to clean up partially-created ServiceDiscovery Service ${logicalId} ` +
          `(${serviceId}) after ServiceAttributes wiring failure: `;
        if (cleanupFailure.redacted) {
          this.logger.debug(
            maskerOrIdentity(maskSecrets)(`${cleanupHead}${cleanupFailure.detail}`)
          );
        }
        this.logger.warn(
          `${cleanupHead}` +
            `${cleanupFailure.redacted ? `${maskerOrIdentity(maskSecrets)(cleanupFailure.summary)} ` : `${this.maskErrorMessage(cleanupError, maskSecrets)}. `}Outside a rollback's re-create, the failed deploy's rollback ` +
            `journal records it for ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')}; otherwise delete it yourself ` +
            `before the next deploy: ` +
            `${pasteableAwsCommand(maskSecrets)`aws servicediscovery delete-service --id ${serviceId}`.render()}`
        );
      }
      // Mark as auxiliary: an "already exists" here is not the service's name collision.
      throw markAuxiliaryFailure(innerError, logicalId);
    }

    return {
      physicalId: serviceId,
      attributes: definedAttributes({
        Id: serviceId,
        Arn: service.Arn,
        Name: service.Name || name,
      }),
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    // Word without any not-found phrase: substring classifiers would read it.
    const retriedNote =
      error instanceof NamespaceNotFound
        ? ` (Cloud Map still rejected the namespace after ${CREATE_SERVICE_NAMESPACE_LAG_BACKOFF_SECONDS}s of retries)`
        : '';
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create service discovery service ${logicalId}${retriedNote}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
    if (leftBehindServiceId) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, leftBehindServiceId);
    }
    throw thrown;
  }
}

/**
 * UpdateService's ServiceChange replaces: omitted Description/HealthCheckConfig is cleared;
 * omitted DnsConfig is refused on a DNS service.
 */
export async function updateService(
  this: ServiceDiscoveryProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  maskSecrets?: SecretMasker,
  changedProperties?: ReadonlySet<string>,
  unsettledProperties?: ReadonlySet<string>
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating service discovery service ${logicalId}: ${physicalId}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  const client = this.getClient();

  const dnsRefusal = removedDnsRecordsRefusal(properties, previousProperties, changedProperties);
  if (dnsRefusal !== undefined) {
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`Cannot update service discovery service ${logicalId}: ` + dnsRefusal,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  const servicePlan = this.planServiceChange(properties, previousProperties, changedProperties);
  const serviceChange = servicePlan ?? {};

  const newAttrs = this.normalizeServiceAttributes(properties['ServiceAttributes']);
  const oldAttrs = this.normalizeServiceAttributes(previousProperties['ServiceAttributes']);
  const upsertAttrs: Record<string, string> = {};
  for (const [k, v] of Object.entries(newAttrs)) {
    if (oldAttrs[k] !== v) upsertAttrs[k] = v;
  }
  const removedAttrKeys = Object.keys(oldAttrs).filter((k) => !Object.hasOwn(newAttrs, k));

  const hasServiceChange = servicePlan !== undefined;
  const hasAttrUpsert = Object.keys(upsertAttrs).length > 0;
  const hasAttrRemove = removedAttrKeys.length > 0;

  const tagPlan = planTagDiff(previousProperties['Tags'], properties['Tags']);
  const hasTagChange = tagPlan.set.size > 0 || tagPlan.remove.length > 0;
  const tagWarning = tagPlanWarning(tagPlan, resourceType, logicalId);
  if (tagWarning !== undefined) this.logger.warn(tagWarning);

  const unapplied = unappliedDnsConfigMembers(properties, previousProperties, changedProperties);

  if (!hasServiceChange && !hasAttrUpsert && !hasAttrRemove && !hasTagChange) {
    this.logger.debug(`No mutable diff for ServiceDiscovery Service ${logicalId}, skipping update`);
    await this.warnUnappliedDnsConfigMembers(logicalId, physicalId, properties, unapplied);
    return { physicalId, wasReplaced: false, ...leftOutOf(properties) };
  }

  let serviceChangeRefused = false;
  let liveAfterRefusal: Record<string, unknown> | undefined;
  try {
    if (hasServiceChange) {
      let response: { OperationId?: string | undefined } = {};
      try {
        response = await client.send(
          new UpdateServiceCommand({
            Id: physicalId,
            Service: serviceChange,
          })
        );
      } catch (error) {
        if (!isApiOnlyNamespaceRefusal(error)) throw error;
        serviceChangeRefused = true;
        liveAfterRefusal = await readServiceChangeFields(client, physicalId);
        this.logger.warn(
          safeMsg`Cloud Map cannot update service ${logicalId}: it is in an HTTP (API-only) namespace, ` +
            'where AWS refuses UpdateService. Its Description, DnsConfig and HealthCheckConfig ' +
            'changes were not applied, as in CloudFormation, and the state record keeps only ' +
            'values AWS is seen to hold; replace the service to change them.'
        );
      }

      const operationId = response.OperationId;
      if (operationId) {
        await this.pollOperation(operationId, logicalId, resourceType, maskSecrets);
      }
    }

    if (hasAttrUpsert || hasAttrRemove) {
      const attrWatch = startInterruptWatch(`Cloud Map service ${logicalId} attributes`);
      try {
        if (hasAttrUpsert) {
          await withRetry(
            () =>
              client.send(
                new UpdateServiceAttributesCommand({
                  ServiceId: physicalId,
                  Attributes: upsertAttrs,
                })
              ),
            logicalId,
            {
              stopAtResourceDeadline: true,
              logger: this.maskedRetryLogger(maskSecrets),
              isInterrupted: attrWatch.isInterrupted,
              onInterrupted: attrWatch.onInterrupted,
            }
          );
          this.logger.debug(
            `Applied ${Object.keys(upsertAttrs).length} ServiceAttribute change(s) for ${logicalId}`
          );
        }

        if (hasAttrRemove) {
          await withRetry(
            () =>
              client.send(
                new DeleteServiceAttributesCommand({
                  ServiceId: physicalId,
                  Attributes: removedAttrKeys,
                })
              ),
            logicalId,
            // Mask: an attribute key can itself be a resolved secret.
            {
              stopAtResourceDeadline: true,
              logger: this.maskedRetryLogger(maskSecrets),
              isInterrupted: attrWatch.isInterrupted,
              onInterrupted: attrWatch.onInterrupted,
            }
          );
          this.logger.debug(
            `Removed ${removedAttrKeys.length} ServiceAttribute(s) for ${logicalId}`
          );
        }
      } finally {
        attrWatch.dispose();
      }
    }

    if (hasTagChange) {
      const arn = (await client.send(new GetServiceCommand({ Id: physicalId }))).Service?.Arn;
      if (!arn) {
        throw new ProvisioningError(
          safeMsg`Could not resolve the ARN of service discovery service ${logicalId}; its Tags were not updated`,
          resourceType,
          logicalId,
          physicalId
        );
      }
      if (tagPlan.remove.length > 0) {
        await client.send(new UntagResourceCommand({ ResourceARN: arn, TagKeys: tagPlan.remove }));
      }
      if (tagPlan.set.size > 0) {
        await client.send(
          new TagResourceCommand({
            ResourceARN: arn,
            Tags: [...tagPlan.set].map(([Key, Value]) => ({ Key, Value })),
          })
        );
      }
    }

    this.logger.debug(`Successfully updated service discovery service ${logicalId}`);
    await this.warnUnappliedDnsConfigMembers(logicalId, physicalId, properties, unapplied);

    if (serviceChangeRefused) {
      return {
        physicalId,
        wasReplaced: false,
        effectiveProperties: withServiceChangeKeysKept(
          properties,
          previousProperties,
          unsettledProperties,
          liveAfterRefusal
        ),
      };
    }
    return {
      physicalId,
      wasReplaced: false,
      ...(!hasServiceChange && leftOutOf(properties)),
    };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update service discovery service ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

const declaresNoRecords = (dns: DnsConfig | undefined): boolean =>
  Array.isArray(dns?.DnsRecords) && dns.DnsRecords.length === 0;

/** An empty list counts as none, as on create. */
function dnsRecordsOf(properties: Record<string, unknown>): DnsConfig['DnsRecords'] {
  const dns = properties['DnsConfig'] as DnsConfig | undefined;
  return declaresNoRecords(dns) ? undefined : dns?.DnsRecords;
}

/**
 * As CloudFormation: a change or removal of Description, HealthCheckConfig or DnsRecords sends the
 * declared model; else no UpdateService.
 */
export function planServiceChange(
  this: ServiceDiscoveryProvider,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  changedProperties: ReadonlySet<string> | undefined
): ServiceChange | undefined {
  // `changedProperties` is absent on rollback, drift revert and direct calls; compare the bags
  // then.
  const changed = (key: string): boolean =>
    changedProperties !== undefined
      ? changedProperties.has(key)
      : !sameAsRecorded(properties[key], previousProperties[key]);

  const change: ServiceChange = {};
  if (properties['Description'] !== undefined) {
    change.Description = properties['Description'] as string;
  }
  const desiredRecords = dnsRecordsOf(properties);
  const previousRecords = dnsRecordsOf(previousProperties);
  if (desiredRecords !== undefined) {
    const dnsChange: DnsConfigChange = { DnsRecords: desiredRecords };
    change.DnsConfig = dnsChange;
  }
  if (properties['HealthCheckConfig'] !== undefined) {
    change.HealthCheckConfig = properties['HealthCheckConfig'] as HealthCheckConfig;
  }

  if (changed('Description') || changed('HealthCheckConfig')) return change;
  if (
    (changedProperties === undefined || changedProperties.has('DnsConfig')) &&
    !sameAsRecorded(desiredRecords, previousRecords)
  ) {
    return change;
  }
  return undefined;
}

export function removedDnsRecordsRefusal(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  changedProperties: ReadonlySet<string> | undefined
): string | undefined {
  if (changedProperties !== undefined && !changedProperties.has('DnsConfig')) return undefined;
  const desiredRecords = dnsRecordsOf(properties);
  const previousRecords = dnsRecordsOf(previousProperties);
  if (desiredRecords !== undefined || previousRecords === undefined) return undefined;
  return (
    'its DnsConfig (or DnsConfig.DnsRecords) was removed, but Cloud Map cannot take the DNS ' +
    'configuration away from an existing DNS service. Keep DnsConfig in the template, or ' +
    'replace the service, for example by giving it a new Name.'
  );
}

/** Check the live service first: state records declared values that were never applied. */
export async function warnUnappliedDnsConfigMembers(
  this: ServiceDiscoveryProvider,
  logicalId: string,
  physicalId: string,
  properties: Record<string, unknown>,
  candidates: readonly string[]
): Promise<void> {
  if (candidates.length === 0) return;
  let members = candidates;
  try {
    const live = (await this.getClient().send(new GetServiceCommand({ Id: physicalId }))).Service;
    const dns = properties['DnsConfig'] as DnsConfig;
    const desired: Record<string, unknown> = {
      NamespaceId: dns.NamespaceId ?? properties['NamespaceId'],
      RoutingPolicy: dns.RoutingPolicy,
    };
    const held: Record<string, unknown> = {
      NamespaceId: live?.NamespaceId ?? live?.DnsConfig?.NamespaceId,
      RoutingPolicy: live?.DnsConfig?.RoutingPolicy,
    };
    members = candidates.filter((m) => desired[m] === undefined || desired[m] !== held[m]);
  } catch {
    this.logger.debug(
      safeMsg`Could not read service discovery service ${logicalId} back to confirm its DnsConfig; warning unconfirmed`
    );
  }
  if (members.length === 0) return;
  const paths = members.map((m) => `DnsConfig.${m}`).join(' and ');
  const [it, value] = members.length > 1 ? ['them', 'values'] : ['it', 'value'];
  const remedy = members.includes('NamespaceId')
    ? 'To move the service, declare the namespace in the top-level NamespaceId: a change there replaces the service.'
    : 'To change it, replace the service, for example by giving it a new Name.';
  this.logger.warn(
    safeMsg`${logicalId} (AWS::ServiceDiscovery::Service): ${paths} changed, but Cloud Map cannot change ${it} on an existing service, so the service keeps its current ${value}, as CloudFormation does. ${remedy}`
  );
}

export async function deleteService(
  this: ServiceDiscoveryProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting service discovery service ${logicalId}: ${physicalId}`);
  const client = this.getClient();

  const detached = await detachKeptServiceHolders(
    { kind: 'registry', id: physicalId },
    client,
    this.logger
  );

  try {
    try {
      await client.send(new DeleteServiceCommand({ Id: physicalId }));
    } catch (error) {
      if (detached === 0 || !isRegisteredInstancesRefusal(error)) throw error;
      await waitForInstancesDrained(client, physicalId, logicalId, this.logger);
      throwIfDeadlineExpired(error);
      await client.send(new DeleteServiceCommand({ Id: physicalId }));
    }
    this.logger.debug(`Successfully deleted service discovery service ${logicalId}`);
  } catch (error) {
    if (error instanceof ServiceNotFound) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`Service ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const refused = markNotGoneOnNotFoundClass(
      error,
      this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete service discovery service ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      )
    );
    throw refused;
  }
}

function isRegisteredInstancesRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'ResourceInUse' &&
    /contains registered instances/i.test(error.message)
  );
}

export const INSTANCE_DRAIN_BUDGET_MS = 10 * 60 * 1000;
export const INSTANCE_DRAIN_POLL_MS = 5000;

export async function waitForInstancesDrained(
  client: { send(command: ListInstancesCommand): Promise<{ Instances?: unknown[] }> },
  serviceId: string,
  logicalId: string,
  logger: { info(message: string): void; debug(message: string): void }
): Promise<void> {
  logger.info(
    safeMsg`${logicalId} (AWS::ServiceDiscovery::Service): waiting for the detached ECS service's tasks to deregister before deleting it`
  );
  const watch = startInterruptWatch(`the deregistration of ${logicalId}'s instances`);
  const reads = waitReads(logger, `Service ${logicalId} instances`, 'ends-on-interrupt');
  try {
    const deadline = Date.now() + INSTANCE_DRAIN_BUDGET_MS;
    for (;;) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      const page = await reads.next(() =>
        client.send(new ListInstancesCommand({ ServiceId: serviceId, MaxResults: 1 }))
      );
      if ((page && (page.Instances ?? []).length === 0) || Date.now() >= deadline) return;
      for (let waited = 0; waited < INSTANCE_DRAIN_POLL_MS; waited += 1000) {
        if (watch.isInterrupted()) throw watch.onInterrupted();
        await deadlineSleep(1000);
      }
    }
  } finally {
    watch.dispose();
  }
}

function isApiOnlyNamespaceRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'InvalidInput' &&
    /API-only namespace/i.test(error.message)
  );
}

const SERVICE_CHANGE_KEYS = ['Description', 'DnsConfig', 'HealthCheckConfig'] as const;

/** The declared ones, where an update left the service itself alone. */
function leftOutOf(properties: Record<string, unknown>): { leftOutProperties?: string[] } {
  const declared = SERVICE_CHANGE_KEYS.filter((key) => properties[key] !== undefined);
  return declared.length > 0 ? { leftOutProperties: declared } : {};
}

/** Neither side holds a record, and no setting both sides name differs. */
function sameRecordlessDnsConfig(
  recorded: Record<string, unknown>,
  live: Record<string, unknown>
): boolean {
  if (dnsRecordsOf(recorded) !== undefined || dnsRecordsOf(live) !== undefined) return false;
  const was = (recorded['DnsConfig'] ?? {}) as Record<string, unknown>;
  const now = (live['DnsConfig'] ?? {}) as Record<string, unknown>;
  return Object.keys(was).every(
    (key) => key === 'DnsRecords' || now[key] === undefined || isDeepStrictEqual(now[key], was[key])
  );
}

/**
 * Keep a recorded value only where AWS is seen to hold it; never copy the live value in, as it can
 * be a resolved secret.
 */
function withServiceChangeKeysKept(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  unsettledProperties: ReadonlySet<string> | undefined,
  live: Record<string, unknown> | undefined
): Record<string, unknown> {
  const kept: Record<string, unknown> = { ...properties };
  for (const key of SERVICE_CHANGE_KEYS) {
    const recordedIsLive =
      Object.hasOwn(previousProperties, key) &&
      !unsettledProperties?.has(key) &&
      live !== undefined &&
      (isDeepStrictEqual(live[key], previousProperties[key]) ||
        (key === 'DnsConfig' && sameRecordlessDnsConfig(previousProperties, live)));
    if (recordedIsLive) kept[key] = structuredClone(previousProperties[key]);
    else delete kept[key];
  }
  return kept;
}

async function readServiceChangeFields(
  client: ReturnType<ServiceDiscoveryProvider['getClient']>,
  serviceId: string
): Promise<Record<string, unknown> | undefined> {
  try {
    const service = (await client.send(new GetServiceCommand({ Id: serviceId }))).Service;
    if (!service) return undefined;
    const live: Record<string, unknown> = {};
    for (const key of SERVICE_CHANGE_KEYS) {
      if (service[key] !== undefined) live[key] = service[key];
    }
    return live;
  } catch {
    return undefined;
  }
}
