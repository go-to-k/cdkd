import { noteUnreadKeys } from '../../unread-keys.js';
import type { ReadCurrentStateContext } from '../../../types/resource.js';
import {
  GetRepositoryCommand,
  GetRepositoryTriggersCommand,
  ListTagsForResourceCommand,
  RepositoryDoesNotExistException,
  type RepositoryMetadata,
} from '@aws-sdk/client-codecommit';
import type { CodeCommitRepositoryProvider } from '../codecommit-repository-provider.js';
import { normalizeAwsTagsToCfn, resolveExplicitPhysicalId } from '../../import-helpers.js';
import type {
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { triggersToCfn } from './shared.js';
import { isPermissionDenial } from '../../identity-read-denied.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { errorNamed, readAbsenceInRegion } from '../../resource-absence.js';

export async function readCurrentState(
  this: CodeCommitRepositoryProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string,
  _properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let metadata: RepositoryMetadata | undefined;
  try {
    metadata = await this.getRepositoryMetadata(physicalId);
  } catch (err) {
    if (err instanceof RepositoryDoesNotExistException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!metadata) return undefined;

  const arn = metadata.Arn;
  const repositoryName = metadata.repositoryName ?? physicalId;
  let tags: Array<{ Key: string; Value: string }> = [];
  let triggers: Array<Record<string, unknown>> | undefined;
  try {
    const [tagsResp, triggersResp] = await Promise.all([
      arn
        ? this.getClient().send(new ListTagsForResourceCommand({ resourceArn: arn }))
        : Promise.resolve(undefined),
      this.getClient()
        .send(new GetRepositoryTriggersCommand({ repositoryName }))
        .catch((err: unknown) => {
          if (err instanceof RepositoryDoesNotExistException) throw err;
          const name = (err as { name?: unknown } | null)?.name;
          const errorClass =
            typeof name === 'string' && /^[A-Za-z0-9]{1,64}$/.test(name) ? name : 'an error';
          const hint = isPermissionDenial(err) ? '; allow codecommit:GetRepositoryTriggers' : '';
          this.logger.warn(
            safeMsg`CodeCommit repository ${repositoryName}: Triggers not read (${errorClass}${hint}), so they are not compared.`
          );
          noteUnreadKeys(context, ['Triggers']);
          return undefined;
        }),
    ]);
    if (tagsResp) tags = normalizeAwsTagsToCfn(tagsResp.tags);
    if (triggersResp) triggers = triggersToCfn(triggersResp.triggers);
  } catch (err) {
    if (err instanceof RepositoryDoesNotExistException) return RESOURCE_NOT_FOUND;
    throw err;
  }

  return {
    RepositoryName: metadata.repositoryName ?? '',
    RepositoryDescription: metadata.repositoryDescription ?? '',
    KmsKeyId: metadata.kmsKeyId ?? '',
    Tags: tags,
    ...(triggers !== undefined && { Triggers: triggers }),
  };
}

export async function importImpl(
  this: CodeCommitRepositoryProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'RepositoryName');
  if (explicit) {
    try {
      const resp = await this.getClient().send(
        new GetRepositoryCommand({ repositoryName: explicit })
      );
      return resp.repositoryMetadata?.repositoryName
        ? { physicalId: explicit, attributes: this.toAttributes(resp.repositoryMetadata) }
        : null;
    } catch (err) {
      if (err instanceof RepositoryDoesNotExistException) return null;
      throw err;
    }
  }

  return null;
}

export function readResourceAbsence(
  this: CodeCommitRepositoryProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
): Promise<boolean | undefined> {
  if (resourceType !== 'AWS::CodeCommit::Repository' || !physicalId) {
    return Promise.resolve(undefined);
  }
  const client = this.getClient();
  return readAbsenceInRegion(
    client,
    context.expectedRegion,
    async () => {
      const resp = await client.send(new GetRepositoryCommand({ repositoryName: physicalId }));
      return resp.repositoryMetadata?.repositoryName === physicalId ? false : undefined;
    },
    (error) => errorNamed(error, 'RepositoryDoesNotExistException')
  );
}
