import {
  GlueClient,
  GetTagsCommand,
  CreateWorkflowCommand,
  UpdateWorkflowCommand,
  DeleteWorkflowCommand,
  GetWorkflowCommand,
  EntityNotFoundException,
} from '@aws-sdk/client-glue';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import {
  type CreateContext,
  type ResourceCreateResult,
  type ResourceUpdateResult,
  type ResourceImportInput,
  type ResourceImportResult,
  type UpdateContext,
  type ResourceNotFound,
  RESOURCE_NOT_FOUND,
} from '../../../types/resource.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { markNotGone } from '../../not-gone.js';
import { derivePartitionAndUrlSuffix } from '../../../utils/aws-partition.js';
import type { GlueWorkflowProvider } from '../glue-provider.js';
import {
  wrapGlueError,
  newGlueClients,
  glueOperationSinks,
  secretNamePairs,
  previousNamePairs,
} from './names.js';
import { desiredGlueTags, coerceNumber, applyGlueTagDiff } from './shared.js';
import { generatedNameFor } from '../../resource-name.js';
import { workflowReadResourceAbsence } from './absence.js';
import { WORKFLOW_KEYS } from './readback-keys.js';

export function workflowWrapMaskedError(
  this: GlueWorkflowProvider,
  mask: MaskerFn,
  error: unknown,
  build: (maskedText: string) => ProvisioningError
): ProvisioningError {
  return wrapGlueError(mask, (message) => this.logger.debug(message), error, build);
}

export function workflowGetClient(this: GlueWorkflowProvider): GlueClient {
  if (!this.client) {
    ({ client: this.client, createClient: this.createClient } = newGlueClients(
      this.providerRegion
    ));
  }
  return this.client;
}

export function workflowGetCreateClient(this: GlueWorkflowProvider): GlueClient {
  this.getClient();
  return this.createClient as GlueClient;
}

export function workflowCreatePreflight(
  this: GlueWorkflowProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
) {
  const name =
    (properties['Name'] as string | undefined) ??
    generatedNameFor('AWS::Glue::Workflow', logicalId);

  const tags = desiredGlueTags(properties['Tags'], resourceType, logicalId);
  return { name, tags };
}

