import {
  GetRepositoryTriggersCommand,
  PutRepositoryTriggersCommand,
  TagResourceCommand,
  UntagResourceCommand,
  UpdateRepositoryDescriptionCommand,
  UpdateRepositoryEncryptionKeyCommand,
  UpdateRepositoryNameCommand,
  RepositoryDoesNotExistException,
  type RepositoryMetadata,
  type RepositoryTrigger,
} from '@aws-sdk/client-codecommit';
import type { CodeCommitRepositoryProvider } from '../codecommit-repository-provider.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch } from '../../region-check.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { cdkdRemedy, pasteableCommand } from '../../../utils/pasteable-command.js';
import { markNonRetryable, markRedactedCause } from '../../../deployment/retryable-errors.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { holdsSecretDerivedEntry } from '../../iam-policy-targets.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import {
  REPO_LIST_WHAT,
  readRepoList,
  recordedRepositoryId,
  tagMapsEqual,
  toSdkTagMap,
  toSdkTriggers,
  triggersEqual,
  type CfnTag,
  type CfnTrigger,
  type RepoListKind,
} from './shared.js';

export async function update(
  this: CodeCommitRepositoryProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating CodeCommit Repository ${logicalId} (${physicalId})`);

  const next = this.readDesiredLists(
    logicalId,
    resourceType,
    { Triggers: properties['Triggers'], Tags: properties['Tags'] },
    physicalId
  );
  const prevTriggers = readRepoList('Triggers', previousProperties['Triggers'], 'recorded');
  const prevTags = readRepoList('Tags', previousProperties['Tags'], 'recorded');
  assertRegionMatch(
    context?.expectedRegion ? await this.getClient().config.region() : undefined,
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId,
    'pre-update'
  );
  const recordedId = recordedRepositoryId(context?.recordedAttributes);
  const renameTo = properties['RepositoryName'];
  const renaming = typeof renameTo === 'string' && renameTo.length > 0 && renameTo !== physicalId;
  if (!renaming && recordedId !== undefined) {
    await this.assertRecordedHolder(
      logicalId,
      resourceType,
      physicalId,
      recordedId,
      maskerOrIdentity(context?.maskSecrets)
    );
  }
  const liveTriggers =
    prevTriggers.kind === 'malformed'
      ? await this.readLiveTriggers(
          logicalId,
          physicalId,
          renaming ? renameTo : undefined,
          recordedId,
          resourceType
        )
      : undefined;

  let currentName = physicalId;

  try {
    const newName = renaming ? (renameTo as string) : undefined;
    if (newName !== undefined) {
      let gone = false;
      try {
        const before = await this.getRepositoryMetadata(physicalId);
        this.renamesStarted.delete(physicalId);
        if (
          recordedId !== undefined &&
          before?.repositoryId !== undefined &&
          before.repositoryId !== recordedId
        ) {
          throw this.wrapNotThisRepositoryError(
            logicalId,
            resourceType,
            physicalId,
            'recorded-name'
          );
        }
        if (before?.repositoryId) {
          this.renamesStarted.set(physicalId, before.repositoryId);
        }
      } catch (err) {
        if (!(err instanceof RepositoryDoesNotExistException)) throw err;
        gone = true;
      }
      if (!gone) {
        try {
          await this.getClient().send(
            new UpdateRepositoryNameCommand({ oldName: physicalId, newName })
          );
        } catch (err) {
          if (!(err instanceof RepositoryDoesNotExistException)) throw err;
          gone = true;
        }
      }
      if (gone) {
        await this.verifyRenamedRepository(
          logicalId,
          resourceType,
          physicalId,
          newName,
          recordedId
        );
        this.logger.debug(
          `Rename from ${physicalId} to ${newName} already applied by a previous attempt`
        );
      }
      currentName = newName;
      this.logger.debug(`Renamed CodeCommit Repository from ${physicalId} to ${newName}`);
    }

    const newDescription = properties['RepositoryDescription'] as string | undefined;
    const oldDescription = previousProperties['RepositoryDescription'] as string | undefined;
    if (newDescription !== oldDescription) {
      await this.getClient().send(
        new UpdateRepositoryDescriptionCommand({
          repositoryName: currentName,
          repositoryDescription: newDescription ?? '',
        })
      );
      this.logger.debug(`Updated description for ${currentName}`);
    }

    const newKmsKeyId = properties['KmsKeyId'] as string | undefined;
    const oldKmsKeyId = previousProperties['KmsKeyId'] as string | undefined;
    if (newKmsKeyId !== oldKmsKeyId) {
      await this.getClient().send(
        new UpdateRepositoryEncryptionKeyCommand({
          repositoryName: currentName,
          kmsKeyId: newKmsKeyId ?? 'alias/aws/codecommit',
        })
      );
      this.logger.debug(`Updated encryption key for ${currentName}`);
    }

    const newTagMap = toSdkTagMap(next.Tags as CfnTag[]) ?? {};
    const oldTagMap =
      prevTags.kind === 'list'
        ? (toSdkTagMap(
            prevTags.items.filter((t) => !holdsSecretDerivedEntry(t['Key'])) as CfnTag[]
          ) ?? {})
        : {};
    if (prevTags.kind === 'malformed') {
      this.logger.warn(
        safeMsg`The recorded Tags of CodeCommit Repository ${logicalId} is not a list cdkd can read, so cdkd removed no tag and only applied the desired ones. Untag any key the template no longer names yourself.`
      );
    }
    let metadata: RepositoryMetadata | undefined;
    if (
      prevTags.kind === 'malformed'
        ? Object.keys(newTagMap).length > 0
        : !tagMapsEqual(newTagMap, oldTagMap)
    ) {
      metadata = await this.getRepositoryMetadata(currentName);
      const repoArn = metadata?.Arn;
      if (repoArn) {
        const removedKeys = Object.keys(oldTagMap).filter((k) => !Object.hasOwn(newTagMap, k));
        if (removedKeys.length > 0) {
          await this.getClient().send(
            new UntagResourceCommand({ resourceArn: repoArn, tagKeys: removedKeys })
          );
        }
        if (Object.keys(newTagMap).length > 0) {
          await this.getClient().send(
            new TagResourceCommand({ resourceArn: repoArn, tags: newTagMap })
          );
        }
        this.logger.debug(`Updated tags for ${currentName}`);
      } else {
        this.logger.warn(
          `Could not resolve ARN for CodeCommit Repository ${currentName}; tag update skipped`
        );
      }
    }

    let newSdkTriggers = toSdkTriggers(next.Triggers as CfnTrigger[]);
    let oldSdkTriggers: RepositoryTrigger[] | undefined;
    let retainedCount = 0;
    if (liveTriggers === undefined) {
      oldSdkTriggers = toSdkTriggers(
        (prevTriggers.kind === 'list' ? prevTriggers.items : []) as CfnTrigger[]
      );
    } else {
      const names = new Set(newSdkTriggers.map((t) => t.name));
      const retained = liveTriggers.filter((t) => !names.has(t.name));
      if (retained.length > 0) {
        this.logger.warn(
          safeMsg`The recorded Triggers of CodeCommit Repository ${logicalId} is not a list cdkd can read, so cdkd read the triggers from CodeCommit; the repository holds ${retained.length} trigger(s) the desired Triggers does not name, and cdkd kept them. They stay only until the next change to Triggers, which replaces the whole set; list them with \`aws codecommit get-repository-triggers --repository-name\` and this repository's name, and remove any that are no longer wanted.`
        );
      }
      retainedCount = retained.length;
      newSdkTriggers = [...newSdkTriggers, ...retained];
      oldSdkTriggers = liveTriggers;
    }
    if (!triggersEqual(newSdkTriggers, oldSdkTriggers)) {
      try {
        await this.getClient().send(
          new PutRepositoryTriggersCommand({
            repositoryName: currentName,
            triggers: newSdkTriggers,
          })
        );
      } catch (error) {
        if (retainedCount === 0) throw error;
        const failure = describeAwsFailure(error);
        if (failure.redacted) {
          this.logger.debug(
            maskerOrIdentity(context?.maskSecrets)(
              `PutRepositoryTriggers failed for CodeCommit Repository ${logicalId}: ${failure.detail}`
            )
          );
        }
        const triggersError = new Error(
          `PutRepositoryTriggers failed with ${retainedCount} live trigger(s) the desired ` +
            `Triggers does not name kept beside the desired ones (the recorded Triggers is ` +
            `not a list cdkd can read; CodeCommit allows at most 10 triggers per ` +
            `repository): ${failure.summary}`,
          { cause: error }
        );
        throw failure.redacted ? markRedactedCause(triggersError) : triggersError;
      }
      this.logger.debug(
        `Updated triggers for ${currentName} (${newSdkTriggers.length} trigger(s))`
      );
    }

    metadata = await this.getRepositoryMetadata(currentName);
    this.renamesStarted.delete(physicalId);

    return {
      physicalId: currentName,
      wasReplaced: false,
      attributes: this.toAttributes(metadata),
    };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update CodeCommit Repository ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export function readDesiredLists(
  this: CodeCommitRepositoryProvider,
  logicalId: string,
  resourceType: string,
  values: Record<RepoListKind, unknown>,
  physicalId: string | undefined
): Record<RepoListKind, Record<string, unknown>[]> {
  const kinds: RepoListKind[] = ['Triggers', 'Tags'];
  const out = {} as Record<RepoListKind, Record<string, unknown>[]>;
  const bad: RepoListKind[] = [];
  const secret: RepoListKind[] = [];
  for (const kind of kinds) {
    const read = readRepoList(kind, values[kind], 'desired');
    if (read.kind === 'list') {
      out[kind] = read.items;
    } else {
      bad.push(kind);
      if (read.onlySecret) secret.push(kind);
    }
  }
  if (bad.length === 0) return out;
  const updating = physicalId !== undefined;
  throw markNonRetryable(
    new ProvisioningError(
      `${updating ? 'desired ' : ''}${bad.join(' / ')} of CodeCommit Repository ${logicalId} ` +
        `is not a list of ${bad.map((k) => REPO_LIST_WHAT[k]).join(' / ')}` +
        (secret.length > 0
          ? ` (${secret.join(' / ')} holds a dynamic reference or its mask where a name ` +
            `belongs, which names nothing CodeCommit holds)`
          : '') +
        ` — the repository was not ${updating ? 'updated' : 'created'}`,
      resourceType,
      logicalId,
      physicalId
    )
  );
}

