import {
  CreateApiKeyCommand,
  DeleteApiKeyCommand,
  ListApiKeysCommand,
  type CreateApiKeyCommandInput,
  type CreateApiKeyCommandOutput,
} from '@aws-sdk/client-appsync';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import {
  compositeIdFormatMessage,
  compositeIdSkipResult,
  packCompositeId,
} from '../../composite-id.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceDeleteResult,
} from '../../../types/resource.js';
import {
  createMaskedLogSinks,
  maskerOrIdentity,
  type MaskedLogSinks,
} from '../../masked-retry-logger.js';
import { injectiveKey } from '../../../state/record-keys.js';
import { markNotGone } from '../../not-gone.js';
import { replayedSendWindow, type AmbiguousCreateWindow } from '../ambiguous-create.js';
import {
  collectOrphanIds,
  orphanCommandRegionArg,
  reportPossibleOrphans,
} from '../orphan-report.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import {
  createApiKeyLatch,
  apiKeysCreatedByThisProcess,
  APPSYNC_APIKEY_ID_FORMAT,
  displayApiKeyPhysicalId,
  maskedApiKeyId,
  withApiKeyMasked,
} from './shared.js';
import { apiKeyCreatePreflight } from './create-preflight.js';
import type { AppSyncProvider } from '../appsync-provider.js';

export async function createApiKey(
  this: AppSyncProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating ApiKey ${logicalId}`);

  const { apiId } = apiKeyCreatePreflight(logicalId, resourceType, properties, context);

  let apiKeyId: string;
  try {
    const input: CreateApiKeyCommandInput = { apiId };

    if (properties['Description']) {
      input.description = properties['Description'] as string;
    }
    if (properties['Expires']) {
      input.expires = properties['Expires'] as number;
    }

    const orphanWindow = createApiKeyLatch.take(logicalId);
    if (orphanWindow !== undefined) {
      await this.reportPossibleOrphanApiKeys(
        logicalId,
        input,
        orphanWindow,
        createMaskedLogSinks(this.logger, context?.maskSecrets)
      );
    }
    const attemptStartMs = Date.now();
    let response: CreateApiKeyCommandOutput;
    try {
      response = await this.getCreateClient().send(new CreateApiKeyCommand(input));
    } catch (error) {
      createApiKeyLatch.noteFailure(logicalId, error, attemptStartMs, orphanWindow);
      throw error;
    }

    apiKeyId = response.apiKey!.id!;
    apiKeysCreatedByThisProcess.add(injectiveKey(apiId, apiKeyId));
    const replayWindow = replayedSendWindow(response, attemptStartMs);
    if (replayWindow !== undefined) {
      await this.reportPossibleOrphanApiKeys(
        logicalId,
        input,
        replayWindow,
        createMaskedLogSinks(this.logger, context?.maskSecrets)
      );
    }
    this.logger.debug(`Successfully created ApiKey ${logicalId}: ${maskedApiKeyId(apiKeyId)}`);
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create ApiKey ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }

  // Keep outside the try: a refusal here must not be reported as a CreateApiKey failure.
  const physicalId = packCompositeId(
    resourceType,
    logicalId,
    [
      { name: 'apiId', value: apiId },
      { name: 'apiKeyId', value: apiKeyId },
    ],
    {
      // The ApiKey id is the credential; mask it in the refusal message.
      maskSecrets: withApiKeyMasked(maskerOrIdentity(context?.maskSecrets), apiKeyId),
      ...(context?.replayingState === true && {
        onRefusal: (message: string) => this.logger.warn(message),
      }),
    }
  );

  const apiKeyArn = await this.buildAppSyncArnOrWarn(
    `apis/${apiId}/apikeys/${apiKeyId}`,
    logicalId,
    displayApiKeyPhysicalId(physicalId)
  );

  return {
    physicalId,
    attributes: {
      ApiKey: apiKeyId,
      // Ref and GetAtt Arn use the plural `apikeys/` segment, although the CFn docs print
      // `apikey`.
      ...(apiKeyArn !== undefined && { Arn: apiKeyArn }),
    },
  };
}

/**
 * An ApiKey id is the credential: never print it, and offer no delete command since candidates may
 * not be orphans.
 */
export async function reportPossibleOrphanApiKeys(
  this: AppSyncProvider,
  logicalId: string,
  input: CreateApiKeyCommandInput,
  window: AmbiguousCreateWindow,
  log: MaskedLogSinks
): Promise<void> {
  const apiId = String(input.apiId);
  const description = input.description ?? '';
  const aws = pasteableAwsCommand(log.mask);
  const regionArg = await orphanCommandRegionArg(this.getClient(), aws);
  await reportPossibleOrphans(logicalId, window, log, {
    action: 'CreateApiKey',
    service: 'AppSync',
    listAction: 'ListApiKeys',
    subject: `an API key on GraphQL API ${log.value(apiId)}${
      description === '' ? '' : ` described ${log.value(description)}`
    }`,
    noun: 'API key(s)',
    list: () =>
      collectOrphanIds(
        async (nextToken) => {
          const page = await this.getClient().send(
            new ListApiKeysCommand({ apiId, maxResults: 25, ...(nextToken && { nextToken }) })
          );
          return { items: page.apiKeys ?? [], next: page.nextToken };
        },
        (key) =>
          key.id &&
          (key.description ?? '') === description &&
          !apiKeysCreatedByThisProcess.has(injectiveKey(apiId, key.id))
            ? `${maskedApiKeyId(key.id)}${
                key.expires === undefined || !Number.isFinite(key.expires)
                  ? ''
                  : ` (expires ${new Date(key.expires * 1000).toISOString()})`
              }`
            : undefined
      ),
    inspect: () => aws`aws appsync list-api-keys --api-id ${apiId}${regionArg}`.render(),
  });
}

export async function deleteApiKey(
  this: AppSyncProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  this.logger.debug(`Deleting ApiKey ${logicalId}: ${displayApiKeyPhysicalId(physicalId)}`);

  const [apiId, apiKeyId] = physicalId.split('|');
  if (!apiId || !apiKeyId) {
    this.logger.warn(
      compositeIdFormatMessage(
        APPSYNC_APIKEY_ID_FORMAT,
        logicalId,
        displayApiKeyPhysicalId(physicalId),
        { skipping: true, context }
      )
    );
    return compositeIdSkipResult();
  }

  try {
    await this.getClient().send(new DeleteApiKeyCommand({ apiId, id: apiKeyId }));
    this.logger.debug(`Successfully deleted ApiKey ${logicalId}`);
  } catch (error) {
    if (this.isNotFoundError(error)) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(
        `ApiKey ${displayApiKeyPhysicalId(physicalId)} does not exist, skipping deletion`
      );
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      // AWS's error text may quote the key back.
      withApiKeyMasked(maskerOrIdentity(context?.maskSecrets), apiKeyId),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete ApiKey ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Delete classifiers read "NotFoundException" in a message as already deleted, hence
    // markNotGone.
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}

export function isNotFoundError(this: AppSyncProvider, error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  const name = (error as { name?: string }).name ?? '';
  return (
    message.includes('not found') ||
    message.includes('does not exist') ||
    name === 'NotFoundException'
  );
}
