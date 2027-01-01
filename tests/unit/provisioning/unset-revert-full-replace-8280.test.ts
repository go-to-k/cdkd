/**
 * go-to-k/cdkd#8280 review: a revert of an unset-at-capture key goes through
 * the provider's `update()`. When that update REPLACES the resource's whole
 * configuration (`PutMetricAlarm`, `PutRule`, `UpdateSchedule`), every member
 * of the call's input the provider does not read back is reset by the revert,
 * so a reset row is safe only when the read covers the whole input.
 *
 * Every measured SDK row of `UNSET_REVERT_VERDICTS` names how its update
 * writes ({@link UPDATE_SHAPE}): a new row cannot land undecided. For a
 * full-replace shape, the input members (read from the SDK's own types) must
 * all be readback keys, `getDriftAbsentMeansDefaultKeys` keys, identity, or
 * members the provider reads on a resource built with none of them set
 * (AWS-filled, go-to-k/cdkd#8527).
 */
import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { UNSET_REVERT_VERDICTS } from '../../../src/provisioning/unset-revert-verdicts.js';
import { microvmBuildConfigFromVersion } from '../../../src/provisioning/providers/lambda-microvm-image-read.js';

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());
const require = createRequire(import.meta.url);

/** How each measured SDK row's update writes the key, by `type.key`. */
type Shape =
  | { kind: 'partial'; why: string }
  | {
      kind: 'full-replace';
      pkg: string;
      input: string;
      identity: readonly string[];
      /**
       * The provider's read of a resource built from its required members
       * alone, as AWS answered it (measured): a member AWS fills in is read
       * on every resource that holds one, although it is no read-back key.
       */
      minimalRead?: () => Record<string, unknown>;
    };

/**
 * go-to-k/cdkd#8527: `GetMicrovmImageVersion` of an image created with the
 * required members alone (us-east-1, 2026-12-17).
 */
const MICROVM_MINIMAL_VERSION = {
  baseImageArn: 'arn:aws:lambda:us-east-1:aws:microvm-image:al2023-1',
  baseImageVersion: '4.3',
  buildRoleArn: 'arn:aws:iam::000000000000:role/build',
  codeArtifact: { uri: 's3://bucket/artifact.zip' },
  logging: { cloudWatch: { logGroup: '/aws/lambda-microvms/img' } },
  egressNetworkConnectors: [
    'arn:aws:lambda:us-east-1:aws:network-connector:aws-network-connector:INTERNET_EGRESS',
  ],
  cpuConfigurations: [{ architecture: 'ARM_64' as const }],
  resources: [{ minimumMemoryInMiB: 2048 }],
  imageArn: 'arn:aws:lambda:us-east-1:000000000000:microvm-image:img',
  imageVersion: '1.0',
  state: 'SUCCESSFUL' as const,
  status: 'ACTIVE' as const,
  createdAt: new Date(0),
};

/** `UpdateMicrovmImage` builds a new version from the request alone. */
const MICROVM_UPDATE: Shape = {
  kind: 'full-replace',
  pkg: '@aws-sdk/client-lambda-microvms',
  input: 'UpdateMicrovmImageRequest',
  identity: ['ImageIdentifier', 'ClientToken'],
  minimalRead: () => microvmBuildConfigFromVersion(MICROVM_MINIMAL_VERSION, {}),
};

/** go-to-k/cdkd#8545: `UpdateService` keeps every member the request leaves out. */
const ECS_UPDATE_SERVICE: Shape = {
  kind: 'partial',
  why: 'UpdateService changes only the members it is given',
};

/** go-to-k/cdkd#8545: the tag diff untags the keys the desired side lacks. */
const ECS_UNTAG: Shape = { kind: 'partial', why: 'UntagResource removes only the keys given' };

/** go-to-k/cdkd#8998: the provider sends the live settings with the declared entries merged in. */
const DATA_LAKE_MERGE: Shape = {
  kind: 'partial',
  why: 'PutDataLakeSettings gets the live settings, so an undeclared one keeps its value',
};
const DATA_LAKE_KEYS = [
  'Admins',
  'AllowExternalDataFiltering',
  'AllowFullTableExternalDataAccess',
  'AuthorizedSessionTagValueList',
  'CreateDatabaseDefaultPermissions',
  'CreateTableDefaultPermissions',
  'ExternalDataFilteringAllowList',
  'Parameters',
  'ReadOnlyAdmins',
  'TrustedResourceOwners',
];

/** An update makes a detector version from the request alone. */
const FRAUD_DETECTOR_VERSION: Shape = {
  kind: 'full-replace',
  pkg: '@aws-sdk/client-frauddetector',
  input: 'CreateDetectorVersionRequest',
  // AssociatedModels is read from the last two.
  identity: ['DetectorId', 'ExternalModelEndpoints', 'ModelVersions'],
};

