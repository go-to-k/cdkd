import type { CloudControlProvider } from '../cloud-control-provider.js';
import { getStackRecords } from '../../deployment/stack-records-scope.js';
import type { DeleteContext } from '../region-check.js';
import {
  ecrRepositorySteps,
  eventBusSteps,
  eventSourceMappingSteps,
  iamGroupSteps,
  iamRoleSteps,
  namespaceSteps,
  securityGroupSteps,
  tableBucketSteps,
  vectorBucketSteps,
  vpcSteps,
  type CcDeleteAround,
  type CcDeleteResult,
} from './sdk-pre-delete-steps.js';

/**
 * A pre-delete step makes no call when the stack holds no record it could touch; a failure it
 * throws must stop the delete.
 */
export type CcPreDeleteStep = (
  provider: CloudControlProvider,
  logicalId: string,
  physicalId: string
) => Promise<void>;

/** Never fall back to the ambient region: it could act on a same-named resource elsewhere. */
async function vettedRegion(
  provider: CloudControlProvider,
  resourceType: string,
  logicalId: string,
  physicalId: string
): Promise<string> {
  const { directDeleteRegion } = await import('./write-only-delete-parameters.js');
  return directDeleteRegion(provider.cloudControlClient, resourceType, logicalId, physicalId);
}

const kmsKeyDetachPipes: CcPreDeleteStep = async (provider, logicalId, physicalId) => {
  const view = getStackRecords();
  const records = view === undefined ? [] : [...view.live(), ...view.survivors()];
  if (!records.some(([, record]) => record.resourceType === 'AWS::Pipes::Pipe')) return;
  const { detachPipesFromLeavingKey } = await import('../providers/pipes/key-referent-detach.js');
  await detachPipesFromLeavingKey(
    physicalId,
    logicalId,
    await vettedRegion(provider, 'AWS::KMS::Key', logicalId, physicalId),
    provider.logger
  );
};

const targetGroupDetachServices: CcPreDeleteStep = async (provider, _logicalId, physicalId) => {
  const { detachKeptServiceHolders } = await import('../providers/ecs/service-removal-keep.js');
  await detachKeptServiceHolders(
    { kind: 'target-group', arn: physicalId },
    provider.cloudControlClient,
    provider.logger
  );
};

/**
 * The registry handler refuses a service holding instances, so a detach needs the drain wait
 * before the delete.
 */
const cloudMapServiceDetachServices: CcPreDeleteStep = async (provider, logicalId, physicalId) => {
  const { detachKeptServiceHolders } = await import('../providers/ecs/service-removal-keep.js');
  const detached = await detachKeptServiceHolders(
    { kind: 'registry', id: physicalId },
    provider.cloudControlClient,
    provider.logger
  );
  if (detached === 0) return;
  const region = await vettedRegion(
    provider,
    'AWS::ServiceDiscovery::Service',
    logicalId,
    physicalId
  );
  const { ServiceDiscoveryClient } = await import('@aws-sdk/client-servicediscovery');
  const { ambientClientDefaults } = await import('../../utils/ambient-client-defaults.js');
  const { waitForInstancesDrained } = await import('../providers/servicediscovery/service.js');
  const client = new ServiceDiscoveryClient({
    ...ambientClientDefaults(),
    region,
  });
  try {
    await waitForInstancesDrained(client, physicalId, logicalId, provider.logger);
  } catch (error) {
    if (!(error instanceof Error && error.name === 'ServiceNotFound')) throw error;
  } finally {
    client.destroy();
  }
};

export type SdkPreDeleteParity =
  | { readonly kind: 'none' }
  | { readonly kind: 'cc-runs'; readonly step: CcPreDeleteStep }
  | { readonly kind: 'cc-runs'; readonly around: CcDeleteAround }
  | { readonly kind: 'cc-runs'; readonly where: string }
  | { readonly kind: 'handler'; readonly note: string }
  | { readonly kind: 'gap'; readonly issue: number; readonly note: string };

const NONE: SdkPreDeleteParity = { kind: 'none' };
const around = (wrap: CcDeleteAround): SdkPreDeleteParity => ({ kind: 'cc-runs', around: wrap });
const handler = (note: string): SdkPreDeleteParity => ({ kind: 'handler', note });
const HOLDER = 'the surviving-holder skip in cloud-control/delete.ts (deleteInIdLogScope)';

