/**
 * go-to-k/cdkd#8040 batch 16: each refusal that a sibling property lifts, on both sides. The
 * siblings are written out here, not read from the ledger: a lost condition must fail a test.
 */
import { describe, expect, it } from 'vite-plus/test';
import {
  classifyCcRemovals,
  keptRemovalWarning,
} from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import { retainedReferences } from '../../../src/analyzer/implicit-delete-deps.js';
import { confirmableRemovals } from '../../../src/provisioning/cloud-control/late-apply-settle.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  findCcTopLevelRemovalRefusals,
  refusesRemoval,
} from '../../../src/provisioning/cc-top-level-removals.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../src/types/state.js';

type Props = Record<string, unknown>;
type Changed = Record<string, [unknown, unknown, Partial<PropertyChange>?]>;

/** `kept` stays declared and unchanged; `changed` maps a key to [before, after, row flags]. */
function planRefuses(
  resourceType: string,
  property: string,
  kept: Props = {},
  changed: Changed = {},
  viaCloudControl = true,
  held: unknown = 'v'
): boolean {
  const before = Object.fromEntries(
    Object.entries(changed).filter(([, [old]]) => old !== undefined).map(([k, [old]]) => [k, old])
  );
  const propertyChanges = [
    { path: property, oldValue: held, newValue: undefined, requiresReplacement: false },
    ...Object.entries(changed).map(([path, [oldValue, newValue, flags]]) => ({
      path, oldValue, newValue, requiresReplacement: false, ...flags,
    })),
  ];
  return findCcTopLevelRemovalRefusals({
    changes: new Map([
      ['R', { logicalId: 'R', resourceType, changeType: 'UPDATE', propertyChanges } as ResourceChange],
    ]),
    stateResources: {
      R: {
        resourceType,
        physicalId: 'p',
        provisionedBy: viaCloudControl ? 'cc-api' : 'sdk',
        properties: { [property]: held, ...kept, ...before },
      } as unknown as ResourceState,
    },
    routesToCloudControl: () => viaCloudControl,
  }).some((row) => row.property === property);
}

/** The rollback replay removes `property` from a record that holds it: is it kept instead? */
function replayKeeps(resourceType: string, property: string, kept: Props = {}, changed: Changed = {}): boolean {
  const side = (index: 0 | 1): Props =>
    Object.fromEntries(
      Object.entries(changed).filter(([, pair]) => pair[index] !== undefined).map(([k, pair]) => [k, pair[index]])
    );
  return classifyCcRemovals(
    resourceType,
    structuredClone({ ...kept, ...side(1) }),
    structuredClone({ [property]: 'v', ...kept, ...side(0) }),
    CC_TOP_LEVEL_REMOVALS, [], true
  ).keep.includes(property);
}

function refused(type: string, property: string, kept: Props = {}, changed: Changed = {}): boolean {
  const plan = planRefuses(type, property, kept, changed);
  expect(replayKeeps(type, property, kept, changed), `${type}.${property} on the rollback replay`).toBe(plan);
  return plan;
}

const RANGES = ['LessThanLowerOrGreaterThanUpperThreshold', 'LessThanLowerThreshold', 'GreaterThanUpperThreshold'];
const EXCLUSIONS = ['IMMUTABLE_WITH_EXCLUSION', 'MUTABLE_WITH_EXCLUSION'];
const DEFAULT = 'refused without the sibling too';
/** Rows whose producer the same deploy changes: the planned value may not be the final one. */
const UNPROVEN: ReadonlyArray<Partial<PropertyChange>> = [
  { newValueKnownAfterDeploy: true }, { inPlacePropagated: true }, { replacementPropagated: true },
  { maskedExpressionChanged: true },
];

/** Refused while the sibling ends the update with one of the first values, not with the others. */
const REFUSED_BY_A_SIBLING_VALUE: ReadonlyArray<
  [string, string, string, readonly unknown[], readonly unknown[], string?]
