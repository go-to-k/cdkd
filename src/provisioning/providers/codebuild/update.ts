import {
  BatchGetProjectsCommand,
  DeleteWebhookCommand,
  UpdateProjectCommand,
  type UpdateProjectCommandInput,
  type UpdateProjectCommandOutput,
  UpdateProjectVisibilityCommand,
  UpdateWebhookCommand,
  type ScopeConfiguration,
} from '@aws-sdk/client-codebuild';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch } from '../../region-check.js';
import { sendWithSystemTags } from '../../system-tags.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import type { CodeBuildProvider } from '../codebuild-provider.js';
import {
  DEFAULT_ENCRYPTION_KEY,
  type VisibilityRead,
  readVisibility,
  DEFAULT_WEBHOOK_BUILD_TYPE,
  type TriggersRead,
  readTriggers,
} from './shared.js';

/** `UpdateWebhook` runs even when `Triggers` is unchanged: only that restores out-of-band edits. */
export async function reconcileWebhook(
  this: CodeBuildProvider,
  projectName: string,
  read: TriggersRead,
  liveWebhook: boolean
): Promise<void> {
  if (read.kind === 'disabled' && liveWebhook) {
    await this.getClient().send(new DeleteWebhookCommand({ projectName }));
    return;
  }
  if (read.kind !== 'enabled') return;
  if (!liveWebhook) {
    await this.createWebhook(projectName, read);
    return;
  }
  await this.getClient().send(
    new UpdateWebhookCommand({
      projectName,
      filterGroups: read.filterGroups ?? [],
      buildType: read.buildType ?? DEFAULT_WEBHOOK_BUILD_TYPE,
      rotateSecret: false,
      ...(read.pullRequestBuildPolicy !== undefined && {
        pullRequestBuildPolicy: read.pullRequestBuildPolicy,
      }),
    })
  );
}

/** Omitting `resourceAccessRole` CLEARS the role the project held. */
export async function applyVisibility(
  this: CodeBuildProvider,
  projectArn: string,
  read: Extract<VisibilityRead, { kind: 'usable' }>
): Promise<void> {
  await this.getClient().send(
    new UpdateProjectVisibilityCommand({
      projectArn,
      projectVisibility: read.visibility,
      ...(read.resourceAccessRole !== undefined && {
        resourceAccessRole: read.resourceAccessRole,
      }),
    })
  );
}

async function sendProjectUpdate(
  this: CodeBuildProvider,
  input: UpdateProjectCommandInput
): Promise<UpdateProjectCommandOutput> {
  let updated: UpdateProjectCommandOutput | undefined;
  await sendWithSystemTags(
    async (system) => {
      const tags = [...(input.tags ?? []), ...system.map(([key, value]) => ({ key, value }))];
      updated = await this.getClient().send(
        new UpdateProjectCommand(system.length === 0 ? input : { ...input, tags })
      );
    },
    async () => {
      const { projects } = await this.getClient().send(
        new BatchGetProjectsCommand({ names: [input.name ?? ''] })
      );
      return (projects?.[0]?.tags ?? []).map((tag) => [tag.key ?? '', tag.value ?? ''] as const);
    }
  );
  return updated!;
}

export async function update(
  this: CodeBuildProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating CodeBuild Project ${logicalId}: ${physicalId}`);
  const mask = maskerOrIdentity(context?.maskSecrets);
  assertRegionMatch(
    context?.expectedRegion ? await this.getClient().config.region() : undefined,
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId,
    'pre-update'
  );

  // cfn-verdict: codebuild-webhook-triggers-update (dated in scripts/cfn-verdicts.ts, #8006)
  const triggersRead = readTriggers(properties, mask);
  if (triggersRead.kind === 'unusable') {
    if (context?.replayingState !== true) {
      throw new ProvisioningError(triggersRead.reason, resourceType, logicalId, physicalId);
    }
    this.logger.warn(
      mask(
        `${triggersRead.reason}. Replaying a state record, so the webhook of CodeBuild ` +
          `Project ${physicalId} is left unchanged`
      )
    );
  }

  try {
    const input = this.mapProperties(() => physicalId, properties);
    input.name = physicalId;

    // `UpdateProject` merges: only `{}` clears a removed `BuildBatchConfig`. CloudFormation keeps
    // removed Description, timeout, limit, Cache and LogsConfig.
    const buildBatchConfigRemoved =
      properties['BuildBatchConfig'] == null && previousProperties['BuildBatchConfig'] != null;
    if (buildBatchConfigRemoved) {
      input.buildBatchConfig = {};
    }

    // CloudFormation resets a removed `EncryptionKey` and `Tags` but keeps `SourceVersion`. `''`
    // counts as absent.
    const declaredKey = (value: unknown): boolean => value != null && value !== '';
    if (
      !declaredKey(properties['EncryptionKey']) &&
      declaredKey(previousProperties['EncryptionKey'])
    ) {
      input.encryptionKey = DEFAULT_ENCRYPTION_KEY;
    }
    if (properties['Tags'] == null && previousProperties['Tags'] != null) {
      input.tags = [];
    }

    // CloudFormation keeps the live value when VPC, EFS, secondary source/artifact/version or
    // badge settings are removed; do not reset.
    const updated = await sendProjectUpdate.call(this, input);

    const liveWebhook = updated.project?.webhook;
    await this.reconcileWebhook(physicalId, triggersRead, liveWebhook != null);
    // `UpdateWebhook` has no scope member. Compare with the live webhook, not the record.
    if (
      triggersRead.kind === 'enabled' &&
      triggersRead.scopeConfiguration !== undefined &&
      liveWebhook != null &&
      Object.entries(triggersRead.scopeConfiguration).some(
        ([key, value]) =>
          liveWebhook.scopeConfiguration?.[key as keyof ScopeConfiguration] !== value
      )
    ) {
      this.logger.warn(
        mask(
          `The Triggers.ScopeConfiguration of CodeBuild Project ${physicalId} differs from its ` +
            `live webhook, which cannot change scope: the webhook keeps its scope. Delete it ` +
            `with Webhook: false, then deploy Webhook: true to apply the new one`
        )
      );
    }

    // State replay reaches this path, so an unusable value warns instead of refusing.
    const desiredVisibility = readVisibility(properties, mask);
    const recorded = readVisibility(previousProperties, mask);
    if (desiredVisibility.kind === 'unusable') {
      const kept = recorded.kind === 'usable' ? ` (recorded ${recorded.visibility})` : '';
      this.logger.warn(
        mask(
          `${desiredVisibility.reason}. Leaving the visibility of CodeBuild Project ` +
            `${physicalId} unchanged${kept}; the same value is REFUSED on a template-path create`
        )
      );
    } else {
      const changed =
        recorded.kind !== 'usable' ||
        recorded.visibility !== desiredVisibility.visibility ||
        recorded.resourceAccessRole !== desiredVisibility.resourceAccessRole;
      if (changed) {
        const projectArn = updated.project?.arn;
        if (projectArn === undefined) {
          throw new Error('UpdateProject returned no project ARN for the visibility update');
        }
        await this.applyVisibility(projectArn, desiredVisibility);
      }
    }

    this.logger.debug(`Successfully updated CodeBuild Project ${logicalId}`);

    return { physicalId, wasReplaced: false };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update CodeBuild Project ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        ),
      true
    );
  }
}
