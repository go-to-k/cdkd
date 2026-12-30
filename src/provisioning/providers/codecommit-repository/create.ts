import {
  CreateCommitCommand,
  CreateRepositoryCommand,
  DeleteRepositoryCommand,
  PutRepositoryTriggersCommand,
  type PutFileEntry,
} from '@aws-sdk/client-codecommit';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import type { CodeCommitRepositoryProvider } from '../codecommit-repository-provider.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { generatedNameFor } from '../../resource-name.js';
import type { CreateContext, ResourceCreateResult } from '../../../types/resource.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import {
  DEFAULT_SEED_BRANCH,
  toSdkTagMap,
  toSdkTriggers,
  type CfnCode,
  type CfnTag,
  type CfnTrigger,
} from './shared.js';
import { continueAfterDeadline } from '../../../deployment/resource-deadline.js';

/** Must make no AWS call: it also runs before a replacement's delete. */
export function createPreflight(
  this: CodeCommitRepositoryProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): { repositoryName: string; lists: ReturnType<CodeCommitRepositoryProvider['readDesiredLists']> } {
  const repositoryName =
    (properties['RepositoryName'] as string | undefined) ||
    generatedNameFor('AWS::CodeCommit::Repository', logicalId);

  const lists = this.readDesiredLists(
    logicalId,
    resourceType,
    { Triggers: properties['Triggers'], Tags: properties['Tags'] },
    undefined
  );
  return { repositoryName, lists };
}

export async function create(
  this: CodeCommitRepositoryProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating CodeCommit Repository ${logicalId}`);

  const { repositoryName, lists } = createPreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  let leftLiveName: string | undefined;
  try {
    const tags = toSdkTagMap(lists.Tags as CfnTag[]);
    const description = properties['RepositoryDescription'] as string | undefined;
    const kmsKeyId = properties['KmsKeyId'] as string | undefined;

    const response = await this.getCreateClient().send(
      new CreateRepositoryCommand({
        repositoryName,
        ...(description !== undefined ? { repositoryDescription: description } : {}),
        ...(kmsKeyId !== undefined ? { kmsKeyId } : {}),
        ...(tags ? { tags } : {}),
      })
    );

    const metadata = response.repositoryMetadata;
    if (!metadata?.repositoryName) {
      throw new Error('CreateRepository did not return repository metadata');
    }
    const createdName = metadata.repositoryName;
    leftLiveName = createdName;
    // Report before the Code seed and triggers, which can fail.
    reportCreatedResource(logicalId, resourceType, createdName);

    // A throwing create() returns no physicalId for rollback, so delete the new repository here
    // before re-throwing.
    try {
      const code = properties['Code'] as CfnCode | undefined;
      if (code) {
        await this.seedInitialCommit(createdName, code);
      }
      const triggers = lists.Triggers as CfnTrigger[];
      if (triggers.length > 0) {
        await this.getClient().send(
          new PutRepositoryTriggersCommand({
            repositoryName: createdName,
            triggers: toSdkTriggers(triggers),
          })
        );
        this.logger.debug(`Applied ${triggers.length} trigger(s) to ${createdName}`);
      }
    } catch (postCreateError) {
      this.logger.warn(
        `Post-create step failed for CodeCommit Repository ${logicalId}; deleting the ` +
          `just-created repository ${createdName} to avoid an orphan`
      );
      if (
        await continueAfterDeadline(() =>
          this.bestEffortDelete(createdName, maskerOrIdentity(context?.maskSecrets))
        )
      ) {
        retractCreatedResource(logicalId, resourceType, leftLiveName);
        leftLiveName = undefined;
      }
      // An "already exists" from here is an auxiliary object's, not a repository name collision.
      throw markAuxiliaryFailure(postCreateError, logicalId);
    }

    this.logger.debug(`Successfully created CodeCommit Repository ${logicalId}: ${createdName}`);

    return {
      physicalId: createdName,
      attributes: this.toAttributes(metadata),
      copyIdentity: metadata.repositoryId || undefined,
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create CodeCommit Repository ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          repositoryName,
          cause
        )
    );
    if (leftLiveName !== undefined) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, leftLiveName);
    }
    throw thrown;
  }
}

/** Create-only: CloudFormation ignores `Code` on update. */
export async function seedInitialCommit(
  this: CodeCommitRepositoryProvider,
  repositoryName: string,
  code: CfnCode
): Promise<void> {
  const bucket = code.S3?.Bucket;
  const key = code.S3?.Key;
  if (typeof bucket !== 'string' || typeof key !== 'string' || !bucket || !key) {
    throw new Error('Code.S3 requires string Bucket and Key');
  }
  const versionId = typeof code.S3?.ObjectVersion === 'string' ? code.S3.ObjectVersion : undefined;
  const branchName =
    typeof code.BranchName === 'string' && code.BranchName ? code.BranchName : DEFAULT_SEED_BRANCH;

  const obj = await this.getS3Client().send(
    new GetObjectCommand({ Bucket: bucket, Key: key, ...(versionId && { VersionId: versionId }) })
  );
  if (!obj.Body) {
    throw new Error(`Code.S3 object s3://${bucket}/${key} returned an empty body`);
  }
  const zipBytes = await obj.Body.transformToByteArray();

  // Imported lazily: every provider module is loaded at registration, and only a Code-seeded
  // create needs a zip reader.
  const { default: AdmZip } = await import('adm-zip');
  const zip = new AdmZip(Buffer.from(zipBytes));
  const putFiles: PutFileEntry[] = [];
  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;
    putFiles.push({ filePath: entry.entryName, fileContent: entry.getData() });
  }
  if (putFiles.length === 0) {
    this.logger.warn(
      `Code.S3 object s3://${bucket}/${key} contained no files; skipping seed commit for ${repositoryName}`
    );
    return;
  }

  await this.getCreateClient().send(
    new CreateCommitCommand({
      repositoryName,
      branchName,
      commitMessage: 'Initial commit',
      putFiles,
    })
  );
  this.logger.debug(
    `Seeded ${repositoryName} with ${putFiles.length} file(s) on branch ${branchName}`
  );
}

/** Must never throw: the caller re-throws the original post-create error. */
export async function bestEffortDelete(
  this: CodeCommitRepositoryProvider,
  repositoryName: string,
  mask: MaskerFn
): Promise<boolean> {
  try {
    await this.getClient().send(new DeleteRepositoryCommand({ repositoryName }));
    return true;
  } catch (cleanupError) {
    const cleanupFailure = describeAwsFailure(cleanupError);
    const cleanupHead = `Failed to clean up CodeCommit Repository ${repositoryName} after a post-create failure: `;
    if (cleanupFailure.redacted) {
      this.logger.debug(mask(`${cleanupHead}${cleanupFailure.detail}`));
    }
    this.logger.warn(
      mask(
        `${cleanupHead}${cleanupFailure.redacted ? cleanupFailure.summary : cleanupFailure.detail}`
      )
    );
    return false;
  }
}
