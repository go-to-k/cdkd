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
 * go-to-k/cdkd#8649: a step an SDK provider's `delete` runs before its delete
 * call, on something other than the resource itself, mirrored on the Cloud
 * Control delete route. A cc-api record of a type with an `sdk-coverage`
 * sticky exemption never reaches that provider on a delete: the exemption
 * flips only with a template bag, which no delete carries (#8640), so Cloud
 * Control `DeleteResource` (or a forwarded direct delete) removes it, and the
 * registry handler does only what its permissions allow.
 *
 * Each step is the SDK route's own helper, loaded on demand (provider modules
 * stay off the command tree, `lazy-provider-classes.test.ts`), run in the Cloud Control client's
 * region (the one the recorded-region pre-flight vetted), and each makes no
 * call for a stack holding no record it could touch. A failure the helper
 * throws stops the delete, as on the SDK route.
 */
export type CcPreDeleteStep = (
  provider: CloudControlProvider,
  logicalId: string,
  physicalId: string
) => Promise<void>;

/**
 * The Cloud Control client's region, refused when unresolvable, as every
 * other client this delete path pins (`directDeleteRegion`): an ambient
 * fallback could act on a same-named resource in another region.
 */
async function vettedRegion(
  provider: CloudControlProvider,
  resourceType: string,
  logicalId: string,
  physicalId: string
): Promise<string> {
  const { directDeleteRegion } = await import('./write-only-delete-parameters.js');
  return directDeleteRegion(provider.cloudControlClient, resourceType, logicalId, physicalId);
}

/** go-to-k/cdkd#7603: a pipe of this stack keeping the key as a removed `KmsKeyIdentifier`. */
const kmsKeyDetachPipes: CcPreDeleteStep = async (provider, logicalId, physicalId) => {
  // A stack without pipe records has nothing to detach: no region read, no call.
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

/** go-to-k/cdkd#7538: an ECS service of this stack keeping the target group as a removed `LoadBalancers` entry. */
const targetGroupDetachServices: CcPreDeleteStep = async (provider, _logicalId, physicalId) => {
  const { detachKeptServiceHolders } = await import('../providers/ecs/service-removal-keep.js');
  await detachKeptServiceHolders(
    { kind: 'target-group', arn: physicalId },
    provider.cloudControlClient,
    provider.logger
  );
};

/**
 * go-to-k/cdkd#7538: an ECS service of this stack keeping the registry as a
 * removed `ServiceRegistries` entry. Its tasks stay registered until the
 * deployment the detach starts replaces them, and the handler refuses a
 * service holding instances, so a detach is followed by the SDK route's drain
 * wait before the delete is sent (no wait when nothing was detached).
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
    // A service gone meanwhile has nothing left to drain: the Cloud Control
    // delete's own not-found handling decides the outcome, as the SDK route's
    // does. Any other failure stops the delete, as there.
    if (!(error instanceof Error && error.name === 'ServiceNotFound')) throw error;
  } finally {
    client.destroy();
  }
};

/**
 * One row per `sdk-coverage` sticky-exempt type (the types a cc-api record
 * keeps at delete), saying what the Cloud Control delete does about the SDK
 * delete's pre-delete steps
 * (`tests/unit/provisioning/cc-sdk-pre-delete-parity-8649.test.ts` derives
 * the population and fails on a missing or stale row):
 *
 * - `none`: the SDK delete touches nothing but the resource (a wait on, or a
 *   flag of, its own delete call included).
 * - `cc-runs`: the Cloud Control delete runs the step: `step` here (before
 *   the delete), `around` (wrapping it: a step before, a wait after, a
 *   retry of its refusal, or a hand-off to the SDK provider;
 *   `sdk-pre-delete-steps.ts`, go-to-k/cdkd#8667), or the named code path
 *   (`where`).
 * - `handler`: the registry handler does it (`note` cites its permissions).
 * - `gap`: skipped on the Cloud Control route, tracked in `issue`.
 */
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
  // Disables the distribution itself before the delete: its own resource.
  ['AWS::CloudFront::Distribution', NONE],
  ['AWS::CloudFront::OriginAccessControl', NONE],
  ['AWS::CodeCommit::Repository', NONE],
  // The protection flip runs only under --remove-protection, which hands the
  // delete to the SDK provider (delete-guards.ts).
  ['AWS::Cognito::UserPool', NONE],
  ['AWS::EC2::InternetGateway', NONE],
  ['AWS::EC2::NetworkAcl', NONE],
  ['AWS::EC2::RouteTable', NONE],
  ['AWS::EC2::SecurityGroup', around(securityGroupSteps)],
  ['AWS::EC2::VPC', around(vpcSteps)],
  ['AWS::EC2::VPCEndpoint', NONE],
  // EmptyOnDelete, the CDK autoDeleteImages tag and forceDataDelete each send
  // the forced delete (ecrRepositoryEmptyOnDelete, #8640, #8667); the step
  // compares a recorded CreatedAt first.
  ['AWS::ECR::Repository', around(ecrRepositorySteps)],
  // Scale-to-zero and the INACTIVE wait act on the service itself.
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
  // Stops a running crawler: its own resource.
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
  // Force: true is a flag of its own delete call.
  ['AWS::SSM::Document', NONE],
  ['AWS::SSM::Parameter', NONE],
  ['AWS::StepFunctions::StateMachine', NONE],
  ['AWS::WAFv2::WebACL', NONE],
]);

/**
 * Run the SDK route's pre-delete step for a Cloud Control-routed record, if
 * its type has one this route runs. Every other type returns at once.
 */
export async function runCcPreDeleteStep(
  provider: CloudControlProvider,
  resourceType: string,
  logicalId: string,
  physicalId: string
): Promise<void> {
  const row = SDK_PRE_DELETE_PARITY.get(resourceType);
  if (row?.kind === 'cc-runs' && 'step' in row) await row.step(provider, logicalId, physicalId);
}

/**
 * The Cloud Control delete `deleteViaCc`, wrapped in the SDK route's steps
 * around it for a type whose row has them (go-to-k/cdkd#8667); every other
 * type sends it as it is.
 */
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
