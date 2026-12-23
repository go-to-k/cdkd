import {
  CreateHttpNamespaceCommand,
  CreatePrivateDnsNamespaceCommand,
  CreatePublicDnsNamespaceCommand,
  UpdateHttpNamespaceCommand,
  UpdatePrivateDnsNamespaceCommand,
  UpdatePublicDnsNamespaceCommand,
  DeleteNamespaceCommand,
  DuplicateRequest,
  GetNamespaceCommand,
  GetOperationCommand,
  NamespaceNotFound,
  ResourceInUse,
  type ServiceDiscoveryClient,
  type HttpNamespaceChange,
  type PrivateDnsNamespaceChange,
  type PublicDnsNamespaceChange,
  type Tag,
} from '@aws-sdk/client-servicediscovery';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { withRetry } from '../../../deployment/retry.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import type {
  ResourceCreateResult,
  ResourceUpdateResult,
  SecretMasker,
} from '../../../types/resource.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import type { ServiceDiscoveryProvider } from '../servicediscovery-provider.js';
import {
  PUBLIC_DNS_NAMESPACE_DEFAULT_SOA_TTL,
  PRIVATE_DNS_NAMESPACE_DEFAULT_SOA_TTL,
  markNotGoneOnNotFoundClass,
} from './shared.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';
import { sendDeleteOrJoin } from '../../final-snapshot/in-flight-delete.js';

