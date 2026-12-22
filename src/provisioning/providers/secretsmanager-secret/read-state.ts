import type { SecretsManagerSecretProvider } from '../secretsmanager-secret-provider.js';
import { DescribeSecretCommand, ResourceNotFoundException } from '@aws-sdk/client-secrets-manager';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import {
  type ReadTag,
  settleWrittenTags,
  takeTagWrite,
  type TagWrite,
} from '../../tags-own-write-baseline.js';
import { warnUnsettledMember } from '../../settle-after-own-write.js';
import {
  RESOURCE_NOT_FOUND,
  type ReadCurrentStateContext,
  type ResourceImportInput,
  type ResourceImportResult,
  type ResourceNotFound,
} from '../../../types/resource.js';

export async function readCurrentState(
  this: SecretsManagerSecretProvider,
  physicalId: string,
  logicalId: string,
  _resourceType: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const tagsWritten =
    context?.afterOwnWrite === true
      ? takeTagWrite('AWS::SecretsManager::Secret', physicalId)
      : undefined;
  const tagsSettle =
    properties !== undefined && Object.keys(properties).length > 0 ? tagsWritten : undefined;
  try {
    const resp = await this.smClient.send(new DescribeSecretCommand({ SecretId: physicalId }));
    const result: Record<string, unknown> = {};
    if (resp.Name !== undefined) result['Name'] = resp.Name;
    result['Description'] = resp.Description ?? '';
    result['KmsKeyId'] = resp.KmsKeyId ?? '';
    result['ReplicaRegions'] = (resp.ReplicationStatus ?? []).map((r) => {
      const out: Record<string, unknown> = {};
      if (r.Region) out['Region'] = r.Region;
      if (r.KmsKeyId) out['KmsKeyId'] = r.KmsKeyId;
      return out;
    });
    const tags = normalizeAwsTagsToCfn(resp.Tags);
    result['Tags'] =
      tagsSettle === undefined
        ? tags
        : await this.settleSecretTags(physicalId, logicalId, tags, tagsSettle);
    if (resp.Type !== undefined) result['Type'] = resp.Type;
    return result;
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
}

export async function settleSecretTags(
  this: SecretsManagerSecretProvider,
  physicalId: string,
  logicalId: string,
  first: ReadTag[],
  written: TagWrite
): Promise<ReadTag[]> {
  // Keep positional args: `gen-nested-key-coverage` reads object literals in readCurrentState
  // paths as reverse-map keys.
  return settleWrittenTags(
    () => Promise.resolve(first),
    async () =>
      normalizeAwsTagsToCfn(
        (await this.smClient.send(new DescribeSecretCommand({ SecretId: physicalId }))).Tags
      ),
    written,
    this.tagsBaselineRereadDelaysMs,
    () => warnUnsettledMember(this.logger, logicalId, 'AWS::SecretsManager::Secret', 'Tags')
  );
}

export async function importImpl(
  this: SecretsManagerSecretProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    try {
      const resp = await this.smClient.send(
        new DescribeSecretCommand({ SecretId: input.knownPhysicalId })
      );
      return resp.ARN ? { physicalId: resp.ARN, attributes: {} } : null;
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return null;
      throw err;
    }
  }

  const name =
    typeof input.properties?.['Name'] === 'string' ? input.properties['Name'] : undefined;
  if (name) {
    try {
      const resp = await this.smClient.send(new DescribeSecretCommand({ SecretId: name }));
      return resp.ARN ? { physicalId: resp.ARN, attributes: {} } : null;
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return null;
      throw err;
    }
  }

  return null;
}
