import type { SecretsManagerSecretProvider } from '../secretsmanager-secret-provider.js';
import { CreateSecretCommand } from '@aws-sdk/client-secrets-manager';
import { requireConfigObject } from '../../config-shape.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { generatedNameFor } from '../../resource-name.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import type { ResourceCreateResult, CreateContext } from '../../../types/resource.js';
import { generateMemberRefusal, requireSecretStringShape } from './shared.js';
import { noteWrittenSecretVersion } from '../../secret-written-versions.js';
import { withoutRefusedEmptyLists } from '../../refused-empty-lists.js';

/** Validate only; never generate the secret value here. */
export function createPreflight(
  this: SecretsManagerSecretProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): { desiredTags: ReturnType<typeof refuseMalformedDesiredTags> } {
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  const log = this.operationSinks(context?.maskSecrets, [[properties['Name'], properties['Name']]]);
  const name =
    (properties['Name'] as string | undefined) ||
    generatedNameFor('AWS::SecretsManager::Secret', logicalId);
  try {
    const rawGenerate = properties['GenerateSecretString'];
    if (rawGenerate != null) {
      const generateConfig = requireConfigObject(
        rawGenerate,
        'AWS::SecretsManager::Secret GenerateSecretString'
      );
      const refusal = generateMemberRefusal(generateConfig);
      if (refusal !== undefined) throw new Error(refusal);
    } else if (properties['SecretString'] !== undefined && properties['SecretString'] !== '') {
      requireSecretStringShape(properties['SecretString']);
    }
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create secret ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          name,
          cause
        ),
      true
    );
  }
  return { desiredTags };
}

export async function create(
  this: SecretsManagerSecretProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  properties = withoutRefusedEmptyLists(resourceType, properties, 'create');
  const log = this.operationSinks(context?.maskSecrets, [[properties['Name'], properties['Name']]]);
  const { value: v } = log;
  log.debug(`Creating secret ${logicalId}`);
  const { desiredTags } = this.refuseCreate(logicalId, resourceType, properties, context);

  const name =
    (properties['Name'] as string | undefined) ||
    generatedNameFor('AWS::SecretsManager::Secret', logicalId);

  try {
    let secretString: string | undefined;
    const rawGenerate = properties['GenerateSecretString'];

    // `!= null`, not truthiness: a falsy malformed block must not silently create a secret with no
    // version.
    if (rawGenerate != null) {
      // Refuse even on replay: downgrading would mint a wrong password or create a secret with no
      // version.
      const generateConfig = requireConfigObject(
        rawGenerate,
        'AWS::SecretsManager::Secret GenerateSecretString'
      );
      secretString = this.generateSecretString(generateConfig);
    } else if (properties['SecretString'] !== undefined && properties['SecretString'] !== '') {
      // `''` creates no version here, while update() treats `''` as a value; the gates differ on
      // purpose.
      secretString = requireSecretStringShape(properties['SecretString']);
    }
    if (secretString === undefined) {
      log.warn(
        `AWS::SecretsManager::Secret ${logicalId} declares no secret value (neither ` +
          `GenerateSecretString nor a non-empty SecretString); the secret is created with NO ` +
          `version. Consumers reading it will fail until a value is set.`
      );
    }

    const createParams: import('@aws-sdk/client-secrets-manager').CreateSecretCommandInput = {
      Name: name,
    };
    if (secretString) createParams.SecretString = secretString;
    if (properties['Description']) createParams.Description = properties['Description'] as string;
    if (properties['KmsKeyId']) createParams.KmsKeyId = properties['KmsKeyId'] as string;
    if (properties['Tags'] != null) {
      createParams.Tags = desiredTags;
    }
    if (properties['ReplicaRegions']) {
      const replicaRegions = properties['ReplicaRegions'] as Array<Record<string, unknown>>;
      createParams.AddReplicaRegions = replicaRegions.map((r) => ({
        Region: r['Region'] as string,
        KmsKeyId: r['KmsKeyId'] as string | undefined,
      }));
    }
    if (properties['Type']) createParams.Type = properties['Type'] as string;

    const response = await this.smClient.send(new CreateSecretCommand(createParams));

    const secretArn = response.ARN;
    if (!secretArn) {
      throw new Error('CreateSecret did not return ARN');
    }
    noteWrittenSecretVersion([secretArn], response.VersionId);

    log.debug(`Successfully created secret ${logicalId}: ${v(secretArn)}`);

    return {
      physicalId: secretArn,
      attributes: {
        Id: secretArn,
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create secret ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          name,
          cause
        ),
      true
    );
  }
}
