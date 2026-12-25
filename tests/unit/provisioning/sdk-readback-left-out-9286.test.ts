/**
 * go-to-k/cdkd#9286: drift skips an undeclared property that was unset at capture unless the SDK
 * provider names it in `getDriftReadbackKeys`. The #8234 population test checks that every named
 * key is settable; this is the reverse. Every settable key a provider handles is either named, set
 * aside by one of drift's own rules, create-only, or listed below with the reason its absence from
 * the list hides nothing. A new handled key fails here until somebody decides.
 */
import { describe, expect, it } from 'vite-plus/test';
import { undeclaredGrantDriftKeys } from '../../../src/analyzer/drift-undeclared-grants.js';
import { undeclaredUncomparedDriftKeys } from '../../../src/cli/commands/drift/baseline-keys.js';
import { driftAbsentMeansDefaultKeys } from '../../../src/cli/commands/drift/revert-payload.js';
import { siblingWrittenKeys } from '../../../src/provisioning/cc-unset-at-capture.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { TOP_LEVEL_REQUIRED } from '../../../src/provisioning/top-level-required.generated.js';

/** The read holds a value drift compares even while the key is unset. */
const ALWAYS_READ: Readonly<Record<string, readonly string[]>> = {
  'AWS::ApiGateway::Method': ['AuthorizerId'],
  'AWS::ApiGatewayV2::Authorizer': [
    'AuthorizerCredentialsArn',
    'AuthorizerPayloadFormatVersion',
    'AuthorizerResultTtlInSeconds',
    'AuthorizerUri',
    'EnableSimpleResponses',
  ],
  'AWS::ApiGatewayV2::Route': ['AuthorizerId'],
  'AWS::CodeBuild::Project': ['Triggers'],
  'AWS::Cognito::UserPool': [
    'EmailAuthenticationMessage',
    'EmailAuthenticationSubject',
    'WebAuthnFactorConfiguration',
    'WebAuthnRelyingPartyID',
    'WebAuthnUserVerification',
  ],
  'AWS::DocDB::DBCluster': ['ManageMasterUserPassword'],
  'AWS::DynamoDB::Table': ['PointInTimeRecoverySpecification'],
  'AWS::ElastiCache::SubnetGroup': ['CacheSubnetGroupDescription'],
  'AWS::Lambda::Function': ['RecursiveLoop', 'RuntimeManagementConfig', 'SnapStart'],
  'AWS::Neptune::DBInstance': ['DeletionProtection'],
  'AWS::RDS::DBCluster': ['Port'],
  'AWS::RDS::DBInstance': ['Port'],
  'AWS::S3Tables::Table': ['Format', 'Name'],
  'AWS::SSM::Parameter': ['AllowedPattern', 'Description', 'Tier'],
  'AWS::StepFunctions::StateMachine': ['Definition'],
};

/** No read returns the key: an input AWS does not keep, or one the read reports under another key. */
const NOT_READ: Readonly<Record<string, readonly string[]>> = {
  'AWS::AutoScaling::AutoScalingGroup': ['DefaultCooldown', 'SkipZonalShiftValidation'],
  'AWS::BedrockAgentCore::Runtime': ['ClientToken'],
  'AWS::CloudFormation::WaitCondition': ['Count', 'Handle', 'Timeout'],
  'AWS::DynamoDB::GlobalTable': ['DeletionProtectionEnabled', 'TableClass'],
  'AWS::EFS::FileSystem': ['BypassPolicyLockoutSafetyCheck'],
  'AWS::Events::EventBus': ['EventSourceName'],
  'AWS::Glue::Trigger': ['StartOnCreation'],
  'AWS::Route53::RecordSet': ['Comment'],
  'AWS::Route53::RecordSetGroup': ['Comment', 'RecordSets'],
  'AWS::StepFunctions::StateMachine': [
    'DefinitionS3Location',
    'DefinitionString',
    'DefinitionSubstitutions',
  ],
};

/**
 * Read only while the template declares it, so a change made to an undeclared one is NOT reported:
 * AWS fills it in for every resource, or the read costs a call of its own.
 */
const READ_WHILE_DECLARED: Readonly<Record<string, readonly string[]>> = {
  'AWS::CertificateManager::Certificate': ['ValidationMethod'],
  'AWS::DynamoDB::GlobalTable': ['WarmThroughput'],
  'AWS::DynamoDB::Table': ['WarmThroughput'],
  'AWS::EC2::Instance': ['InstanceInitiatedShutdownBehavior'],
  'AWS::EC2::VPCEndpoint': ['DnsOptions'],
};

/**
 * Read and left out on purpose: another resource or service may write it, it names what the
 * resource is, a sibling key that is named changes with it, or it is no CloudFormation property
 * (the two Glue rows, a managed policy's Tags).
 */
