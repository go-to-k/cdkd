import {
  CreateGraphqlApiCommand,
  ListGraphqlApisCommand,
  DeleteGraphqlApiCommand,
  type CreateGraphqlApiCommandInput,
  type CreateGraphqlApiCommandOutput,
} from '@aws-sdk/client-appsync';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import type { CreateContext, ResourceCreateResult } from '../../../types/resource.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { definedAttributes } from '../../attribute-map.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { markNotGone } from '../../not-gone.js';
import {
  ambiguousAttemptLead,
  replayedSendWindow,
  type AmbiguousCreateWindow,
} from '../ambiguous-create.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  createGraphqlApiLatch,
  graphqlApisCreatedByThisProcess,
  MAX_GRAPHQL_API_LIST_PAGES,
  MAX_REPORTED_ORPHAN_APIS,
} from './shared.js';
import { graphqlApiCreatePreflight, wrapAppSyncCreateError } from './create-preflight.js';
import type { AppSyncProvider } from '../appsync-provider.js';
import { continueAfterDeadline } from '../../../deployment/resource-deadline.js';

export async function createGraphQLApi(
  this: AppSyncProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating GraphQL API ${logicalId}`);
  const { input } = graphqlApiCreatePreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  // EnvironmentVariables needs a separate API after create: on failure delete the new API, or it
  // orphans and the retry makes a second one.
  let createdApiId: string | undefined;

  try {
    const orphanWindow = createGraphqlApiLatch.take(logicalId);
    if (orphanWindow !== undefined) {
      await this.reportPossibleOrphanApis(
        logicalId,
        input,
        orphanWindow,
        maskerOrIdentity(context?.maskSecrets)
      );
    }
    const attemptStartMs = Date.now();
    let response: CreateGraphqlApiCommandOutput;
    try {
      response = await this.getCreateClient().send(new CreateGraphqlApiCommand(input));
    } catch (error) {
      createGraphqlApiLatch.noteFailure(logicalId, error, attemptStartMs, orphanWindow);
      throw error;
    }
    // Record the id before any other dereference: the rollback needs it even if the response is
    // malformed.
    createdApiId = response.graphqlApi?.apiId;
    if (createdApiId) reportCreatedResource(logicalId, resourceType, createdApiId);

    const apiId = response.graphqlApi!.apiId!;
    // Exclude the returned API by id, not via the process set: if its rollback fails, a later
    // orphan lookup must still name it.
    const replayWindow = replayedSendWindow(response, attemptStartMs);
    if (replayWindow !== undefined) {
      await this.reportPossibleOrphanApis(
        logicalId,
        input,
        replayWindow,
        maskerOrIdentity(context?.maskSecrets),
        apiId
      );
    }
    const arn = response.graphqlApi!.arn!;
    const graphQLUrl = response.graphqlApi!.uris?.['GRAPHQL'];

    const envRecord = await this.applyEnvironmentVariables(
      apiId,
      resourceType,
      logicalId,
      properties,
      undefined,
      context?.replayingState === true,
      maskerOrIdentity(context?.maskSecrets)
    );

    this.logger.debug(`Successfully created GraphQL API ${logicalId}: ${apiId}`);
    graphqlApisCreatedByThisProcess.add(apiId);

    return {
      physicalId: apiId,
      attributes: definedAttributes({
        ApiId: apiId,
        Arn: arn,
        GraphQLUrl: graphQLUrl,
        // AppSync host names are not derived from the api id; take them from the response.
        GraphQLDns: response.graphqlApi?.dns?.['GRAPHQL'],
        RealtimeDns: response.graphqlApi?.dns?.['REALTIME'],
        RealtimeUrl: response.graphqlApi?.uris?.['REALTIME'],
      }),
      ...(envRecord && {
        effectiveProperties: this.withEnvironmentVariablesRecord(properties, envRecord),
      }),
    };
  } catch (error) {
    let apiLeftBehind = false;
    if (createdApiId) {
      markAuxiliaryFailure(error, logicalId);
      try {
        const createdApiIdNow = createdApiId;
        await continueAfterDeadline(async () => {
          await this.getClient().send(new DeleteGraphqlApiCommand({ apiId: createdApiIdNow }));
          retractCreatedResource(logicalId, resourceType, createdApiIdNow);
          this.logger.debug(`Rolled back partially-created GraphQL API ${createdApiIdNow}`);
        });
      } catch (rollbackError) {
        apiLeftBehind = true;
        const rollbackFailure = describeAwsFailure(rollbackError);
        const cleanupHead = `Failed to roll back partially-created GraphQL API ${createdApiId}: `;
        const mask = maskerOrIdentity(context?.maskSecrets);
        if (rollbackFailure.redacted) {
          this.logger.debug(mask(`${cleanupHead}${rollbackFailure.detail}`));
        }
        this.logger.warn(
          mask(
            `${cleanupHead}${rollbackFailure.redacted ? rollbackFailure.summary : rollbackFailure.detail}`
          )
        );
      }
    }
    const thrown = wrapAppSyncCreateError(
      this,
      context,
      error,
      'GraphQL API',
      logicalId,
      resourceType
    );
    if (apiLeftBehind && createdApiId) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, createdApiId);
      // CreateGraphqlApi has no idempotency token and names are not unique, so an engine retry
      // would make another API while the journal names one.
      markNonRetryable(thrown);
    }
    throw thrown;
  }
}

/**
 * Build the region flag with the caller's aws tag: a fragment from another tag withholds the whole
 * command.
 */
export async function regionArg(
  this: AppSyncProvider,
  aws: ReturnType<typeof pasteableAwsCommand>
): Promise<ReturnType<ReturnType<typeof pasteableAwsCommand>>> {
  let region: string | undefined;
  try {
    region = await this.getClient().config.region();
  } catch {
    region = undefined;
  }
  return region ? aws` --region ${region}` : aws``;
}

/**
 * Detection only, never adopt or delete: a same-named API cannot be attributed to this create.
 * Lookup failures must not fail the deploy.
 */
export async function reportPossibleOrphanApis(
  this: AppSyncProvider,
  logicalId: string,
  input: CreateGraphqlApiCommandInput,
  window: AmbiguousCreateWindow,
  mask: MaskerFn,
  returnedId?: string
): Promise<void> {
  const since = new Date(window.floorMs).toISOString();
  const lead = ambiguousAttemptLead('CreateGraphqlApi', logicalId, window);
  const replayed = window.replayedInSend === true;
  const name = mask(String(input.name));
  const wantedType = input.apiType ?? 'GRAPHQL';
  const candidates: string[] = [];
  let truncated = false;
  try {
    let nextToken: string | undefined;
    let pages = 0;
    do {
      const page = await this.getClient().send(
        new ListGraphqlApisCommand({ maxResults: 25, ...(nextToken && { nextToken }) })
      );
      for (const api of page.graphqlApis ?? []) {
        if (
          api.apiId &&
          api.name === input.name &&
          (api.apiType ?? 'GRAPHQL') === wantedType &&
          api.apiId !== returnedId &&
          !graphqlApisCreatedByThisProcess.has(api.apiId)
        ) {
          candidates.push(api.apiId);
        }
      }
      nextToken = page.nextToken;
      pages++;
    } while (nextToken && pages < MAX_GRAPHQL_API_LIST_PAGES);
    truncated = nextToken !== undefined;
  } catch (error) {
    const failure = describeAwsFailure(error);
    this.logger.debug(mask(`ListGraphqlApis failed with: ${failure.detail}`));
    this.logger.warn(
      mask(
        `${lead} (at ${since}), so AppSync may have created an API named ${name} that no cdkd state records, and cdkd could not list APIs to look for it (${failure.summary}). ${replayed ? 'Check' : 'Creating a new API; check'} for another API of that name.`
      )
    );
    return;
  }

  const incomplete = truncated
    ? ` The search was incomplete: the API list was cut at ${MAX_GRAPHQL_API_LIST_PAGES} pages.`
    : '';
  if (candidates.length === 0) {
    const line = mask(
      `No listed GraphQL API named ${name} is unrecorded by this deploy, so the listing shows no orphan of the ${replayed ? 'replayed' : 'earlier ambiguous'} CreateGraphqlApi attempt for ${logicalId} (at ${since}).${incomplete}`
    );
    if (truncated) {
      this.logger.warn(line);
    } else {
      this.logger.debug(line);
    }
    return;
  }
  const shown = candidates.slice(0, MAX_REPORTED_ORPHAN_APIS);
  const aws = pasteableAwsCommand(mask);
  const region = await this.regionArg(aws);
  this.logger.warn(
    mask(
      `${lead} (at ${since}), and AppSync may have created an API then that no cdkd state records. ${candidates.length} GraphQL API(s) named ${name} exist that this deploy did not record: ${shown.join(', ')}${candidates.length > shown.length ? ', ...' : ''}. AppSync reports no creation time, so any of them may instead be this stack's own recorded API, another stack's, or older than this deploy; cdkd does not adopt or delete them. ${replayed ? 'cdkd recorded the API the create returned.' : 'Creating a new API.'} Inspect each before deleting anything: ${shown
        .map((apiId) => aws`aws appsync get-graphql-api --api-id ${apiId}${region}`.render())
        .join(' ; ')}${incomplete}`
    )
  );
}

export async function deleteGraphQLApi(
  this: AppSyncProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting GraphQL API ${logicalId}: ${physicalId}`);

  try {
    await this.getClient().send(new DeleteGraphqlApiCommand({ apiId: physicalId }));
    this.logger.debug(`Successfully deleted GraphQL API ${logicalId}`);
  } catch (error) {
    if (this.isNotFoundError(error)) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`GraphQL API ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete GraphQL API ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Delete classifiers read "NotFound" in a message as already deleted; only the typed not-found
    // above means gone.
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
}
