import type { ApiGatewayProvider } from '../apigateway-provider.js';
import {
  CreateResourceCommand,
  DeleteResourceCommand,
  CreateDeploymentCommand,
  DeleteDeploymentCommand,
  UpdateDeploymentCommand,
  GetDeploymentsCommand,
  NotFoundException,
} from '@aws-sdk/client-api-gateway';
import type { CreateDeploymentCommandOutput } from '@aws-sdk/client-api-gateway';
import { safeStringify } from '../../../utils/aws-failure-text.js';
import {
  detachStackStages,
  stageReferenceRefusal,
  stageReferenceRemedy,
} from './stage-referent-detach.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { stringifyValue } from '../../../utils/stringify.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { markNotGone } from '../../not-gone.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
} from '../../../types/resource.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { revertReplacementRefusal } from '../../revert-no-replace.js';
import { redactedDeleteAddressFields } from '../../redacted-delete-address.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { injectiveKey } from '../../../state/record-keys.js';
import { collectOrphanIds, reportPossibleOrphans } from '../orphan-report.js';
import {
  isInsideWindow,
  replayedSendWindow,
  type AmbiguousCreateWindow,
} from '../ambiguous-create.js';
import { replacedDeleteFailureVerdict } from '../../../deployment/rollback-executor/replaced-survivor.js';
import {
  createDeploymentLatch,
  deploymentsCreatedByThisProcess,
  ORPHAN_LIST_PAGE_SIZE,
} from './shared.js';

/**
 * Must make no AWS call: a destroy-then-create replacement runs this before deleting the old
 * resource.
 */