const UPDATE_SHAPE: Readonly<Record<string, Shape>> = {
  ...Object.fromEntries(
    DATA_LAKE_KEYS.map((key) => [`AWS::LakeFormation::DataLakeSettings.${key}`, DATA_LAKE_MERGE])
  ),
  'AWS::SQS::Queue.RedriveAllowPolicy': { kind: 'partial', why: 'SetQueueAttributes sets only the attributes given' },
  'AWS::SNS::Subscription.FilterPolicy': { kind: 'partial', why: 'SetSubscriptionAttributes, one attribute per call' },
  'AWS::Lambda::Function.ReservedConcurrentExecutions': { kind: 'partial', why: 'DeleteFunctionConcurrency' },
  'AWS::ECR::Repository.LifecyclePolicy': { kind: 'partial', why: 'DeleteLifecyclePolicy' },
  'AWS::EC2::SecurityGroup.MaxRules': { kind: 'partial', why: 'ResetSecurityGroupAttribute' },
  'AWS::EC2::SecurityGroup.Tags': { kind: 'partial', why: 'CreateTags / DeleteTags diff' },
  'AWS::IAM::User.Tags': { kind: 'partial', why: 'TagUser / UntagUser diff' },
  'AWS::EC2::VPC.Tags': { kind: 'partial', why: 'CreateTags / DeleteTags diff' },
  'AWS::EC2::Subnet.Tags': { kind: 'partial', why: 'CreateTags / DeleteTags diff' },
  'AWS::EC2::InternetGateway.Tags': { kind: 'partial', why: 'CreateTags / DeleteTags diff' },
  'AWS::EC2::NatGateway.Tags': { kind: 'partial', why: 'CreateTags / DeleteTags diff' },
  'AWS::EC2::RouteTable.Tags': { kind: 'partial', why: 'CreateTags / DeleteTags diff' },
  'AWS::EC2::NetworkAcl.Tags': { kind: 'partial', why: 'CreateTags / DeleteTags diff' },
  'AWS::EC2::EIP.Tags': { kind: 'partial', why: 'CreateTags / DeleteTags diff' },
  'AWS::EC2::TransitGatewayMeteringPolicy.MiddleboxAttachmentIds': { kind: 'partial', why: 'ModifyTransitGatewayMeteringPolicy adds and removes only the ids given' },
  'AWS::EC2::TransitGatewayMeteringPolicy.Tags': { kind: 'partial', why: 'CreateTags / DeleteTags diff' },
  'AWS::EC2::TransitGatewayMeteringPolicy.TransitGatewayId': { kind: 'partial', why: 'no update writes it' },
  'AWS::FraudDetector::Detector.Description': FRAUD_DETECTOR_VERSION,
  'AWS::FraudDetector::Detector.DetectorVersionStatus': { kind: 'partial', why: 'an unset status makes a new DRAFT version; nothing is overwritten' },
  'AWS::FraudDetector::Detector.RuleExecutionMode': FRAUD_DETECTOR_VERSION,
  'AWS::FraudDetector::Detector.Tags': { kind: 'partial', why: 'TagResource / UntagResource diff' },
  'AWS::ApiGateway::RestApi.Description': { kind: 'partial', why: 'UpdateRestApi patch operations' },
  'AWS::ApiGateway::RestApi.MinimumCompressionSize': {
    kind: 'partial',
    why: 'UpdateRestApi patch operations',
  },
  'AWS::S3::Bucket.VersioningConfiguration': { kind: 'partial', why: 'irreversible: nothing is sent' },
  'AWS::S3::Bucket.ObjectLockConfiguration': { kind: 'partial', why: 'irreversible: nothing is sent' },
  'AWS::KinesisFirehose::DeliveryStream.SnowflakeDestinationConfiguration': {
    kind: 'partial',
    why: 'irreversible: nothing is sent',
  },
  'AWS::EMR::Cluster.Configurations': {
    kind: 'partial',
    why: 'irreversible: nothing is sent',
  },
  'AWS::EMR::Cluster.KerberosAttributes': {
    kind: 'partial',
    why: 'irreversible: nothing is sent',
  },
  'AWS::EMR::Cluster.MonitoringConfiguration': {
    kind: 'partial',
    why: 'irreversible: nothing is sent',
  },
  'AWS::EMR::Cluster.PlacementGroupConfigs': {
    kind: 'partial',
    why: 'irreversible: nothing is sent',
  },
  'AWS::EMR::Cluster.SessionEnabled': {
    kind: 'partial',
    why: 'irreversible: nothing is sent',
  },
  'AWS::ECS::Cluster.ServiceConnectDefaults': {
    kind: 'partial',
    why: 'UpdateCluster sends only the members that changed',
  },
  'AWS::KMS::Key.RotationPeriodInDays': {
    kind: 'partial',
    why: 'DisableKeyRotation, or EnableKeyRotation with the period alone',
  },
  'AWS::ApiGatewayV2::Route.RequestParameters': {
    kind: 'partial',
    why: 'DeleteRouteRequestParameter, one key per call',
  },
  'AWS::Logs::DeliveryDestination.DeliveryDestinationPolicy': {
    kind: 'partial',
    why: 'DeleteDeliveryDestinationPolicy',
  },
  'AWS::KinesisFirehose::DeliveryStream.ElasticsearchDestinationConfiguration': {
    kind: 'partial',
    why: 'irreversible: nothing is sent',
  },
  'AWS::KinesisFirehose::DeliveryStream.AmazonopensearchserviceDestinationConfiguration': {
    kind: 'partial',
    why: 'irreversible: nothing is sent',
  },
  'AWS::KinesisFirehose::DeliveryStream.AmazonOpenSearchServerlessDestinationConfiguration': {
    kind: 'partial',
    why: 'irreversible: nothing is sent',
  },
  'AWS::KinesisFirehose::DeliveryStream.IcebergDestinationConfiguration': {
    kind: 'partial',
    why: 'irreversible: nothing is sent',
  },
  'AWS::KinesisFirehose::DeliveryStream.KinesisStreamSourceConfiguration': {
    kind: 'partial',
    why: 'irreversible: nothing is sent',
  },
  'AWS::KinesisFirehose::DeliveryStream.MSKSourceConfiguration': {
    kind: 'partial',
    why: 'irreversible: nothing is sent',
  },
  ...Object.fromEntries(
    ['Connection', 'Crawler', 'Job', 'Trigger', 'Workflow'].map((type) => [
      `AWS::Glue::${type}.Tags`,
      { kind: 'partial', why: 'UntagResource removes the named keys alone' } as const,
    ])
  ),
  'AWS::ApiGateway::RestApi.Policy': {
    kind: 'partial',
    why: 'UpdateRestApi patches /policy alone',
  },
  'AWS::ApiGateway::Method.AuthorizationScopes': {
    kind: 'partial',
    why: 'UpdateMethod patches the scopes alone',
  },
  'AWS::ApiGateway::Stage.MethodSettings': {
    kind: 'partial',
    why: 'UpdateStage patches one method setting at a time',
  },
  'AWS::Cognito::UserPool.EnabledMfas': {
    kind: 'full-replace',
    pkg: '@aws-sdk/client-cognito-identity-provider',
    input: 'UpdateUserPoolRequest',
    // PoolName is the read's UserPoolName.
    identity: ['UserPoolId', 'PoolName'],
  },
  'AWS::Lambda::EventSourceMapping.FilterCriteria': {
    kind: 'partial',
    why: 'UpdateEventSourceMapping keeps what it is not sent',
  },
  'AWS::SSM::Parameter.Policies': {
    kind: 'partial',
    why: 'the read returns every setting PutParameter takes for a String or StringList',
  },
  'AWS::DynamoDB::Table.ResourcePolicy': {
    kind: 'partial',
    why: 'DeleteResourcePolicy removes the policy alone',
  },
  'AWS::EC2::VPCEndpoint.PolicyDocument': {
    kind: 'partial',
    why: 'ModifyVpcEndpoint ResetPolicy resets the policy alone',
  },
  'AWS::Logs::LogGroup.ResourcePolicyDocument': {
    kind: 'partial',
    why: 'DeleteResourcePolicy removes the policy alone',
  },
  'AWS::EFS::FileSystem.FileSystemPolicy': {
    kind: 'partial',
    why: 'DeleteFileSystemPolicy removes the policy alone',
  },
  'AWS::S3Vectors::VectorBucket.LoggingConfiguration': {
    kind: 'partial',
    why: 'PutVectorBucketLogging writes the logging status alone',
  },
  'AWS::ECS::Service.ServiceConnectConfiguration': ECS_UPDATE_SERVICE,
  'AWS::ECS::Service.VolumeConfigurations': ECS_UPDATE_SERVICE,
  'AWS::ECS::Service.VpcLatticeConfigurations': ECS_UPDATE_SERVICE,
  'AWS::ECS::Service.Tags': ECS_UNTAG,
  'AWS::ECS::Service.LoadBalancers': ECS_UPDATE_SERVICE,
  'AWS::ECS::Service.ServiceRegistries': ECS_UPDATE_SERVICE,
  'AWS::ECS::Service.PlacementConstraints': ECS_UPDATE_SERVICE,
  'AWS::ECS::Service.PlacementStrategies': ECS_UPDATE_SERVICE,
  'AWS::ECS::Cluster.Tags': ECS_UNTAG,
  'AWS::ECS::TaskDefinition.Tags': ECS_UNTAG,
  'AWS::Lambda::MicrovmImage.Description': MICROVM_UPDATE,
  'AWS::Lambda::MicrovmImage.AdditionalOsCapabilities': MICROVM_UPDATE,
  'AWS::Lambda::MicrovmImage.Hooks': MICROVM_UPDATE,
  'AWS::Lambda::MicrovmImage.EnvironmentVariables': MICROVM_UPDATE,
  'AWS::Lambda::MicrovmImage.KmsKeyIdentifier': MICROVM_UPDATE,
  'AWS::CloudWatch::Alarm.DatapointsToAlarm': {
    kind: 'full-replace',
    pkg: '@aws-sdk/client-cloudwatch',
    input: 'PutMetricAlarmInput',
    identity: ['AlarmName'],
  },
  'AWS::CloudWatch::Alarm.EvaluateLowSampleCountPercentile': {
    kind: 'full-replace',
    pkg: '@aws-sdk/client-cloudwatch',
    input: 'PutMetricAlarmInput',
    identity: ['AlarmName'],
  },
  'AWS::Events::Rule.Description': {
    kind: 'full-replace',
    pkg: '@aws-sdk/client-eventbridge',
    input: 'PutRuleRequest',
    identity: ['Name'],
  },
  'AWS::Events::Rule.EventPattern': {
    kind: 'full-replace',
    pkg: '@aws-sdk/client-eventbridge',
    input: 'PutRuleRequest',
    identity: ['Name'],
  },
  'AWS::Events::Rule.ScheduleExpression': {
    kind: 'full-replace',
    pkg: '@aws-sdk/client-eventbridge',
    input: 'PutRuleRequest',
    identity: ['Name'],
  },
};