export async function workflowCreate(
  this: GlueWorkflowProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const log = glueOperationSinks(
    this.logger,
    context?.maskSecrets,
    secretNamePairs([properties['Name']])
  );
  const { value: v } = log;
  log.debug(`Creating Glue Workflow ${logicalId}`);

  const { name, tags } = workflowCreatePreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  try {
    await this.getCreateClient().send(
      new CreateWorkflowCommand({
        Name: name,
        ...(properties['Description'] !== undefined && {
          Description: properties['Description'] as string,
        }),
        ...(properties['DefaultRunProperties'] !== undefined && {
          DefaultRunProperties: properties['DefaultRunProperties'] as Record<string, string>,
        }),
        ...(properties['MaxConcurrentRuns'] !== undefined && {
          MaxConcurrentRuns: coerceNumber(properties['MaxConcurrentRuns']) as number,
        }),
        ...(tags && { Tags: tags }),
      })
    );

    log.debug(`Successfully created Glue Workflow ${logicalId}: ${v(name)}`);
    return { physicalId: name, attributes: {} };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create Glue Workflow ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

export async function workflowUpdate(
  this: GlueWorkflowProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const log = glueOperationSinks(
    this.logger,
    context?.maskSecrets,
    previousNamePairs(physicalId, [previousProperties?.['Name']])
  );
  const { value: v } = log;
  log.debug(`Updating Glue Workflow ${logicalId}: ${v(physicalId)}`);
  desiredGlueTags(properties['Tags'], resourceType, logicalId, physicalId);

  try {
    // UpdateWorkflow clears omitted fields; never fill them from previousProperties.
    await this.getClient().send(
      new UpdateWorkflowCommand({
        Name: physicalId,
        ...(properties['Description'] !== undefined && {
          Description: properties['Description'] as string,
        }),
        ...(properties['DefaultRunProperties'] !== undefined && {
          DefaultRunProperties: properties['DefaultRunProperties'] as Record<string, string>,
        }),
        ...(properties['MaxConcurrentRuns'] !== undefined && {
          MaxConcurrentRuns: coerceNumber(properties['MaxConcurrentRuns']) as number,
        }),
      })
    );

    await applyGlueTagDiff(
      this.getClient(),
      () => this.buildWorkflowArn(physicalId),
      previousProperties['Tags'],
      properties['Tags'],
      resourceType,
      logicalId,
      log.warn
    );

    log.debug(`Successfully updated Glue Workflow ${logicalId}`);
    return { physicalId, wasReplaced: false };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update Glue Workflow ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function workflowDelete(
  this: GlueWorkflowProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting Glue Workflow ${logicalId}: ${physicalId}`);
  // The id is a name: check the region before any call, or a same-named workflow elsewhere gets
  // deleted.
  assertRegionMatch(
    context?.expectedRegion ? await this.getClient().config.region() : undefined,
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId,
    'pre-delete'
  );

  try {
    await this.getClient().send(new DeleteWorkflowCommand({ Name: physicalId }));
    this.logger.debug(`Successfully deleted Glue Workflow ${logicalId}`);
  } catch (error) {
    if (error instanceof EntityNotFoundException) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`Glue Workflow ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapMaskedError(
      context?.maskSecrets ?? ((text: string) => text),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete Glue Workflow ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Delete classifiers read `NotFound` as already deleted; only the typed not-found above means
    // gone.
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}

// eslint-disable-next-line @typescript-eslint/require-await -- explicit-override-only intentionally has no AWS calls
export async function workflowGetAttribute(
  this: GlueWorkflowProvider,
  physicalId: string,
  _resourceType: string,
  attributeName: string
): Promise<unknown> {
  if (attributeName === 'Id' || attributeName === 'Ref' || attributeName === 'Name') {
    return physicalId;
  }
  return undefined;
}

export async function workflowReadCurrentState(
  this: GlueWorkflowProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let workflow;
  try {
    const resp = await this.getClient().send(
      new GetWorkflowCommand({ Name: physicalId, IncludeGraph: false })
    );
    workflow = resp.Workflow;
  } catch (err) {
    if (err instanceof EntityNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!workflow) return undefined;

  const result: Record<string, unknown> = {
    Name: workflow.Name ?? physicalId,
    Description: workflow.Description ?? '',
    DefaultRunProperties: workflow.DefaultRunProperties ?? {},
  };

  if (workflow.MaxConcurrentRuns !== undefined) {
    result['MaxConcurrentRuns'] = workflow.MaxConcurrentRuns;
  }

  const arn = await this.buildWorkflowArn(physicalId);
  let tags: Array<{ Key: string; Value: string }> = [];
  try {
    const tagResp = await this.getClient().send(new GetTagsCommand({ ResourceArn: arn }));
    tags = normalizeAwsTagsToCfn(tagResp.Tags);
  } catch (err) {
    this.logger.debug(
      `GetTags failed for Glue Workflow ${physicalId}: ${describeAwsFailure(err).detail}`
    );
  }
  result['Tags'] = tags;

  return result;
}

export async function workflowImport(
  this: GlueWorkflowProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicitName = input.knownPhysicalId ?? (input.properties['Name'] as string | undefined);

  if (explicitName) {
    try {
      await this.getClient().send(new GetWorkflowCommand({ Name: explicitName }));
      return { physicalId: explicitName, attributes: {} };
    } catch (err) {
      if (err instanceof EntityNotFoundException) return null;
      throw err;
    }
  }

  // No aws:cdk:path tag lookup: AWS rejects `aws:` tags, so none can match.
  return null;
}

export async function buildWorkflowArn(
  this: GlueWorkflowProvider,
  workflowName: string
): Promise<string> {
  const region = await this.getRegion();
  const account = await this.getAccountId();
  const { partition } = derivePartitionAndUrlSuffix(region);
  return `arn:${partition}:glue:${region}:${account}:workflow/${workflowName}`;
}

export async function getRegion(this: GlueWorkflowProvider): Promise<string> {
  const region = await this.getClient().config.region();
  return region || this.providerRegion || 'us-east-1';
}

export async function getAccountId(this: GlueWorkflowProvider): Promise<string> {
  if (this.cachedAccountId) return this.cachedAccountId;
  if (!this.stsClient) {
    this.stsClient = new STSClient({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
  }
  const identity = await this.stsClient.send(new GetCallerIdentityCommand({}));
  if (!identity.Account) {
    throw new Error('Failed to resolve AWS account id from STS');
  }
  this.cachedAccountId = identity.Account;
  return this.cachedAccountId;
}

export const workflowMethods = {
  getDriftReadbackKeys: (): readonly string[] => WORKFLOW_KEYS,
  readResourceAbsence: workflowReadResourceAbsence,
  buildWorkflowArn,
  getRegion,
  getAccountId,
  refuseCreate: workflowCreatePreflight,
};