export function createResourcePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): { restApiId: string; parentId: string; pathPart: string } {
  const restApiId = properties['RestApiId'] as string;
  const parentId = properties['ParentId'] as string;
  const pathPart = properties['PathPart'] as string;

  if (!restApiId || !parentId || !pathPart) {
    throw new ProvisioningError(
      `RestApiId, ParentId, and PathPart are required for API Gateway Resource ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  return { restApiId, parentId, pathPart };
}

export async function createResource(
  this: ApiGatewayProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<ResourceCreateResult> {
  log.debug(`Creating API Gateway Resource ${logicalId}`);

  const { restApiId, parentId, pathPart } = createResourcePreflight(
    logicalId,
    resourceType,
    properties
  );

  try {
    const createClient = await this.getCreateClient();
    const response = await createClient.send(
      new CreateResourceCommand({
        restApiId,
        parentId,
        pathPart,
      })
    );

    const resourceId = response.id!;
    log.debug(`Successfully created API Gateway Resource ${logicalId}: ${resourceId}`);

    return {
      physicalId: resourceId,
      attributes: {
        ResourceId: resourceId,
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create API Gateway Resource ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

export async function updateResource(
  this: ApiGatewayProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  log: MaskedLogSinks,
  driftRevert = false,
  replaceHooks?: Pick<UpdateContext, 'beforeReplace' | 'beforeOldDelete' | 'retainOldOnReplace'>
): Promise<ResourceUpdateResult> {
  log.debug(`Updating API Gateway Resource ${logicalId}: ${physicalId}`);

  const newPathPart = properties['PathPart'] as string;
  const oldPathPart = previousProperties['PathPart'] as string;

  if (newPathPart !== oldPathPart) {
    if (driftRevert) {
      throw revertReplacementRefusal(
        resourceType,
        logicalId,
        "its PathPart differs from the live resource's, and cdkd would re-create the resource to revert it"
      );
    }
    await replaceHooks?.beforeReplace?.('create-first');
    log.debug(
      `PathPart changed from "${log.value(oldPathPart)}" to "${log.value(newPathPart)}", replacing resource`
    );

    const createResult = await this.createResource(logicalId, resourceType, properties, log);
    const base = {
      physicalId: createResult.physicalId,
      wasReplaced: true as const,
      attributes: createResult.attributes ?? {},
    };
    if (replaceHooks?.retainOldOnReplace === true) return base;

    let orphanReason: string | undefined;
    let oldResourceSurvivor: 'kept' | 'unconfirmed' = 'unconfirmed';
    try {
      // A redacted RestApiId would return NotFound, which `deleteResource` reads as already
      // deleted.
      if (redactedDeleteAddressFields({ RestApiId: previousProperties['RestApiId'] }).length > 0) {
        orphanReason = `old API Gateway Resource ${physicalId} was not deleted: its recorded RestApiId is redacted`;
        oldResourceSurvivor = 'kept';
        log.warn(
          safeMsg`Old API Gateway Resource ${physicalId} was not deleted during replacement: its ` +
            `recorded RestApiId is redacted in state, which names no API. The old resource ` +
            `may be orphaned and require manual cleanup.`
        );
      } else {
        await replaceHooks?.beforeOldDelete?.(createResult);
        await this.deleteResource(logicalId, physicalId, resourceType, previousProperties, {
          maskSecrets: log.mask,
        });
      }
    } catch (error) {
      oldResourceSurvivor = replacedDeleteFailureVerdict(error);
      // The AWS delete error can quote the recorded RestApiId, and this reason leaves on the
      // update result, so mask it.
      orphanReason = log.mask(
        `old API Gateway Resource ${physicalId} could not be deleted: ${safeStringify(error)}`
      );
      log.warn(
        `Failed to delete old API Gateway Resource ${physicalId} during replacement: ${safeStringify(error)}. ` +
          `The old resource may be orphaned and require manual cleanup.`
      );
    }

    return orphanReason !== undefined
      ? {
          ...base,
          outcome: 'partial' as const,
          reason: orphanReason,
          ...(oldResourceSurvivor === 'kept' && { oldResourceSurvivor }),
        }
      : base;
  }

  return {
    physicalId,
    wasReplaced: false,
    attributes: {
      ResourceId: physicalId,
    },
  };
}

export async function deleteResource(
  this: ApiGatewayProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting API Gateway Resource ${logicalId}: ${physicalId}`);

  const restApiId = properties?.['RestApiId'] as string | undefined;

  if (!restApiId) {
    throw new ProvisioningError(
      `RestApiId is required to delete API Gateway Resource ${logicalId}`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  try {
    await this.apiGatewayClient.send(
      new DeleteResourceCommand({
        restApiId,
        resourceId: physicalId,
      })
    );

    this.logger.debug(`Successfully deleted API Gateway Resource ${logicalId}`);
  } catch (error) {
    if (error instanceof NotFoundException) {
      const clientRegion = await this.apiGatewayClient.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`API Gateway Resource ${physicalId} does not exist, skipping deletion`);
      return;
    }

    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapMaskedError(
      context?.maskSecrets ?? ((text) => text),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete API Gateway Resource ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Only the typed not-found above means already deleted; a wrapped name containing `NotFound`
    // must not read as gone.
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}

export function getResourceAttribute(
  this: ApiGatewayProvider,
  physicalId: string,
  _resourceType: string,
  attributeName: string
): Promise<unknown> {
  if (attributeName === 'ResourceId') {
    return Promise.resolve(physicalId);
  }

  return Promise.resolve(undefined);
}

/**
 * Must make no AWS call: a destroy-then-create replacement runs this before deleting the old
 * deployment.
 */
export function createDeploymentPreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): { restApiId: string } {
  const restApiId = properties['RestApiId'] as string;

  if (!restApiId) {
    throw new ProvisioningError(
      `RestApiId is required for API Gateway Deployment ${logicalId}`,
      resourceType,
      logicalId
    );
  }
  return { restApiId };
}

export async function createDeployment(
  this: ApiGatewayProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<ResourceCreateResult> {
  log.debug(`Creating API Gateway Deployment ${logicalId}`);

  const { restApiId } = createDeploymentPreflight(logicalId, resourceType, properties);

  try {
    const description = properties['Description'] as string | undefined;
    const reportOrphans = async (lookupWindow: AmbiguousCreateWindow): Promise<void> => {
      const aws = pasteableAwsCommand(log.mask);
      const regionArg = await this.orphanCommandRegionArg(aws);
      await reportPossibleOrphans(logicalId, lookupWindow, log, {
        action: 'CreateDeployment',
        listAction: 'GetDeployments',
        subject: `a deployment of REST API ${log.value(restApiId)}${description !== undefined ? ` described ${log.value(description)}` : ''}`,
        noun: 'deployment(s)',
        list: () =>
          collectOrphanIds(
            async (position) => {
              const page = await this.apiGatewayClient.send(
                new GetDeploymentsCommand({
                  restApiId,
                  limit: ORPHAN_LIST_PAGE_SIZE,
                  ...(position && { position }),
                })
              );
              return { items: page.items ?? [], next: page.position };
            },
            (d) =>
              d.id &&
              (d.description ?? '') === (description ?? '') &&
              isInsideWindow(d.createdDate, lookupWindow) &&
              !deploymentsCreatedByThisProcess.has(injectiveKey(restApiId, d.id))
                ? d.id
                : undefined
          ),
        inspect: (id) =>
          aws`aws apigateway get-deployment --rest-api-id ${restApiId} --deployment-id ${id}${regionArg}`.render(),
        remove: (id) =>
          aws`aws apigateway delete-deployment --rest-api-id ${restApiId} --deployment-id ${id}${regionArg}`.render(),
      });
    };
    const orphanWindow = createDeploymentLatch.take(logicalId);
    if (orphanWindow !== undefined) {
      await reportOrphans(orphanWindow);
    }
    const createClient = await this.getCreateClient();
    const attemptStartMs = Date.now();
    let response: CreateDeploymentCommandOutput;
    try {
      response = await createClient.send(new CreateDeploymentCommand({ restApiId, description }));
    } catch (error) {
      createDeploymentLatch.noteFailure(logicalId, error, attemptStartMs, orphanWindow);
      throw error;
    }

    const deploymentId = response.id!;
    deploymentsCreatedByThisProcess.add(injectiveKey(restApiId, deploymentId));
    const replayWindow = replayedSendWindow(response, attemptStartMs);
    if (replayWindow !== undefined) {
      await reportOrphans(replayWindow);
    }
    log.debug(`Successfully created API Gateway Deployment ${logicalId}: ${deploymentId}`);

    return {
      physicalId: deploymentId,
      attributes: {
        DeploymentId: deploymentId,
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create API Gateway Deployment ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

export async function updateDeployment(
  this: ApiGatewayProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<ResourceUpdateResult> {
  const restApiId = properties['RestApiId'] as string | undefined;
  if (!restApiId) {
    throw new ProvisioningError(
      `RestApiId is required to update API Gateway Deployment ${logicalId}`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  const newDesc = properties['Description'];
  const prevDesc = previousProperties['Description'];
  if ((newDesc ?? '') === (prevDesc ?? '')) {
    log.debug(`No changes detected for API Gateway Deployment ${logicalId}`);
    return { physicalId, wasReplaced: false };
  }

  log.debug(`Updating API Gateway Deployment ${logicalId}: ${physicalId}`);
  try {
    await this.apiGatewayClient.send(
      new UpdateDeploymentCommand({
        restApiId,
        deploymentId: physicalId,
        patchOperations: [
          {
            op: 'replace',
            path: '/description',
            value: newDesc !== undefined ? stringifyValue(newDesc) : '',
          },
        ],
      })
    );
    log.debug(`Successfully updated API Gateway Deployment ${logicalId}`);
    return { physicalId, wasReplaced: false };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update API Gateway Deployment ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function deleteDeployment(
  this: ApiGatewayProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting API Gateway Deployment ${logicalId}: ${physicalId}`);

  const restApiId = properties?.['RestApiId'] as string | undefined;

  if (!restApiId) {
    throw new ProvisioningError(
      `RestApiId is required to delete API Gateway Deployment ${logicalId}`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  const send = () =>
    this.apiGatewayClient.send(
      new DeleteDeploymentCommand({ restApiId, deploymentId: physicalId })
    );
  const referent = { kind: 'canary', id: physicalId, restApiId } as const;
  let remedy: string | undefined;
  try {
    try {
      await send();
    } catch (error) {
      const refusal = stageReferenceRefusal(error, 'canary');
      if (refusal === undefined) throw error;
      remedy = stageReferenceRemedy(referent, refusal, {
        stackDestroy: context?.stackDestroy === true,
        ...(context?.maskSecrets !== undefined && { maskSecrets: context.maskSecrets }),
      });
      const detached = await detachStackStages(this.apiGatewayClient, referent, this.logger).catch(
        () => {
          this.logger.warn(
            `Could not detach the canary deployment's stage before deleting it; see the delete error.`
          );
          return 0;
        }
      );
      if (detached === 0) throw error;
      await send();
    }

    this.logger.debug(`Successfully deleted API Gateway Deployment ${logicalId}`);
  } catch (error) {
    if (error instanceof NotFoundException) {
      const clientRegion = await this.apiGatewayClient.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`API Gateway Deployment ${physicalId} does not exist, skipping deletion`);
      return;
    }

    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapMaskedError(
      context?.maskSecrets ?? ((text) => text),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete API Gateway Deployment ${logicalId}: ${text}` +
            (remedy !== undefined && stageReferenceRefusal(error, 'canary') ? ` ${remedy}` : ''),
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Only the typed not-found above means already deleted; a wrapped name containing `NotFound`
    // must not read as gone.
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}

export function getDeploymentAttribute(
  this: ApiGatewayProvider,
  physicalId: string,
  attributeName: string
): Promise<unknown> {
  if (attributeName === 'DeploymentId') {
    return Promise.resolve(physicalId);
  }

  return Promise.resolve(undefined);
}
