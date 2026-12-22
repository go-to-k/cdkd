import type { UpdateContext } from '../types/resource/contexts.js';
import type { JsonPatchOp } from './json-patch-generator.js';

export interface CcReadBackExclusiveKey {
  readonly readBack: string;
  readonly writtenAs: readonly string[];
}

/** Add a type only after measuring the refusal, never from its schema. */
export const CC_READ_BACK_EXCLUSIVE_KEYS: Readonly<
  Record<string, readonly CcReadBackExclusiveKey[]>
> = {
  'AWS::AppSync::FunctionConfiguration': [
    { readBack: 'Code', writtenAs: ['CodeS3Location'] },
    { readBack: 'RequestMappingTemplate', writtenAs: ['RequestMappingTemplateS3Location'] },
    { readBack: 'ResponseMappingTemplate', writtenAs: ['ResponseMappingTemplateS3Location'] },
  ],
  'AWS::AppSync::Resolver': [
    { readBack: 'Code', writtenAs: ['CodeS3Location'] },
    { readBack: 'RequestMappingTemplate', writtenAs: ['RequestMappingTemplateS3Location'] },
    { readBack: 'ResponseMappingTemplate', writtenAs: ['ResponseMappingTemplateS3Location'] },
  ],
  'AWS::Bedrock::Flow': [
    { readBack: 'Definition', writtenAs: ['DefinitionString', 'DefinitionS3Location'] },
  ],
  'AWS::DocDB::DBCluster': [
    { readBack: 'MasterUserSecretKmsKeyId', writtenAs: ['RotateMasterUserPassword'] },
  ],
  // A VPC endpoint target is read back under both VpcEndpointId and GatewayId.
  'AWS::EC2::Route': [
    {
      readBack: 'GatewayId',
      writtenAs: [
        'CarrierGatewayId',
        'CoreNetworkArn',
        'EgressOnlyInternetGatewayId',
        'InstanceId',
        'LocalGatewayId',
        'NatGatewayId',
        'NetworkInterfaceId',
        'OdbNetworkArn',
        'TransitGatewayId',
        'VpcEndpointId',
        'VpcPeeringConnectionId',
      ],
    },
  ],
  'AWS::Events::EventBusPolicy': [
    { readBack: 'Statement', writtenAs: ['Action', 'Principal', 'Condition'] },
  ],
  'AWS::KinesisFirehose::DeliveryStream': [
    { readBack: 'ExtendedS3DestinationConfiguration', writtenAs: ['S3DestinationConfiguration'] },
  ],
  'AWS::StepFunctions::StateMachineAlias': [
    { readBack: 'RoutingConfiguration', writtenAs: ['DeploymentPreference'] },
  ],
};

export function hasCcReadBackExclusiveKeys(resourceType: string): boolean {
  return Object.prototype.hasOwnProperty.call(CC_READ_BACK_EXCLUSIVE_KEYS, resourceType);
}

export async function withCcReadBackExclusiveKeyRemovals(
  resourceType: string,
  patch: JsonPatchOp[],
  desired: Record<string, unknown>,
  readLiveModel: () => Promise<Record<string, unknown> | undefined>,
  context?: Pick<
    UpdateContext,
    'desiredFromAwsReadback' | 'declaredEmptyProperties' | 'declaredSetProperties'
  >
): Promise<JsonPatchOp[]> {
  const pairs = hasCcReadBackExclusiveKeys(resourceType)
    ? CC_READ_BACK_EXCLUSIVE_KEYS[resourceType]!
    : [];
  const revert = context?.desiredFromAwsReadback === true;
  const declared = (key: string): boolean =>
    revert
      ? context?.declaredSetProperties?.has(key) === true ||
        context?.declaredEmptyProperties?.has(key) === true
      : Object.prototype.hasOwnProperty.call(desired, key);
  const candidates = pairs.filter(
    ({ readBack, writtenAs }) =>
      patch.some((op) => writtenAs.some((key) => touchesTopLevelKey(op.path, key))) &&
      (revert || !patch.some((op) => touchesTopLevelKey(op.path, readBack))) &&
      !declared(readBack)
  );
  if (candidates.length === 0) return patch;
  const restoring = candidates.filter(({ readBack }) =>
    patch.some((op) => op.op !== 'remove' && touchesTopLevelKey(op.path, readBack))
  );
  const removing = candidates.filter((pair) => !restoring.includes(pair));
  const kept = patch.filter(
    (op) =>
      !restoring.some(({ writtenAs }) =>
        writtenAs.some((key) => touchesTopLevelKey(op.path, key))
      ) && !removing.some(({ readBack }) => touchesTopLevelKey(op.path, readBack))
  );
  if (removing.length === 0) return kept.length === patch.length ? patch : kept;
  const liveModel = await readLiveModel();
  if (liveModel === undefined) return kept.length === patch.length ? patch : kept;
  const extra: JsonPatchOp[] = removing
    .filter(({ readBack }) => Object.prototype.hasOwnProperty.call(liveModel, readBack))
    .map(({ readBack }) => ({ op: 'remove', path: `/${escapeJsonPointer(readBack)}` }));
  return extra.length === 0 && kept.length === patch.length ? patch : [...kept, ...extra];
}

function touchesTopLevelKey(path: string, key: string): boolean {
  const pointer = `/${escapeJsonPointer(key)}`;
  return path === pointer || path.startsWith(`${pointer}/`);
}

function escapeJsonPointer(key: string): string {
  return key.replace(/~/g, '~0').replace(/\//g, '~1');
}
