import { noteUnreadKeys } from '../../unread-keys.js';
import { readCopyIdentityInRegion } from '../../recreated-copy-identity.js';
import type { ReadCurrentStateContext } from '../../../types/resource.js';
import {
  GetRepositoryCommand,
  GetRepositoryTriggersCommand,
  ListRepositoriesCommand,
  ListTagsForResourceCommand,
  RepositoryDoesNotExistException,
  type RepositoryMetadata,
} from '@aws-sdk/client-codecommit';
import type { CodeCommitRepositoryProvider } from '../codecommit-repository-provider.js';
import { normalizeAwsTagsToCfn, readNameProperty } from '../../import-helpers.js';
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

/** GetRepository refuses any other text, such as an unresolved dynamic reference. */
const REPOSITORY_NAME = /^(?!.*\.git$)[\w.-]{1,100}$/;

export async function importImpl(
  this: CodeCommitRepositoryProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const known = input.knownPhysicalId || undefined;
  const templateName = readNameProperty(input, 'RepositoryName');
  // CloudFormation's physical id is the repository id, and another repository can hold the name.
  if (known !== undefined && input.knownPhysicalIdFromCloudFormation === true) {
    return importByRepositoryId.call(this, known, templateName);
  }
  const name = known ?? templateName;
  if (name === undefined) return null;
  const metadata = await repositoryNamed.call(this, name);
  if (metadata?.repositoryName) {
    return {
      physicalId: name,
      attributes: this.toAttributes(metadata),
      attributesFromAws: true,
    };
  }
  return null;
}

async function repositoryNamed(
  this: CodeCommitRepositoryProvider,
  repositoryName: string
): Promise<RepositoryMetadata | undefined> {
  try {
    const resp = await this.getClient().send(new GetRepositoryCommand({ repositoryName }));
    return resp.repositoryMetadata;
  } catch (err) {
    if (err instanceof RepositoryDoesNotExistException) return undefined;
    throw err;
  }
}

/** CodeCommit has no read by id, so the template's name is tried before listing every repository. */
async function importByRepositoryId(
  this: CodeCommitRepositoryProvider,
  repositoryId: string,
  templateName: string | undefined
): Promise<ResourceImportResult | null> {
  const adopt = async (name: string): Promise<ResourceImportResult | null> => {
    const metadata = await repositoryNamed.call(this, name);
    return metadata?.repositoryId === repositoryId && metadata.repositoryName
      ? { physicalId: metadata.repositoryName, attributes: this.toAttributes(metadata) }
      : null;
  };
  const named =
    templateName !== undefined && REPOSITORY_NAME.test(templateName)
      ? await adopt(templateName)
      : null;
  if (named) return named;
  let nextToken: string | undefined;
  do {
    const page = await this.getClient().send(
      new ListRepositoriesCommand(nextToken === undefined ? {} : { nextToken })
    );
    const match = page.repositories?.find((r) => r.repositoryId === repositoryId);
    if (match?.repositoryName) return adopt(match.repositoryName);
    nextToken = page.nextToken;
  } while (nextToken);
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

export function recreatedCopyIdentity(
  this: CodeCommitRepositoryProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string; signal?: AbortSignal }
): Promise<string | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::CodeCommit::Repository' || !physicalId) {
    return Promise.resolve(undefined);
  }
  const client = this.getClient();
  return readCopyIdentityInRegion(
    client,
    context,
    async (options) => {
      const resp = await client.send(
        new GetRepositoryCommand({ repositoryName: physicalId }),
        options
      );
      const metadata = resp.repositoryMetadata;
      return metadata?.repositoryName === physicalId
        ? metadata.repositoryId || undefined
        : undefined;
    },
    (error) => errorNamed(error, 'RepositoryDoesNotExistException')
  );
}