export async function assertRecordedHolder(
  this: CodeCommitRepositoryProvider,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  recordedId: string,
  mask: MaskerFn
): Promise<void> {
  let holder: RepositoryMetadata | undefined;
  try {
    holder = await this.getRepositoryMetadata(physicalId);
  } catch (error) {
    throw this.wrapHolderReadError(logicalId, resourceType, physicalId, error, mask);
  }
  if (holder?.repositoryId !== undefined && holder.repositoryId !== recordedId) {
    throw this.wrapNotThisRepositoryError(logicalId, resourceType, physicalId, 'recorded-name');
  }
}

export function wrapHolderReadError(
  this: CodeCommitRepositoryProvider,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  error: unknown,
  mask: MaskerFn
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (failure.redacted) {
    this.logger.debug(
      mask(
        `GetRepository failed while checking the holder of CodeCommit Repository ${logicalId}: ${failure.detail}`
      )
    );
  }
  const wrapped = new ProvisioningError(
    `Failed to update CodeCommit Repository ${logicalId}: ${mask(failure.summary)}`,
    resourceType,
    logicalId,
    physicalId,
    error instanceof Error ? error : undefined
  );
  return failure.redacted ? markRedactedCause(wrapped) : wrapped;
}

export async function readLiveTriggers(
  this: CodeCommitRepositoryProvider,
  logicalId: string,
  repositoryName: string,
  renamedTo: string | undefined,
  recordedId: string | undefined,
  resourceType: string
): Promise<RepositoryTrigger[]> {
  try {
    const first = await this.getClient()
      .send(new GetRepositoryTriggersCommand({ repositoryName }))
      .catch((error: unknown) => {
        if (renamedTo === undefined || !(error instanceof RepositoryDoesNotExistException)) {
          throw error;
        }
        return undefined;
      });
    if (first === undefined) {
      await this.verifyRenamedRepository(
        logicalId,
        resourceType,
        repositoryName,
        renamedTo as string,
        recordedId
      );
    }
    const resp =
      first ??
      (await this.getClient().send(
        new GetRepositoryTriggersCommand({ repositoryName: renamedTo as string })
      ));
    return resp.triggers ?? [];
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    throw new ProvisioningError(
      `the recorded Triggers of CodeCommit Repository ${logicalId} is not a list cdkd can ` +
        `read, and the triggers could not be read from CodeCommit instead — the repository ` +
        `was not updated`,
      resourceType,
      logicalId,
      repositoryName,
      error instanceof Error ? error : undefined
    );
  }
}