export function namespaceCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>
): { tags: Tag[]; name: string; vpc: string } {
  const tags: Tag[] = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  const kind = resourceType.slice(resourceType.lastIndexOf(':') + 1);

  const name = properties['Name'] as string;
  const vpc = properties['Vpc'] as string;

  if (!name) {
    throw new ProvisioningError(
      `Name is required for ${kind} ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  if (resourceType === 'AWS::ServiceDiscovery::PrivateDnsNamespace' && !vpc) {
    throw new ProvisioningError(
      `Vpc is required for ${kind} ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  return { tags, name, vpc };
}

export async function createNamespace(
  this: ServiceDiscoveryProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  maskSecrets?: SecretMasker
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating private DNS namespace ${logicalId}`);
  const { tags, name, vpc } = namespaceCreatePreflight(logicalId, resourceType, properties);
  const client = this.getClient();

  const description = properties['Description'] as string | undefined;

  const inputProperties = this.extractSoaTtlProperties(properties);

  let createdNamespaceId: string | undefined;
  try {
    const response = await client.send(
      new CreatePrivateDnsNamespaceCommand({
        Name: name,
        Vpc: vpc,
        ...(description && { Description: description }),
        ...(tags.length > 0 && { Tags: tags }),
        ...(inputProperties && { Properties: inputProperties }),
      })
    );

    const operationId = response.OperationId;
    if (!operationId) {
      throw new Error('CreatePrivateDnsNamespace did not return OperationId');
    }

    const namespaceId = await this.pollOperation(operationId, logicalId, resourceType, maskSecrets);
    // pollOperation can fall back to the operation id, which delete() cannot take.
    if (namespaceId !== operationId) createdNamespaceId = namespaceId;

    const arn = await this.buildNamespaceArn(namespaceId);

    this.logger.debug(`Successfully created private DNS namespace ${logicalId}: ${namespaceId}`);

    return {
      physicalId: namespaceId,
      attributes: {
        Id: namespaceId,
        Arn: arn,
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown =
      error instanceof ProvisioningError
        ? error
        : this.wrapCaughtError(
            maskerOrIdentity(maskSecrets),
            error,
            (text) =>
              new ProvisioningError(
                `Failed to create private DNS namespace ${logicalId}: ${text}`,
                resourceType,
                logicalId,
                undefined,
                cause
              )
          );
    if (createdNamespaceId) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, createdNamespaceId);
    }
    throw thrown;
  }
}

/**
 * Description '' is sent on purpose to clear it; a removed Description or SOA TTL must be reset
 * explicitly since the change object merges.
 */
export async function updateNamespace(
  this: ServiceDiscoveryProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  maskSecrets?: SecretMasker
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating private DNS namespace ${logicalId}: ${physicalId}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  const client = this.getClient();

  const namespaceChange: PrivateDnsNamespaceChange = {};

  const description = properties['Description'] as string | undefined;
  if (description !== undefined) {
    namespaceChange.Description = description;
  }

  const soaProperties = this.resolveSoaTtlChange(
    properties,
    previousProperties,
    PRIVATE_DNS_NAMESPACE_DEFAULT_SOA_TTL
  );
  if (soaProperties) {
    namespaceChange.Properties = soaProperties;
  }

  try {
    if (Object.keys(namespaceChange).length > 0) {
      const response = await client.send(
        new UpdatePrivateDnsNamespaceCommand({
          Id: physicalId,
          Namespace: namespaceChange,
        })
      );

      const operationId = response.OperationId;
      if (operationId) {
        await this.pollOperation(operationId, logicalId, resourceType, maskSecrets);
      }
    } else {
      this.logger.debug(`No mutable namespace-body diff for PrivateDnsNamespace ${logicalId}`);
    }

    await this.syncNamespaceTags(
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties
    );

    this.logger.debug(`Successfully updated private DNS namespace ${logicalId}`);

    return { physicalId, wasReplaced: false };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update private DNS namespace ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export const NAMESPACE_DRAIN_RETRY = { maxRetries: 24, initialDelayMs: 3_000, maxDelayMs: 15_000 };
export const NAMESPACE_HAS_SERVICES = /has associated services/i;

/** `DuplicateRequest` can name any operation, so read that it is the delete of this namespace. */
async function namespaceDeleteStatus(
  client: ServiceDiscoveryClient,
  operationId: string | undefined,
  namespaceId: string
): Promise<'deleting' | 'unknown'> {
  if (operationId === undefined) return 'unknown';
  const { Operation: operation } = await client.send(
    new GetOperationCommand({ OperationId: operationId })
  );
  const deletesIt =
    operation?.Type === 'DELETE_NAMESPACE' &&
    ['SUBMITTED', 'PENDING', 'SUCCESS'].includes(operation.Status ?? '') &&
    operation.Targets?.['NAMESPACE'] === namespaceId;
  return deletesIt ? 'deleting' : 'unknown';
}

export async function deleteNamespace(
  this: ServiceDiscoveryProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting Cloud Map namespace ${logicalId}: ${physicalId}`);
  const client = this.getClient();

  try {
    // ECS Service Connect deletes its Cloud Map services asynchronously, so retry "has associated
    // services".
    const watch = startInterruptWatch(`Cloud Map namespace ${logicalId}`);
    try {
      await withRetry(
        async () => {
          let operationId: string | undefined;
          await sendDeleteOrJoin(
            async () => {
              try {
                operationId = (await client.send(new DeleteNamespaceCommand({ Id: physicalId })))
                  .OperationId;
              } catch (error) {
                if (error instanceof DuplicateRequest) operationId = error.DuplicateOperationId;
                throw error;
              }
            },
            {
              faults: ['DuplicateRequest'],
              isNotFound: (error) => error instanceof NamespaceNotFound,
              deletingStatuses: ['deleting'],
              readStatus: () => namespaceDeleteStatus(client, operationId, physicalId),
              assertRegion: async () =>
                assertRegionMatch(
                  await client.config.region(),
                  context?.expectedRegion,
                  resourceType,
                  logicalId,
                  physicalId
                ),
              sleep: deadlineSleep,
              logger: this.logger,
              what: `Cloud Map namespace ${logicalId}`,
            }
          );
          if (operationId) {
            await this.pollOperation(operationId, logicalId, resourceType);
          }
        },
        logicalId,
        {
          stopAtResourceDeadline: true,
          ...NAMESPACE_DRAIN_RETRY,
          isRetryable: (message, error) =>
            error instanceof ResourceInUse || NAMESPACE_HAS_SERVICES.test(message),
          logger: this.logger,
          isInterrupted: watch.isInterrupted,
          onInterrupted: watch.onInterrupted,
        }
      );
    } finally {
      watch.dispose();
    }

    this.logger.debug(`Successfully deleted Cloud Map namespace ${logicalId}`);
  } catch (error) {
    if (error instanceof NamespaceNotFound) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`Namespace ${physicalId} does not exist, skipping deletion`);
      return;
    }
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    const refused = markNotGoneOnNotFoundClass(
      error,
      this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete Cloud Map namespace ${logicalId}: ${text}`,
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

export async function createHttpNamespace(
  this: ServiceDiscoveryProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  maskSecrets?: SecretMasker
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating HTTP namespace ${logicalId}`);
  const { tags, name } = namespaceCreatePreflight(logicalId, resourceType, properties);
  const client = this.getClient();

  const description = properties['Description'] as string | undefined;

  let createdNamespaceId: string | undefined;
  try {
    const response = await client.send(
      new CreateHttpNamespaceCommand({
        Name: name,
        ...(description && { Description: description }),
        ...(tags.length > 0 && { Tags: tags }),
      })
    );

    const operationId = response.OperationId;
    if (!operationId) {
      throw new Error('CreateHttpNamespace did not return OperationId');
    }

    const namespaceId = await this.pollOperation(operationId, logicalId, resourceType, maskSecrets);
    if (namespaceId !== operationId) createdNamespaceId = namespaceId;
    const arn = await this.resolveNamespaceArn(namespaceId);

    this.logger.debug(`Successfully created HTTP namespace ${logicalId}: ${namespaceId}`);

    return {
      physicalId: namespaceId,
      attributes: {
        Id: namespaceId,
        Arn: arn,
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown =
      error instanceof ProvisioningError
        ? error
        : this.wrapCaughtError(
            maskerOrIdentity(maskSecrets),
            error,
            (text) =>
              new ProvisioningError(
                `Failed to create HTTP namespace ${logicalId}: ${text}`,
                resourceType,
                logicalId,
                undefined,
                cause
              )
          );
    if (createdNamespaceId) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, createdNamespaceId);
    }
    throw thrown;
  }
}