> = [
  ['AWS::AccessAnalyzer::Analyzer', 'AnalyzerConfiguration', 'Type', ['ACCOUNT_INTERNAL_ACCESS', 'ORGANIZATION_INTERNAL_ACCESS'], ['ACCOUNT', 'ACCOUNT_UNUSED_ACCESS']],
  ['AWS::ApiGateway::Authorizer', 'JwtConfiguration', 'Type', ['JWT'], ['TOKEN', 'REQUEST']],
  ['AWS::ApiGateway::Authorizer', 'ProviderARNs', 'Type', ['COGNITO_USER_POOLS'], ['TOKEN', 'REQUEST']],
  ['AWS::ApiGateway::Method', 'AuthorizerId', 'AuthorizationType', ['CUSTOM', 'COGNITO_USER_POOLS'], ['NONE', 'AWS_IAM']],
  ['AWS::AppSync::DataSource', 'DynamoDBConfig', 'Type', ['AMAZON_DYNAMODB'], ['NONE', 'HTTP']],
  ['AWS::AppSync::DataSource', 'ElasticsearchConfig', 'Type', ['AMAZON_ELASTICSEARCH'], ['NONE', 'HTTP']],
  ['AWS::AppSync::DataSource', 'EventBridgeConfig', 'Type', ['AMAZON_EVENTBRIDGE'], ['NONE', 'HTTP']],
  ['AWS::AppSync::DataSource', 'HttpConfig', 'Type', ['HTTP'], ['NONE', 'AWS_LAMBDA']],
  ['AWS::AppSync::DataSource', 'LambdaConfig', 'Type', ['AWS_LAMBDA'], ['NONE', 'HTTP']],
  ['AWS::AppSync::DataSource', 'OpenSearchServiceConfig', 'Type', ['AMAZON_OPENSEARCH_SERVICE'], ['NONE', 'HTTP']],
  ['AWS::AppSync::DataSource', 'RelationalDatabaseConfig', 'Type', ['RELATIONAL_DATABASE'], ['NONE', 'HTTP']],
  ['AWS::AppSync::GraphQLApi', 'LambdaAuthorizerConfig', 'AuthenticationType', ['AWS_LAMBDA'], ['API_KEY']],
  ['AWS::AppSync::GraphQLApi', 'OpenIDConnectConfig', 'AuthenticationType', ['OPENID_CONNECT'], ['API_KEY']],
  ['AWS::AppSync::GraphQLApi', 'UserPoolConfig', 'AuthenticationType', ['AMAZON_COGNITO_USER_POOLS'], ['API_KEY']],
  ['AWS::AppSync::Resolver', 'DataSourceName', 'Kind', ['UNIT'], ['PIPELINE'], DEFAULT],
  ['AWS::AppSync::Resolver', 'PipelineConfig', 'Kind', ['PIPELINE'], ['UNIT']],
  ['AWS::Athena::DataCatalog', 'Parameters', 'Type', ['LAMBDA', 'GLUE', 'HIVE'], ['FEDERATED']],
  ['AWS::AutoScaling::ScalingPolicy', 'AdjustmentType', 'PolicyType', ['SimpleScaling', 'StepScaling'], ['TargetTrackingScaling'], DEFAULT],
  ['AWS::AutoScaling::ScalingPolicy', 'PredictiveScalingConfiguration', 'PolicyType', ['PredictiveScaling'], ['StepScaling']],
  ['AWS::AutoScaling::ScalingPolicy', 'ScalingAdjustment', 'PolicyType', ['SimpleScaling'], ['StepScaling'], DEFAULT],
  ['AWS::AutoScaling::ScalingPolicy', 'StepAdjustments', 'PolicyType', ['StepScaling'], ['SimpleScaling']],
  ['AWS::AutoScaling::ScalingPolicy', 'TargetTrackingConfiguration', 'PolicyType', ['TargetTrackingScaling'], ['SimpleScaling']],
  ['AWS::Batch::JobDefinition', 'NodeProperties', 'Type', ['multinode'], ['container']],
  ['AWS::CloudWatch::Alarm', 'ThresholdMetricId', 'ComparisonOperator', RANGES, ['GreaterThanThreshold']],
  ['AWS::CodeBuild::Fleet', 'ComputeConfiguration', 'ComputeType', ['ATTRIBUTE_BASED_COMPUTE'], ['BUILD_GENERAL1_SMALL']],
  ['AWS::Cognito::UserPoolClient', 'AllowedOAuthFlows', 'AllowedOAuthFlowsUserPoolClient', [true, 'true'], [false, 'false']],
  ['AWS::Cognito::UserPoolClient', 'AllowedOAuthScopes', 'AllowedOAuthFlowsUserPoolClient', [true, 'true'], [false, 'false']],
  ['AWS::Config::RemediationConfiguration', 'MaximumAutomaticAttempts', 'Automatic', [true, 'true'], [false, 'false']],
  ['AWS::Config::RemediationConfiguration', 'RetryAttemptSeconds', 'Automatic', [true, 'true'], [false, 'false']],
  ['AWS::Connect::InstanceStorageConfig', 'KinesisFirehoseConfig', 'StorageType', ['KINESIS_FIREHOSE'], ['KINESIS_STREAM']],
  ['AWS::Connect::InstanceStorageConfig', 'KinesisStreamConfig', 'StorageType', ['KINESIS_STREAM'], ['KINESIS_FIREHOSE']],
  ['AWS::Connect::InstanceStorageConfig', 'KinesisVideoStreamConfig', 'StorageType', ['KINESIS_VIDEO_STREAM'], ['S3']],
  ['AWS::Connect::InstanceStorageConfig', 'S3Config', 'StorageType', ['S3'], ['KINESIS_STREAM']],
  ['AWS::ConnectCampaignsV2::Campaign', 'ChannelSubtypeConfig', 'Type', ['MANAGED'], ['JOURNEY']],
  ['AWS::ConnectCampaignsV2::Campaign', 'ConnectCampaignFlowArn', 'Type', ['JOURNEY'], ['MANAGED'], DEFAULT],
  ['AWS::DataBrew::Job', 'EncryptionKeyArn', 'EncryptionMode', ['SSE-KMS'], ['SSE-S3']],
  ['AWS::DataBrew::Job', 'OutputLocation', 'Type', ['PROFILE'], ['RECIPE']],
  ['AWS::DynamoDB::Table', 'ProvisionedThroughput', 'BillingMode', ['PROVISIONED'], ['PAY_PER_REQUEST'], DEFAULT],
  ['AWS::ECR::Repository', 'ImageTagMutabilityExclusionFilters', 'ImageTagMutability', EXCLUSIONS, ['IMMUTABLE', 'MUTABLE']],
  ['AWS::ECR::RepositoryCreationTemplate', 'ImageTagMutabilityExclusionFilters', 'ImageTagMutability', EXCLUSIONS, ['IMMUTABLE', 'MUTABLE']],
  ['AWS::EFS::FileSystem', 'ProvisionedThroughputInMibps', 'ThroughputMode', ['provisioned'], ['elastic', 'bursting']],
  ['AWS::EntityResolution::IdNamespace', 'RoleArn', 'Type', ['SOURCE'], ['TARGET']],
  ['AWS::GlobalAccelerator::Accelerator', 'FlowLogsS3Bucket', 'FlowLogsEnabled', [true, 'true'], [false, 'false']],
  ['AWS::GlobalAccelerator::Accelerator', 'FlowLogsS3Prefix', 'FlowLogsEnabled', [true, 'true'], [false, 'false']],
  ['AWS::Glue::Trigger', 'Predicate', 'Type', ['CONDITIONAL'], ['ON_DEMAND', 'SCHEDULED']],
  ['AWS::Glue::Trigger', 'Schedule', 'Type', ['SCHEDULED'], ['ON_DEMAND', 'CONDITIONAL']],
  ['AWS::Grafana::Workspace', 'RoleArn', 'AccountAccessType', ['CURRENT_ACCOUNT'], ['ORGANIZATION']],
  ['AWS::LakeFormation::Resource', 'RoleArn', 'UseServiceLinkedRole', [false, 'false'], [true, 'true']],
  ['AWS::MediaTailor::Function', 'AwsServiceRequestConfiguration', 'FunctionType', ['AWS_SERVICE_REQUEST'], ['HTTP_REQUEST']],
  ['AWS::MediaTailor::Function', 'ConcurrentExecutorConfiguration', 'FunctionType', ['CONCURRENT_EXECUTOR'], ['HTTP_REQUEST']],
  ['AWS::MediaTailor::Function', 'CustomOutputConfiguration', 'FunctionType', ['CUSTOM_OUTPUT'], ['HTTP_REQUEST']],
  ['AWS::MediaTailor::Function', 'DashNodeProcessorConfiguration', 'FunctionType', ['DASH_NODE_PROCESSOR'], ['HTTP_REQUEST']],
  ['AWS::MediaTailor::Function', 'HlsTagProcessorConfiguration', 'FunctionType', ['HLS_TAG_PROCESSOR'], ['HTTP_REQUEST']],
  ['AWS::MediaTailor::Function', 'HttpRequestConfiguration', 'FunctionType', ['HTTP_REQUEST'], ['CUSTOM_OUTPUT']],
  ['AWS::MediaTailor::Function', 'SequentialExecutorConfiguration', 'FunctionType', ['SEQUENTIAL_EXECUTOR'], ['HTTP_REQUEST']],
  ['AWS::MediaTailor::Function', 'VastRequestConfiguration', 'FunctionType', ['VAST_REQUEST'], ['HTTP_REQUEST']],
  ['AWS::PCS::ComputeNodeGroup', 'CustomLaunchTemplate', 'LaunchTemplateMode', ['CUSTOM'], ['MANAGED'], DEFAULT],
  ['AWS::PCS::ComputeNodeGroup', 'SpotOptions', 'PurchaseOption', ['SPOT'], ['ONDEMAND']],
  ['AWS::SMSVOICE::RcsAgent', 'TwoWayChannelArn', 'TwoWayEnabled', [true, 'true'], [false, 'false']],
  ['AWS::SNS::Subscription', 'SubscriptionRoleArn', 'Protocol', ['firehose'], ['sqs']],
];

