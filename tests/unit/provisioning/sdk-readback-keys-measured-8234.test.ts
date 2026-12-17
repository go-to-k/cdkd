/**
 * go-to-k/cdkd#8234: each row MEASURED on real AWS (us-east-1, throwaway
 * resources, each provider's own `readCurrentState`): the key was absent from
 * the read of a resource created without it, and present once set out of band.
 * Its provider must declare it in `getDriftReadbackKeys`, so a capture lists it
 * and drift compares it.
 */
import { describe, it, expect } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

const MEASURED: ReadonlyArray<readonly [string, string]> = [
  ['AWS::SNS::Subscription', 'FilterPolicy'],
  ['AWS::Lambda::Function', 'ReservedConcurrentExecutions'],
  ['AWS::SQS::Queue', 'RedriveAllowPolicy'],
  ['AWS::Scheduler::Schedule', 'Description'],
  ['AWS::ECR::Repository', 'LifecyclePolicy'],
  ['AWS::DynamoDB::Table', 'TimeToLiveSpecification'],
  ['AWS::CloudWatch::Alarm', 'DatapointsToAlarm'],
  ['AWS::ApiGateway::RestApi', 'Description'],
  ['AWS::ApiGateway::RestApi', 'MinimumCompressionSize'],
  ['AWS::EC2::SecurityGroup', 'Tags'],
  // go-to-k/cdkd#8283: the own-write capture no longer drops undeclared tags.
  ['AWS::IAM::User', 'Tags'],
  ['AWS::EC2::VPC', 'Tags'],
  ['AWS::EC2::Subnet', 'Tags'],
  ['AWS::EC2::InternetGateway', 'Tags'],
  ['AWS::EC2::NatGateway', 'Tags'],
  ['AWS::EC2::RouteTable', 'Tags'],
  ['AWS::EC2::NetworkAcl', 'Tags'],
  ['AWS::EC2::EIP', 'Tags'],
  // go-to-k/cdkd#8527: GetMicrovmImageVersion of a version built with and without each.
  ['AWS::Lambda::MicrovmImage', 'Description'],
  ['AWS::Lambda::MicrovmImage', 'AdditionalOsCapabilities'],
  ['AWS::Lambda::MicrovmImage', 'Hooks'],
  ['AWS::Lambda::MicrovmImage', 'EnvironmentVariables'],
  ['AWS::Lambda::MicrovmImage', 'KmsKeyIdentifier'],
  // go-to-k/cdkd#8545: the PRIMARY deployment of a Fargate service created without each.
  ['AWS::ECS::Service', 'ServiceConnectConfiguration'],
  ['AWS::ECS::Service', 'VolumeConfigurations'],
  ['AWS::ECS::Service', 'VpcLatticeConfigurations'],
  // go-to-k/cdkd#8545: untagged, each read none; tagged out of band, the tags.
  ['AWS::ECS::Service', 'Tags'],
  ['AWS::ECS::Cluster', 'Tags'],
  ['AWS::ECS::TaskDefinition', 'Tags'],
];

describe('measured omitted-while-unset keys are declared (#8234)', () => {
  it.each(MEASURED)('%s %s', (type, key) => {
    const provider = registry.getProvider(type);
    expect(provider.getDriftReadbackKeys?.(type)).toContain(key);
  });
});

/**
 * Keys a provider read reports only SOMETIMES, kept out of the declarations
 * (each with its reason at the declaration site): declared, the capture would
 * list them while the read merely lagged or a sub-read failed, and drift would
 * report a resource nobody changed. A Firehose `S3DestinationConfiguration`
 * never: AWS describes every S3 stream with an `ExtendedS3DestinationDescription`
 * as well (measured, go-to-k/cdkd#8448), which the read reports instead.
 */
const MUST_NOT_DECLARE: ReadonlyArray<readonly [string, string]> = [
  ['AWS::SNS::Subscription', 'FilterPolicyScope'],
  ['AWS::RDS::DBInstance', 'Port'],
  ['AWS::RDS::DBCluster', 'Port'],
  ['AWS::ElastiCache::CacheCluster', 'Port'],
  ['AWS::Lambda::Function', 'RecursiveLoop'],
  ['AWS::Lambda::Function', 'RuntimeManagementConfig'],
  ['AWS::Lambda::EventSourceMapping', 'FilterCriteria'],
  ['AWS::DynamoDB::Table', 'PointInTimeRecoverySpecification'],
  ['AWS::EC2::SecurityGroupIngress', 'SourceSecurityGroupOwnerId'],
  ['AWS::KinesisFirehose::DeliveryStream', 'S3DestinationConfiguration'],
  // go-to-k/cdkd#8527: AWS fills each in, and the read finds none of them on
  // an image mid-build, so a capture then would list them unset.
  ['AWS::Lambda::MicrovmImage', 'BaseImageVersion'],
  ['AWS::Lambda::MicrovmImage', 'Logging'],
  ['AWS::Lambda::MicrovmImage', 'EgressNetworkConnectors'],
  ['AWS::Lambda::MicrovmImage', 'CpuConfigurations'],
  ['AWS::Lambda::MicrovmImage', 'Resources'],
];

describe('keys read only sometimes are never declared (#8234)', () => {
  it.each(MUST_NOT_DECLARE)('%s %s', (type, key) => {
    expect(registry.getProvider(type).getDriftReadbackKeys?.(type)).not.toContain(key);
  });
});