/** The member names of `input` in `pkg`'s generated type declarations. */
function inputMembers(pkg: string, input: string): string[] {
  const dir = join(dirname(require.resolve(`${pkg}/package.json`)), 'dist-types', 'models');
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.d.ts'))) {
    const text = readFileSync(join(dir, file), 'utf8');
    const start = text.indexOf(`export interface ${input} {`);
    if (start < 0) continue;
    const body = text.slice(start, text.indexOf('\n}', start));
    return [...body.matchAll(/^\s+([A-Za-z]+)\??:/gm)].map((m) => m[1]!);
  }
  throw new Error(`${input} not found in ${pkg}`);
}

describe('reset rows never reset a setting the read does not return (#8280)', () => {
  const pairs = [...UNSET_REVERT_VERDICTS.sdk].flatMap(([type, keys]) =>
    Object.keys(keys).map((key) => `${type}.${key}`)
  );

  it('every measured SDK row names its update shape, per key', () => {
    expect(pairs.filter((pair) => UPDATE_SHAPE[pair] === undefined)).toEqual([]);
    expect(Object.keys(UPDATE_SHAPE).filter((pair) => !pairs.includes(pair))).toEqual([]);
  });

  it.each(Object.entries(UPDATE_SHAPE).filter(([, s]) => s.kind === 'full-replace'))(
    '%s: every input member is read back',
    (pair, shape) => {
      if (shape.kind !== 'full-replace') return;
      const type = pair.slice(0, pair.lastIndexOf('.'));
      const provider = registry.getProvider(type);
      const read = new Set([
        ...(provider.getDriftReadbackKeys?.(type) ?? []),
        ...(provider.getDriftAbsentMeansDefaultKeys?.(type, {}) ?? []),
        ...Object.keys(shape.minimalRead?.() ?? {}),
        ...shape.identity,
      ]);
      // A camelCase SDK model (lambda-microvms) names the CloudFormation member.
      const members = inputMembers(shape.pkg, shape.input).map(
        (m) => m.charAt(0).toUpperCase() + m.slice(1)
      );
      expect(members.length).toBeGreaterThan(5);
      expect(members.filter((m) => !read.has(m))).toEqual([]);
    }
  );

  it('a schedule stays unmeasured: UpdateSchedule takes ActionAfterCompletion, which the read lacks', () => {
    const type = 'AWS::Scheduler::Schedule';
    const read = registry.getProvider(type).getDriftReadbackKeys?.(type) ?? [];
    expect(inputMembers('@aws-sdk/client-scheduler', 'UpdateScheduleInput')).toContain(
      'ActionAfterCompletion'
    );
    expect(read).not.toContain('ActionAfterCompletion');
    expect(UNSET_REVERT_VERDICTS.sdk.get(type)).toBeUndefined();
  });
});
