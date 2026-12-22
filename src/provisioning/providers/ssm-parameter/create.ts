import { PutParameterCommand, type ParameterType } from '@aws-sdk/client-ssm';
import { displaySafe } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { generatedNameFor } from '../../resource-name.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import type { ResourceCreateResult, CreateContext } from '../../../types/resource.js';
import { SSMParameterProvider, ssmPoliciesParameter } from '../ssm-parameter-provider.js';

export function createPreflight(
  this: SSMParameterProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): { ssmTags: ReturnType<typeof SSMParameterProvider.desiredSsmTags>; value: string } {
  const ssmTags = SSMParameterProvider.desiredSsmTags(properties['Tags'], resourceType, logicalId);
  const value = properties['Value'] as string | undefined;
  if (!value) {
    throw new ProvisioningError(
      `Value is required for SSM parameter ${displaySafe(logicalId)}`,
      resourceType,
      logicalId
    );
  }
  return { ssmTags, value };
}

export async function create(
  this: SSMParameterProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const mask = maskerOrIdentity(context?.maskSecrets);
  const { ssmTags, value } = createPreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );
  const debug = (message: string): void => this.logger.debug(mask(message));
  debug(`Creating SSM parameter ${displaySafe(logicalId)}`);

  const name =
    (properties['Name'] as string | undefined) ||
    generatedNameFor('AWS::SSM::Parameter', logicalId);
  const type = (properties['Type'] as string | undefined) || 'String';

  try {
    const putParams: import('@aws-sdk/client-ssm').PutParameterCommandInput = {
      Name: name,
      Type: type as ParameterType,
      Value: value,
      Description: properties['Description'] as string | undefined,
      Overwrite: false,
    };
    if (properties['AllowedPattern']) {
      putParams.AllowedPattern = properties['AllowedPattern'] as string;
    }
    if (properties['Tier']) {
      putParams.Tier = properties['Tier'] as import('@aws-sdk/client-ssm').ParameterTier;
    }
    const policies = ssmPoliciesParameter(properties['Policies']);
    if (policies !== undefined) putParams.Policies = policies;
    if (properties['DataType']) {
      putParams.DataType = properties['DataType'] as string;
    }

    // Tags go on PutParameter so SCPs on aws:RequestTag see them; AWS refuses Tags with Overwrite:
    // true.
    if (ssmTags.length > 0) putParams.Tags = ssmTags;

    await (await this.getCreateClient()).send(new PutParameterCommand(putParams));

    debug(
      `Successfully created SSM parameter ${displaySafe(logicalId)}: ${displaySafe(mask(name))}`
    );

    const arn = await this.buildParameterArn(name, mask);

    return {
      physicalId: name,
      attributes: {
        Type: type as ParameterType,
        Value: value,
        // Spread conditionally: an undefined-valued key survives structuredClone into the state
        // record.
        ...(arn !== undefined && { Arn: arn }),
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create SSM parameter ${displaySafe(logicalId)}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}