/** Refused with none of these declared; any one of them, kept or added in the same deploy, lifts it. */
const LIFTED_BY_A_DECLARED_SIBLING: ReadonlyArray<[string, string, readonly string[]]> = [
  ['AWS::ApiGatewayV2::Integration', 'IntegrationSubtype', ['IntegrationUri']],
  ['AWS::AutoScaling::ScalingPolicy', 'PolicyType', ['ScalingAdjustment']],
  ['AWS::CloudFormation::HookDefaultVersion', 'TypeName', ['TypeVersionArn']],
  ['AWS::CloudFormation::HookDefaultVersion', 'TypeVersionArn', ['VersionId']],
  ['AWS::CloudFormation::HookDefaultVersion', 'VersionId', ['TypeVersionArn']],
  ['AWS::CloudFormation::ResourceDefaultVersion', 'TypeName', ['TypeVersionArn']],
  ['AWS::CloudFormation::ResourceDefaultVersion', 'TypeVersionArn', ['VersionId']],
  ['AWS::CloudFormation::ResourceDefaultVersion', 'VersionId', ['TypeVersionArn']],
  ['AWS::CustomerProfiles::ObjectType', 'TemplateId', ['Fields', 'Keys']],
  ['AWS::DynamoDB::GlobalTable', 'BillingMode', ['WriteProvisionedThroughputSettings']],
  ['AWS::DynamoDB::Table', 'BillingMode', ['ProvisionedThroughput']],
];

