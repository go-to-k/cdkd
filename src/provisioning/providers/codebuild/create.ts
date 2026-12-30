import { CreateProjectCommand, CreateWebhookCommand } from '@aws-sdk/client-codebuild';
import { identityTimestamp } from '../../../deployment/recorded-identity-attributes.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { ResourceCreateResult, CreateContext } from '../../../types/resource.js';
import {
  isAmbiguousOutcomeError,
  isRetryableTransientError,
  markNonRetryable,
} from '../../../deployment/retryable-errors.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource } from '../../created-resource-sink.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { generatedNameFor } from '../../resource-name.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import type { CodeBuildProvider } from '../codebuild-provider.js';
import {
  DEFAULT_PROJECT_VISIBILITY,
  readVisibility,
  NEW_PROJECT_WEBHOOK_ATTEMPTS,
  NEW_PROJECT_WEBHOOK_RETRY_BASE_MS,
  type TriggersRead,
  readTriggers,
} from './shared.js';
import {
  throwIfDeadlineExpired,
  deadlineRetrySleep,
} from '../../../deployment/resource-deadline.js';

/** `beforeCreate`: no CreateProject has returned yet, so the connection race may read as retryable. */
function wrapCreateProjectError(
  provider: CodeBuildProvider,
  mask: MaskerFn,
  error: unknown,
  logicalId: string,
  resourceType: string,
  beforeCreate: boolean
): ProvisioningError {
  const cause = error instanceof Error ? error : undefined;
  return provider.wrapCaughtError(
    mask,
    error,
    (text) =>
      new ProvisioningError(
        `Failed to create CodeBuild Project ${logicalId}: ${text}`,
        resourceType,
        logicalId,
        undefined,
        cause
      ),
    beforeCreate
  );
}

/** Must make no AWS call: it also runs before a replacement's delete. */
export function createPreflight(
  this: CodeBuildProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): {
  mask: MaskerFn;
  visibilityRead: ReturnType<typeof readVisibility>;
  triggersRead: TriggersRead;
  input: ReturnType<CodeBuildProvider['mapProperties']>;
} {
  const mask = maskerOrIdentity(context?.maskSecrets);

  // The visibility call runs after CreateProject, so refuse bad values first; a state replay only
  // warns and stays PRIVATE.
  const visibilityRead = readVisibility(properties, mask);
  if (visibilityRead.kind === 'unusable') {
    if (context?.replayingState !== true) {
      throw new ProvisioningError(visibilityRead.reason, resourceType, logicalId);
    }
    this.logger.warn(
      mask(
        `${visibilityRead.reason}. Replaying a state record, so CodeBuild Project ${logicalId} ` +
          `is left ${DEFAULT_PROJECT_VISIBILITY} with no resource access role rather than ` +
          `refusing the restore`
      )
    );
  }

  const triggersRead = readTriggers(properties, mask);
  if (triggersRead.kind === 'unusable') {
    if (context?.replayingState !== true) {
      throw new ProvisioningError(triggersRead.reason, resourceType, logicalId);
    }
    this.logger.warn(
      mask(
        `${triggersRead.reason}. Replaying a state record, so CodeBuild Project ${logicalId} ` +
          `gets no webhook rather than refusing the restore`
      )
    );
  }

  let input: ReturnType<CodeBuildProvider['mapProperties']>;
  try {
    input = this.mapProperties(
      () => generatedNameFor('AWS::CodeBuild::Project', logicalId),
      properties
    );
  } catch (error) {
    throw wrapCreateProjectError(this, mask, error, logicalId, resourceType, true);
  }
  return { mask, visibilityRead, triggersRead, input };
}

export async function create(
  this: CodeBuildProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating CodeBuild Project ${logicalId}`);
  const { mask, visibilityRead, triggersRead, input } = createPreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  let createdName: string | undefined;
  try {
    const result = await this.getCreateClient().send(new CreateProjectCommand(input));

    const projectName = result.project!.name!;
    const projectArn = result.project!.arn!;
    createdName = projectName;
    // Report before the follow-up calls, which can fail.
    reportCreatedResource(logicalId, resourceType, createdName);

    if (triggersRead.kind === 'enabled') {
      await this.createWebhookOnNewProject(projectName, triggersRead);
    }

    if (
      visibilityRead.kind === 'usable' &&
      (visibilityRead.visibility !== DEFAULT_PROJECT_VISIBILITY ||
        visibilityRead.resourceAccessRole !== undefined)
    ) {
      await this.applyVisibility(projectArn, visibilityRead);
    }

    this.logger.debug(`Successfully created CodeBuild Project ${logicalId}: ${projectName}`);

    return {
      physicalId: projectName,
      attributes: {
        Arn: projectArn,
      },
      copyIdentity: identityTimestamp(result.project?.created),
    };
  } catch (error) {
    if (createdName !== undefined) markAuxiliaryFailure(error, logicalId);
    const thrown = wrapCreateProjectError(
      this,
      mask,
      error,
      logicalId,
      resourceType,
      createdName === undefined
    );
    if (createdName !== undefined) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, createdName);
    }
    throw thrown;
  }
}

/**
 * CreateWebhook has no idempotency token: use the create client. Discard the response, which can
 * hold the webhook secret.
 */
export async function createWebhook(
  this: CodeBuildProvider,
  projectName: string,
  read: Extract<TriggersRead, { kind: 'enabled' }>
): Promise<void> {
  await this.getCreateClient().send(
    new CreateWebhookCommand({
      projectName,
      ...(read.filterGroups !== undefined && { filterGroups: read.filterGroups }),
      ...(read.buildType !== undefined && { buildType: read.buildType }),
      ...(read.scopeConfiguration !== undefined && {
        scopeConfiguration: read.scopeConfiguration,
      }),
      ...(read.pullRequestBuildPolicy !== undefined && {
        pullRequestBuildPolicy: read.pullRequestBuildPolicy,
      }),
    })
  );
}

/**
 * Retry here and fail terminally: a create() retry would collide. AlreadyExists after an ambiguous
 * attempt means it landed.
 */
export async function createWebhookOnNewProject(
  this: CodeBuildProvider,
  projectName: string,
  read: Extract<TriggersRead, { kind: 'enabled' }>
): Promise<void> {
  const watch = startInterruptWatch(`The webhook of CodeBuild Project ${projectName}`);
  let mayHaveLanded = false;
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        throwIfDeadlineExpired();
        await this.createWebhook(projectName, read);
        return;
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        if (mayHaveLanded && error.name === 'ResourceAlreadyExistsException') return;
        const ambiguous = isAmbiguousOutcomeError(error);
        mayHaveLanded ||= ambiguous;
        const retryable = ambiguous || isRetryableTransientError(error, error.message);
        if (!retryable || attempt === NEW_PROJECT_WEBHOOK_ATTEMPTS) {
          throw markNonRetryable(error);
        }
        let remaining = NEW_PROJECT_WEBHOOK_RETRY_BASE_MS * 2 ** (attempt - 1);
        while (remaining > 0) {
          if (watch.isInterrupted()) throw watch.onInterrupted();
          const chunk = Math.min(1_000, remaining);
          await deadlineRetrySleep(chunk, error, (ms) => this.sleep(ms));
          remaining -= chunk;
        }
        if (watch.isInterrupted()) throw watch.onInterrupted();
      }
    }
  } finally {
    watch.dispose();
  }
}