export const SDK_PRE_DELETE_PARITY: ReadonlyMap<string, SdkPreDeleteParity> = new Map([
  ['AWS::ApiGateway::Authorizer', NONE],
  ['AWS::ApiGateway::Method', NONE],
  ['AWS::ApiGateway::RestApi', NONE],
  ['AWS::ApiGateway::Stage', NONE],
  ['AWS::ApiGatewayV2::Authorizer', NONE],
  ['AWS::ApiGatewayV2::Integration', NONE],
  ['AWS::ApiGatewayV2::Route', NONE],
  ['AWS::ApiGatewayV2::Stage', NONE],
  ['AWS::AppSync::GraphQLApi', NONE],
  ['AWS::BedrockAgentCore::Evaluator', NONE],
  ['AWS::BedrockAgentCore::Runtime', NONE],
  ['AWS::CloudFront::CloudFrontOriginAccessIdentity', NONE],
  ['AWS::CloudFront::Distribution', NONE],
  ['AWS::CloudFront::OriginAccessControl', NONE],
  ['AWS::CodeCommit::Repository', NONE],
  ['AWS::Cognito::UserPool', NONE],
  ['AWS::EC2::InternetGateway', NONE],
  ['AWS::EC2::NetworkAcl', NONE],
  ['AWS::EC2::RouteTable', NONE],
  ['AWS::EC2::SecurityGroup', around(securityGroupSteps)],
  ['AWS::EC2::VPC', around(vpcSteps)],
  ['AWS::EC2::VPCEndpoint', NONE],
  ['AWS::ECR::Repository', around(ecrRepositorySteps)],
  ['AWS::ECS::Service', { kind: 'cc-runs', where: HOLDER }],
  ['AWS::EFS::MountTarget', NONE],
  ['AWS::ElasticLoadBalancingV2::Listener', { kind: 'cc-runs', where: HOLDER }],
  ['AWS::ElasticLoadBalancingV2::LoadBalancer', NONE],
  [
    'AWS::ElasticLoadBalancingV2::TargetGroup',
    { kind: 'cc-runs', step: targetGroupDetachServices },
  ],
  ['AWS::Events::Archive', NONE],
  ['AWS::Events::EventBus', around(eventBusSteps)],
  ['AWS::Glue::Crawler', NONE],
  ['AWS::Glue::Database', NONE],
  ['AWS::Glue::Job', NONE],
  ['AWS::Glue::Workflow', NONE],
  ['AWS::IAM::Group', around(iamGroupSteps)],
  [
    'AWS::IAM::InstanceProfile',
    handler('iam:RemoveRoleFromInstanceProfile (delete-blocker-rows-storage.ts)'),
  ],
  [
    'AWS::IAM::ManagedPolicy',
    handler('detaches the declared principals, deletes versions (delete-blocker-rows-storage.ts)'),
  ],
  ['AWS::IAM::Role', around(iamRoleSteps)],
  [
    'AWS::IAM::User',
    handler(
      'iam:RemoveUserFromGroup, DetachUserPolicy, DeleteUserPolicy, DeleteLoginProfile, DeleteAccessKey (delete-blocker-rows-storage.ts)'
    ),
  ],
  ['AWS::KMS::Alias', NONE],
  ['AWS::KMS::Key', { kind: 'cc-runs', step: kmsKeyDetachPipes }],
  [
    'AWS::LakeFormation::DataLakeSettings',
    { kind: 'cc-runs', where: 'the hand-over of an APPEND record in cloud-control/delete.ts' },
  ],
  ['AWS::Lambda::EventSourceMapping', around(eventSourceMappingSteps)],
  ['AWS::Lambda::NetworkConnector', NONE],
  ['AWS::Lambda::Url', NONE],
  ['AWS::Lambda::WebFunctionEndpoint', NONE],
  ['AWS::Lambda::WebFunctionRevision', NONE],
  ['AWS::Logs::Delivery', NONE],
  ['AWS::Logs::DeliveryDestination', NONE],
  ['AWS::Logs::DeliverySource', NONE],
  ['AWS::RDS::DBProxy', NONE],
  ['AWS::RDS::DBProxyEndpoint', NONE],
  [
    'AWS::Route53::HostedZone',
    handler(
      'route53:DeleteQueryLoggingConfig, UpdateHostedZoneFeatures (delete-blocker-rows-services.ts)'
    ),
  ],
  ['AWS::S3Tables::TableBucket', around(tableBucketSteps)],
  ['AWS::S3Vectors::VectorBucket', around(vectorBucketSteps)],
  [
    'AWS::SecretsManager::Secret',
    handler('secretsmanager:RemoveRegionsFromReplication (delete-blocker-rows-storage.ts)'),
  ],
  ['AWS::ServiceDiscovery::HttpNamespace', around(namespaceSteps)],
  ['AWS::ServiceDiscovery::PrivateDnsNamespace', around(namespaceSteps)],
  ['AWS::ServiceDiscovery::Service', { kind: 'cc-runs', step: cloudMapServiceDetachServices }],
  ['AWS::SNS::Topic', { kind: 'cc-runs', where: 'cloud-control/sns-topic-subscriptions.ts' }],
  ['AWS::SQS::Queue', NONE],
  ['AWS::SSM::Document', NONE],
  ['AWS::SSM::Parameter', NONE],
  ['AWS::StepFunctions::StateMachine', NONE],
  ['AWS::WAFv2::WebACL', NONE],
]);

export async function runCcPreDeleteStep(
  provider: CloudControlProvider,
  resourceType: string,
  logicalId: string,
  physicalId: string
): Promise<void> {
  const row = SDK_PRE_DELETE_PARITY.get(resourceType);
  if (row?.kind === 'cc-runs' && 'step' in row) await row.step(provider, logicalId, physicalId);
}

export function runCcDeleteAround(
  provider: CloudControlProvider,
  resourceType: string,
  logicalId: string,
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  context: DeleteContext | undefined,
  deleteViaCc: () => Promise<CcDeleteResult>
): Promise<CcDeleteResult> {
  const row = SDK_PRE_DELETE_PARITY.get(resourceType);
  if (row?.kind !== 'cc-runs' || !('around' in row)) return deleteViaCc();
  return row.around(
    { provider, resourceType, logicalId, physicalId, properties, context },
    deleteViaCc
  );
}