const DAX = ['AvailabilityZones', 'Description', 'NotificationTopicARN', 'ParameterGroupName', 'PreferredMaintenanceWindow', 'ReplicationFactor', 'SecurityGroupIds'];
const ELASTIC = ['AdminUserPassword', 'BackupRetentionPeriod', 'PreferredBackupWindow', 'PreferredMaintenanceWindow', 'ShardCapacity', 'ShardCount', 'ShardInstanceCount', 'SubnetIds', 'VpcSecurityGroupIds'];
const INFLUX_CLUSTER = ['DbInstanceType', 'DbParameterGroupIdentifier', 'DeploymentConfiguration', 'FailoverMode', 'LogDeliveryConfiguration', 'MaintenanceSchedule', 'Port'];
const INFLUX_INSTANCE = ['AllocatedStorage', 'DbInstanceType', 'DbParameterGroupIdentifier', 'DbStorageType', 'DeploymentType', 'LogDeliveryConfiguration', 'MaintenanceSchedule', 'Port'];
const others = (type: string, all: readonly string[], properties: readonly string[]) =>
  properties.map((property): [string, string, readonly string[], boolean] => [
    type, property, all.filter((sibling) => sibling !== property), true,
  ]);

/** Refused unless one of these ends the update with a different value; the last cell: AWS then keeps the value. */
const LIFTED_BY_A_CHANGED_SIBLING: ReadonlyArray<[string, string, readonly string[], boolean]> = [
  ...others('AWS::DAX::Cluster', DAX, ['Description', 'NotificationTopicARN', 'ParameterGroupName', 'PreferredMaintenanceWindow', 'SecurityGroupIds']),
  ...others('AWS::DocDBElastic::Cluster', ELASTIC, ['BackupRetentionPeriod', 'PreferredBackupWindow', 'PreferredMaintenanceWindow', 'ShardInstanceCount', 'SubnetIds', 'VpcSecurityGroupIds']),
  ...others('AWS::Timestream::InfluxDBCluster', INFLUX_CLUSTER, ['DbInstanceType', 'DbParameterGroupIdentifier', 'LogDeliveryConfiguration', 'MaintenanceSchedule', 'Port']),
  ...others('AWS::Timestream::InfluxDBInstance', INFLUX_INSTANCE, ['AllocatedStorage', 'DbInstanceType', 'DbStorageType', 'DeploymentType', 'LogDeliveryConfiguration', 'MaintenanceSchedule', 'Port']),
  ['AWS::EC2::NetworkInterfaceAttachment', 'EnaSrdSpecification', ['EnaQueueCount'], false],
  ['AWS::Glue::Schema', 'CheckpointVersion', ['Description'], false],
  ['AWS::Glue::Schema', 'Description', ['CheckpointVersion', 'Compatibility'], true],
  ['AWS::ResilienceHubV2::TestTemplate', 'VersionDescription', ['Actions', 'EvaluationCriteria'], false],
  ['AWS::SageMaker::ClusterSchedulerConfig', 'Description', ['SchedulerConfig'], true],
  ['AWS::SageMaker::ComputeQuota', 'Description', ['ActivationState', 'ComputeQuotaConfig', 'ComputeQuotaTarget'], true],
];