/**
 * Refuse a holder whose id is unknown or different: adopting it overwrites it, and a later destroy
 * deletes it.
 */
export async function verifyRenamedRepository(
  this: CodeCommitRepositoryProvider,
  logicalId: string,
  resourceType: string,
  oldName: string,
  newName: string,
  recordedId: string | undefined
): Promise<void> {
  const known = [recordedId, this.renamesStarted.get(oldName)].filter(
    (id): id is string => id !== undefined
  );
  const holder = await this.getRepositoryMetadata(newName);
  if (holder?.repositoryId !== undefined && known.includes(holder.repositoryId)) return;
  const intro =
    safeMsg`CodeCommit Repository ${logicalId} no longer exists under the name cdkd recorded, and ` +
    `the repository holding the desired RepositoryName is not this resource's`;
  if (known.length > 0) {
    throw this.wrapNotThisRepositoryError(logicalId, resourceType, oldName, 'desired-name');
  }
  throw markNonRetryable(
    new ProvisioningError(
      `${intro} as far as cdkd can verify (its record holds no RepositoryId, and this run ` +
        `started no rename of this resource) — nothing was sent to that repository. If it is ` +
        `this resource's repository (an earlier deploy renamed it and stopped before ` +
        `recording the new name), first confirm it is yours (\`aws codecommit get-repository\` ` +
        `shows its id, ARN, description and creation date), and re-adopt it only then; ` +
        `otherwise choose a RepositoryName no other repository holds.\nRe-adopt with:\n` +
        pasteableCommand('cdkd import', [
          { hole: 'stack' },
          {
            flag: '--resource',
            value: `${logicalId}=${newName}`,
            hole: 'logicalId=repositoryName',
          },
          { literal: '--force' },
        ]).command,
      resourceType,
      logicalId,
      oldName
    )
  );
}