/** A removed Description is cleared with ''; the change object merges. */
export async function updateHttpNamespace(
  this: ServiceDiscoveryProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  maskSecrets?: SecretMasker
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating HTTP namespace ${logicalId}: ${physicalId}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  const client = this.getClient();

  const description = properties['Description'] as string | undefined;

  try {
    if (description !== undefined) {
      const namespaceChange: HttpNamespaceChange = {
        Description: description,
      };
      const response = await client.send(
        new UpdateHttpNamespaceCommand({
          Id: physicalId,
          Namespace: namespaceChange,
        })
      );

      const operationId = response.OperationId;
      if (operationId) {
        await this.pollOperation(operationId, logicalId, resourceType, maskSecrets);
      }
    }

    await this.syncNamespaceTags(
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties
    );

    this.logger.debug(`Successfully updated HTTP namespace ${logicalId}`);

    return { physicalId, wasReplaced: false };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update HTTP namespace ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function createPublicDnsNamespace(
  this: ServiceDiscoveryProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  maskSecrets?: SecretMasker
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating public DNS namespace ${logicalId}`);
  const { tags, name } = namespaceCreatePreflight(logicalId, resourceType, properties);
  const client = this.getClient();

  const description = properties['Description'] as string | undefined;

  const inputProperties = this.extractSoaTtlProperties(properties);

  let createdNamespaceId: string | undefined;
  try {
    const response = await client.send(
      new CreatePublicDnsNamespaceCommand({
        Name: name,
        ...(description && { Description: description }),
        ...(tags.length > 0 && { Tags: tags }),
        ...(inputProperties && { Properties: inputProperties }),
      })
    );

    const operationId = response.OperationId;
    if (!operationId) {
      throw new Error('CreatePublicDnsNamespace did not return OperationId');
    }

    const namespaceId = await this.pollOperation(operationId, logicalId, resourceType, maskSecrets);
    if (namespaceId !== operationId) createdNamespaceId = namespaceId;

    let arn: string | undefined;
    let hostedZoneId: string | undefined;
    try {
      const nsResp = await client.send(new GetNamespaceCommand({ Id: namespaceId }));
      arn = nsResp.Namespace?.Arn;
      hostedZoneId = nsResp.Namespace?.Properties?.DnsProperties?.HostedZoneId;
    } catch (err) {
      this.logger.debug(
        `GetNamespace(${namespaceId}) after create failed: ${describeAwsFailure(err).detail}`
      );
    }
    if (!arn) {
      arn = await this.buildNamespaceArn(namespaceId);
    }

    this.logger.debug(`Successfully created public DNS namespace ${logicalId}: ${namespaceId}`);

    return {
      physicalId: namespaceId,
      attributes: {
        Id: namespaceId,
        Arn: arn,
        ...(hostedZoneId && { HostedZoneId: hostedZoneId }),
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown =
      error instanceof ProvisioningError
        ? error
        : this.wrapCaughtError(
            maskerOrIdentity(maskSecrets),
            error,
            (text) =>
              new ProvisioningError(
                `Failed to create public DNS namespace ${logicalId}: ${text}`,
                resourceType,
                logicalId,
                undefined,
                cause
              )
          );
    if (createdNamespaceId) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, createdNamespaceId);
    }
    throw thrown;
  }
}

export async function updatePublicDnsNamespace(
  this: ServiceDiscoveryProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  maskSecrets?: SecretMasker
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating public DNS namespace ${logicalId}: ${physicalId}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  const client = this.getClient();

  const namespaceChange: PublicDnsNamespaceChange = {};

  const description = properties['Description'] as string | undefined;
  if (description !== undefined) {
    namespaceChange.Description = description;
  }

  const soaProperties = this.resolveSoaTtlChange(
    properties,
    previousProperties,
    PUBLIC_DNS_NAMESPACE_DEFAULT_SOA_TTL
  );
  if (soaProperties) {
    namespaceChange.Properties = soaProperties;
  }

  try {
    if (Object.keys(namespaceChange).length > 0) {
      const response = await client.send(
        new UpdatePublicDnsNamespaceCommand({
          Id: physicalId,
          Namespace: namespaceChange,
        })
      );

      const operationId = response.OperationId;
      if (operationId) {
        await this.pollOperation(operationId, logicalId, resourceType, maskSecrets);
      }
    }

    await this.syncNamespaceTags(
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties
    );

    this.logger.debug(`Successfully updated public DNS namespace ${logicalId}`);

    return { physicalId, wasReplaced: false };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update public DNS namespace ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}