const NO_LIFT: ReadonlyArray<[string, readonly string[]]> = [
  ['AWS::ApplicationAutoScaling::ScalingPolicy', ['PredictiveScalingPolicyConfiguration']],
  ['AWS::Cognito::UserPool', ['UsernameConfiguration']],
  ['AWS::Connect::AnalyticsDashboard', ['DataSegments', 'Name', 'Status', 'Widgets']],
  ['AWS::Connect::AnalyticsWidget', ['MetricConfiguration', 'Name', 'Presentation', 'Status']],
  ['AWS::Connect::ViewVersion', ['VersionDescription']],
  ['AWS::ConnectCampaignsV2::Campaign', ['Source']],
  ['AWS::CustomerProfiles::IntentDefinition', ['Intents']],
  ['AWS::DevOpsAgent::Asset', ['Metadata']],
  ['AWS::EntityResolution::IdNamespace', ['IdMappingWorkflowProperties', 'InputSourceConfig']],
  ['AWS::Glue::Catalog', ['TargetRedshiftCatalog']],
  ['AWS::IdentityStore::User', ['DisplayName']],
  ['AWS::MSK::Cluster', ['StorageMode']],
  ['AWS::MWAA::Environment', ['IdentityCenterConfiguration']],
  ['AWS::MediaPackageV2::Channel', ['MultiviewConfiguration']],
  ['AWS::NetworkSecurityManager::Rule', ['Configuration']],
  ['AWS::RTBFabric::InboundExternalLink', ['LinkAttributes']],
  ['AWS::RTBFabric::OutboundExternalLink', ['LinkAttributes']],
  ['AWS::RTBFabric::RequesterGateway', ['Description']],
  ['AWS::RTBFabric::ResponderGateway', ['Description', 'DomainName', 'TrustStoreConfiguration']],
  ['AWS::Redshift::Cluster', ['ClusterParameterGroupName']],
  ['AWS::ResilienceHubV2::TestTemplate', ['Actions', 'EvaluationCriteria']],
  ['AWS::S3::AccessGrant', ['ApplicationArn']],
  ['AWS::SageMaker::ImageVersion', ['Horovod', 'JobType', 'MLFramework', 'Processor', 'ProgrammingLang', 'ReleaseNotes', 'VendorGuidance']],
];