const LEFT_OUT: Readonly<Record<string, readonly string[]>> = {
  'AWS::ApiGatewayV2::Stage': ['DeploymentId'],
  'AWS::CodeCommit::Repository': ['Triggers'],
  'AWS::DLM::LifecyclePolicy': ['DefaultPolicy'],
  'AWS::DynamoDB::GlobalTable': [
    'ReadOnDemandThroughputSettings',
    'ReadProvisionedThroughputSettings',
  ],
  'AWS::EC2::Instance': ['SsmAssociations', 'UserData'],
  'AWS::EC2::NatGateway': [
    'AvailabilityZoneAddresses',
    'SecondaryAllocationIds',
    'SecondaryPrivateIpAddressCount',
    'SecondaryPrivateIpAddresses',
  ],
  'AWS::ECR::Repository': ['RepositoryPolicyText'],
  'AWS::ECS::TaskDefinition': ['TrustedExecutionConfiguration'],
  'AWS::ElastiCache::CacheCluster': ['PreferredAvailabilityZone', 'PreferredAvailabilityZones'],
  'AWS::ElasticLoadBalancingV2::LoadBalancer': ['SubnetMappings'],
  'AWS::ElasticLoadBalancingV2::TargetGroup': ['Targets'],
  'AWS::FSx::FileSystem': [
    'LustreConfiguration',
    'OntapConfiguration',
    'OpenZFSConfiguration',
    'WindowsConfiguration',
  ],
  'AWS::Glue::Crawler': ['LineageConfiguration'],
  'AWS::Glue::Job': ['SourceControlDetails'],
  'AWS::IAM::ManagedPolicy': ['Tags'],
  'AWS::IAM::Policy': ['Groups', 'Roles', 'Users'],
  'AWS::IAM::Role': ['MaxSigninSessionDuration'],
  'AWS::KinesisFirehose::DeliveryStream': ['S3DestinationConfiguration'],
  'AWS::Logs::DeliverySource': ['ResourceArn'],
  'AWS::RDS::DBInstance': [
    'MonitoringRoleArn',
    'PerformanceInsightsKMSKeyId',
    'PerformanceInsightsRetentionPeriod',
    'SourceDBInstanceIdentifier',
  ],
  'AWS::Route53::RecordSet': ['GeoProximityLocation'],
  'AWS::SNS::Subscription': ['FilterPolicyScope'],
  'AWS::Scheduler::Schedule': ['GroupName'],
};

const TABLES = [ALWAYS_READ, NOT_READ, READ_WHILE_DECLARED, LEFT_OUT];

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

const READERS = registry
  .getRegisteredTypes()
  .filter((type) => registry.getProviderType(type) === 'sdk')
  .map((type) => [type, registry.getProvider(type)] as const)
  .filter(([, provider]) => typeof provider.readCurrentState === 'function');

const topLevel = (snapshot: ReadonlyMap<string, ReadonlyArray<readonly string[]>>, type: string) =>
  (snapshot.get(type) ?? []).filter((path) => path.length === 1).map((path) => path[0]!);

function undecided(type: string, provider: (typeof READERS)[number][1]): string[] {
  const decided = new Set<string>([
    ...(provider.getDriftReadbackKeys?.(type) ?? []),
    ...(provider.getDriftUnknownPaths?.(type, {}) ?? []),
    ...undeclaredUncomparedDriftKeys(type, {}),
    ...(siblingWrittenKeys().get(type) ?? []),
    ...undeclaredGrantDriftKeys(type, {}),
    ...driftAbsentMeansDefaultKeys(provider, type, {}),
    ...(TOP_LEVEL_REQUIRED.get(type) ?? []),
    ...topLevel(READ_ONLY_PATHS_SNAPSHOT, type),
    ...topLevel(CREATE_ONLY_PATHS_SNAPSHOT, type),
  ]);
  return [...(provider.handledProperties?.get(type) ?? [])].filter((key) => !decided.has(key)).sort();
}

describe('every settable key an SDK provider handles is compared or left out for a reason (#9286)', () => {
  it('covers the SDK readers', () => {
    expect(READERS.length).toBeGreaterThanOrEqual(150);
  });

  it.each(READERS)('%s', (type, provider) => {
    const rows = TABLES.flatMap((table) => [...(table[type] ?? [])]);
    expect(new Set(rows).size, `${type}: a key is listed twice`).toBe(rows.length);
    expect(
      undecided(type, provider),
      `${type}: name the key in getDriftReadbackKeys, or give it a row here`
    ).toEqual(rows.sort());
  });

  it('has no row for a type without an SDK reader', () => {
    const known = new Set(READERS.map(([type]) => type));
    const rows = TABLES.flatMap((table) => Object.keys(table));
    expect(rows.filter((type) => !known.has(type))).toEqual([]);
  });
});
