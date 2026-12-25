/**
 * Add a row only once measured on real AWS: the key is absent from a read when unset and present
 * once set out of band.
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
  ['AWS::IAM::User', 'Tags'],
  ['AWS::EC2::VPC', 'Tags'],
  ['AWS::EC2::Subnet', 'Tags'],
  ['AWS::EC2::InternetGateway', 'Tags'],
  ['AWS::EC2::NatGateway', 'Tags'],
  ['AWS::EC2::RouteTable', 'Tags'],
  ['AWS::EC2::NetworkAcl', 'Tags'],
  ['AWS::EC2::EIP', 'Tags'],
  ['AWS::Lambda::MicrovmImage', 'Description'],
  ['AWS::Lambda::MicrovmImage', 'AdditionalOsCapabilities'],
  ['AWS::Lambda::MicrovmImage', 'Hooks'],
  ['AWS::Lambda::MicrovmImage', 'EnvironmentVariables'],
  ['AWS::Lambda::MicrovmImage', 'KmsKeyIdentifier'],
  ['AWS::ECS::Service', 'ServiceConnectConfiguration'],
  ['AWS::ECS::Service', 'VolumeConfigurations'],
  ['AWS::ECS::Service', 'VpcLatticeConfigurations'],
  ['AWS::ECS::Service', 'Tags'],
  ['AWS::ECS::Cluster', 'Tags'],
  ['AWS::ECS::TaskDefinition', 'Tags'],
  // Also left out while Lambda cannot decrypt it, which the read notes as unread (#9286).
  ['AWS::Lambda::EventSourceMapping', 'FilterCriteria'],
];

describe('measured omitted-while-unset keys are declared (#8234)', () => {
  it.each(MEASURED)('%s %s', (type, key) => {
    const provider = registry.getProvider(type);
    expect(provider.getDriftReadbackKeys?.(type)).toContain(key);
  });
});

/**
 * Read only sometimes, so declaring them reports false drift. S3 streams also get
 * `ExtendedS3DestinationDescription`, which the read reports instead.
 */
const MUST_NOT_DECLARE: ReadonlyArray<readonly [string, string]> = [
  ['AWS::SNS::Subscription', 'FilterPolicyScope'],
  ['AWS::RDS::DBInstance', 'Port'],
  ['AWS::RDS::DBCluster', 'Port'],
  ['AWS::ElastiCache::CacheCluster', 'Port'],
  ['AWS::Lambda::Function', 'RecursiveLoop'],
  ['AWS::Lambda::Function', 'RuntimeManagementConfig'],
  ['AWS::DynamoDB::Table', 'PointInTimeRecoverySpecification'],
  ['AWS::EC2::SecurityGroupIngress', 'SourceSecurityGroupOwnerId'],
  ['AWS::KinesisFirehose::DeliveryStream', 'S3DestinationConfiguration'],
  // AWS fills these in, but a read of a mid-build image finds none of them.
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