export function wrapNotThisRepositoryError(
  this: CodeCommitRepositoryProvider,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  which: 'recorded-name' | 'desired-name'
): ProvisioningError {
  const remedy =
    which === 'desired-name'
      ? `The repository holding the desired RepositoryName is not this resource's (its ` +
        `repository id is not the one cdkd holds for this resource) — nothing was sent to ` +
        `that repository. If this resource's repository was renamed outside cdkd and you ` +
        `can find it, set RepositoryName to its current name: cdkd adopts it by the ` +
        `repository id it holds. If it was deleted outside cdkd, drop ` +
        `this resource's record and set RepositoryName to a name no repository holds, so the ` +
        `next deploy creates a new repository (fill in the resource's construct path):\n` +
        pasteableCommand('cdkd orphan', [{ hole: 'constructPath' }]).command
      : `The repository cdkd recorded for this resource no longer holds its recorded name ` +
        `(it was deleted or renamed outside cdkd), and the repository now holding that name ` +
        `is not this resource's (its repository id is not the one cdkd holds) — nothing was ` +
        `sent to that repository. Changing RepositoryName does not clear this. Leave that ` +
        `repository alone. If the recorded repository was renamed and you can find it, ` +
        `re-adopt it under its new name with ${cdkdRemedy('cdkd import')} (--resource, --force) instead; ` +
        `otherwise drop this resource's record and set RepositoryName to a name no ` +
        `repository holds, so the next deploy creates a new repository (fill in the ` +
        `resource's construct path):\n` +
        pasteableCommand('cdkd orphan', [{ hole: 'constructPath' }]).command;
  return markNonRetryable(
    new ProvisioningError(
      safeMsg`CodeCommit Repository ${logicalId}: ` + remedy,
      resourceType,
      logicalId,
      physicalId
    )
  );
}