describe('batch 16 refusals (go-to-k/cdkd#8040)', () => {
  it('names every refused row of the batch', () => {
    const pairs = [
      ...REFUSED_BY_A_SIBLING_VALUE, ...LIFTED_BY_A_DECLARED_SIBLING, ...LIFTED_BY_A_CHANGED_SIBLING,
    ].map(([type, property]) => `${type}.${property}`);
    const plain = NO_LIFT.flatMap(([type, properties]) => properties.map((p) => `${type}.${p}`));
    const recorded = [...CC_TOP_LEVEL_REMOVALS].flatMap(([type, rows]) =>
      Object.entries(rows)
        .filter(([, row]) => refusesRemoval(row) && ((row.measuredOn === '2026-12-24' && ['#8040', '#9153'].includes(row.evidence)) || ['#9489', '#9904'].includes(row.evidence)))
        .map(([property]) => `${type}.${property}`)
    );
    expect(recorded.sort()).toEqual([...pairs, ...plain, 'AWS::ARCZonalShift::ZonalAutoshiftConfiguration.PracticeRunConfiguration', 'AWS::DataZone::Domain.SingleSignOn', 'AWS::Transfer::Server.EndpointDetails', 'AWS::Transfer::Server.EndpointType'].sort());
  });

  it.each(REFUSED_BY_A_SIBLING_VALUE)('%s %s: only while %s takes it', (type, property, sibling, needs, rest, byDefault) => {
    expect(refused(type, property)).toBe(byDefault !== undefined);
    for (const value of needs) {
      expect(refused(type, property, { [sibling]: value }), `${String(value)} kept`).toBe(true);
      expect(refused(type, property, {}, { [sibling]: [rest[0], value] }), `changed to ${String(value)}`).toBe(true);
    }
    for (const value of rest) {
      expect(refused(type, property, { [sibling]: value }), `${String(value)} kept`).toBe(false);
      expect(refused(type, property, {}, { [sibling]: [needs[0], value] }), `changed to ${String(value)}`).toBe(false);
    }
    expect(refused(type, property, {}, { [sibling]: [needs[0], undefined] }), 'sibling removed too').toBe(byDefault !== undefined);
    // A value the plan cannot read yet proves nothing.
    expect(planRefuses(type, property, {}, { [sibling]: [needs[0], { Ref: 'P' }] })).toBe(false);
    for (const flags of UNPROVEN) {
      expect(planRefuses(type, property, {}, { [sibling]: [rest[0], needs[0], flags] }), JSON.stringify(flags)).toBe(false);
      expect(planRefuses(type, property, {}, { [sibling]: [needs[0], needs[0], flags] }), JSON.stringify(flags)).toBe(false);
    }
  });

  it.each(LIFTED_BY_A_DECLARED_SIBLING)('%s %s: only as the last of its alternatives', (type, property, siblings) => {
    expect(refused(type, property)).toBe(true);
    for (const sibling of siblings) {
      expect(refused(type, property, { [sibling]: ['x'] }), `${sibling} kept`).toBe(false);
      expect(refused(type, property, {}, { [sibling]: [undefined, ['x']] }), `${sibling} added`).toBe(false);
      expect(refused(type, property, {}, { [sibling]: [['x'], undefined] }), `${sibling} removed too`).toBe(true);
    }
  });

  it('keeps the checkpoint of a Glue schema whose compatibility changes, whatever else changes', () => {
    const find = (changed: Changed) => refused('AWS::Glue::Schema', 'CheckpointVersion', {}, changed);
    const text: [string, string] = ['d1', 'd2'];
    expect(find({ Description: text })).toBe(false);
    expect(find({ Compatibility: ['FULL', 'BACKWARD'] })).toBe(true);
    expect(find({ Description: text, Compatibility: ['FULL', 'BACKWARD'] })).toBe(true);
    expect(refused('AWS::Glue::Schema', 'CheckpointVersion', { Compatibility: 'FULL' }, { Description: text })).toBe(false);
    // The plan cannot tell yet whether the compatibility really changes.
    const plan = (compatibility: Changed[string]) =>
      planRefuses('AWS::Glue::Schema', 'CheckpointVersion', {}, { Description: text, Compatibility: compatibility });
    for (const flags of UNPROVEN) {
      expect(plan(['FULL', 'BACKWARD', flags]), JSON.stringify(flags)).toBe(false);
      expect(plan(['FULL', 'FULL', flags]), JSON.stringify(flags)).toBe(false);
    }
    expect(plan(['FULL', { 'Fn::GetAtt': ['Cr', 'Mode'] }])).toBe(false);
    expect(plan(['FULL', 'FULL', { unsettled: true }])).toBe(false);
  });

  it('names every row whose removed value AWS may need for another change (see liftNeedsUnchanged)', () => {
    // Judge a new row before adding it: does any other change of the type need the value this removal
    // drops? A row with keptWhenAllowed is measured beside one or two siblings; the rest is AWS's to answer.
    const rows = [...CC_TOP_LEVEL_REMOVALS].flatMap(([type, properties]) =>
      Object.entries(properties)
        .filter(([, row]) => row.unlessSiblingChanges !== undefined && !row.keptWhenAllowed)
        .map(([property, row]) => [`${type}.${property}`, row.liftNeedsUnchanged])
    );
    expect(Object.fromEntries(rows)).toEqual({
      'AWS::EC2::NetworkInterfaceAttachment.EnaSrdSpecification': undefined,
      'AWS::Glue::Schema.CheckpointVersion': 'Compatibility',
      'AWS::ResilienceHubV2::TestTemplate.VersionDescription': undefined,
    });
  });

  it('refuses the removal of a practice run only while the zonal autoshift status is declared', () => {
    const find = (kept: Props, changed: Changed = {}) =>
      refused('AWS::ARCZonalShift::ZonalAutoshiftConfiguration', 'PracticeRunConfiguration', kept, changed);
    expect(find({ ZonalAutoshiftStatus: 'ENABLED' })).toBe(true);
    expect(find({})).toBe(false);
    expect(find({}, { ZonalAutoshiftStatus: ['ENABLED', undefined] })).toBe(false);
  });

  it.each(['HookDefaultVersion', 'ResourceDefaultVersion'])('%s: TypeName alone does not replace TypeVersionArn', (name) => {
    expect(refused(`AWS::CloudFormation::${name}`, 'TypeVersionArn', {}, { TypeName: [undefined, 'T'] })).toBe(true);
  });

  it.each(LIFTED_BY_A_CHANGED_SIBLING)('%s %s: only while nothing else changes', (type, property, siblings, kept) => {
    expect(refused(type, property)).toBe(true);
    expect(refused(type, property, {}, { Tags: [[{ Key: 'a', Value: '1' }], [{ Key: 'a', Value: '2' }]] }), 'Tags changed').toBe(true);
    for (const sibling of siblings) {
      expect(refused(type, property, { [sibling]: ['x'] }), `${sibling} unchanged`).toBe(true);
      expect(refused(type, property, {}, { [sibling]: [['x'], ['y']] }), `${sibling} changed`).toBe(false);
      expect(refused(type, property, {}, { [sibling]: [undefined, 'x'] }), `${sibling} added`).toBe(false);
      expect(refused(type, property, {}, { [sibling]: [['x'], undefined] }), `${sibling} removed too`).toBe(true);
      expect(planRefuses(type, property, {}, { [sibling]: ['x', { Ref: 'P' }] }), `${sibling} unresolved`).toBe(false);
      // The plan row alone may be a value that settles during the deploy.
      expect(planRefuses(type, property, {}, { [sibling]: ['x', 'x', { inPlacePropagated: true }] })).toBe(false);
    }
    expect(CC_TOP_LEVEL_REMOVALS.get(type)![property]!.keptWhenAllowed === true).toBe(kept);
    expect(confirmableRemovals(type, {}, new Set([property])).length).toBe(kept ? 0 : 1);
  });

  it.each(NO_LIFT)('%s: refuses %j beside any other change', (type, properties) => {
    for (const property of properties) {
      expect(refused(type, property), property).toBe(true);
      expect(refused(type, property, {}, { Tags: [['x'], ['y']], Other: ['x', 'y'] }), property).toBe(true);
      // The new resource never held the value.
      expect(planRefuses(type, property, {}, { Name: ['a', 'b', { requiresReplacement: true }] }), property).toBe(false);
    }
  });

  it('lets a Transfer server go back to a public endpoint (#9122)', () => {
    const type = 'AWS::Transfer::Server';
    const details = { EndpointDetails: { VpcId: 'vpc-1' } };
    for (const endpoint of ['VPC', 'VPC_ENDPOINT']) {
      expect(refused(type, 'EndpointDetails', { EndpointType: endpoint }), endpoint).toBe(true);
      expect(refused(type, 'EndpointDetails', {}, { EndpointType: [endpoint, undefined] }), endpoint).toBe(false);
      expect(refused(type, 'EndpointDetails', {}, { EndpointType: [endpoint, 'PUBLIC'] }), endpoint).toBe(false);
    }
    expect(refused(type, 'EndpointType', details)).toBe(true);
    expect(refused(type, 'EndpointType', {}, { EndpointDetails: [details.EndpointDetails, undefined] })).toBe(false);
  });

  it('leaves the flow of a campaign with its own channel configuration to AWS', () => {
    const find = (kept: Props) => refused('AWS::ConnectCampaignsV2::Campaign', 'ConnectCampaignFlowArn', kept);
    expect(find({})).toBe(true);
    expect(find({ ChannelSubtypeConfig: { Telephony: {} } })).toBe(false);
  });

  it('refuses the removal of an enabled DataZone single sign-on only', () => {
    const type = 'AWS::DataZone::Domain';
    const find = (value: Props) =>
      classifyCcRemovals(type, {}, { SingleSignOn: value }, CC_TOP_LEVEL_REMOVALS, [], true).keep;
    expect(find({ Type: 'IAM_IDC', UserAssignment: 'AUTOMATIC' })).toEqual(['SingleSignOn']);
    expect(find({ Type: 'DISABLED' })).toEqual([]);
    const plan = (value: Props) => planRefuses(type, 'SingleSignOn', {}, {}, true, value);
    expect(plan({ Type: 'IAM_IDC' })).toBe(true);
    expect(plan({ Type: 'DISABLED' })).toBe(false);
  });

  it('treats a removed ID namespace role as kept', () => {
    expect(confirmableRemovals('AWS::EntityResolution::IdNamespace', {}, new Set(['RoleArn']))).toEqual([]);
  });

  it('leaves the SDK route of an SDK-backed type alone', () => {
    const cases: ReadonlyArray<[string, string, Props]> = [
      ['AWS::DynamoDB::Table', 'BillingMode', {}],
      ['AWS::EFS::FileSystem', 'ProvisionedThroughputInMibps', { ThroughputMode: 'provisioned' }],
      ['AWS::AppSync::DataSource', 'HttpConfig', { Type: 'HTTP' }],
      ['AWS::Cognito::UserPool', 'UsernameConfiguration', {}],
    ];
    for (const [type, property, kept] of cases) {
      expect(planRefuses(type, property, kept), type).toBe(true);
      expect(planRefuses(type, property, kept, {}, false), type).toBe(false);
    }
  });

  it('tells a rollback reader which sibling the refusal rests on', () => {
    const text = (type: string, property: string) => keptRemovalWarning('R', type, property);
    expect(text('AWS::Glue::Schema', 'Description')).toContain(
      'without Description is refused unless it also changes CheckpointVersion or Compatibility'
    );
    expect(text('AWS::Glue::Schema', 'CheckpointVersion')).toContain(
      'is refused unless it also changes Description and leaves Compatibility unchanged'
    );
    expect(text('AWS::AutoScaling::ScalingPolicy', 'PolicyType')).toContain(
      'without PolicyType is refused while it omits ScalingAdjustment too'
    );
    expect(text('AWS::EFS::FileSystem', 'ProvisionedThroughputInMibps')).toContain(
      'without ProvisionedThroughputInMibps is refused while it sets ThroughputMode to provisioned'
    );
    expect(text('AWS::DynamoDB::Table', 'ProvisionedThroughput')).toContain(
      'while it sets BillingMode to PROVISIONED, or omits it'
    );
    expect(text('AWS::ConnectCampaignsV2::Campaign', 'ConnectCampaignFlowArn')).toMatch(
      /is refused while it omits ChannelSubtypeConfig too and it sets Type to \w+, or omits it/
    );
    expect(text('AWS::DynamoDB::Table', 'BillingMode')).toContain(
      'without BillingMode is refused while it omits ProvisionedThroughput too'
    );
  });

  it('orders a DAX cluster before the topic it still notifies', () => {
    const arn = 'arn:aws:sns:us-east-1:<ACCOUNT_ID>:t';
    expect([...retainedReferences({
      physicalId: 'p', resourceType: 'AWS::DAX::Cluster', properties: {}, dependencies: [],
      observedProperties: { NotificationTopicARN: arn },
    })]).toEqual([arn]);
  });
});
