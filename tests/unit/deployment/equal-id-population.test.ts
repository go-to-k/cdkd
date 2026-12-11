import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { EQUAL_ID_HOOK_TYPES } from '../../../src/deployment/type-change-guard.js';

/**
 * go-to-k/cdkd#7072: the replacement and rollback paths read "the new resource
 * has the old one's physical id" as "the create returned the old resource".
 * That holds only where the id names the resource uniquely. Every registered
 * SDK type is classified here, reviewed against its provider's create:
 *
 * - `minted`: an AWS-assigned (or per-resource generated) id;
 * - `name`: a name AWS keys uniquely in a scope the id fully determines
 *   (derived and checked below, go-to-k/cdkd#7689);
 * - `composite`: every create-only property that selects the object is a
 *   segment of the id;
 * - `no-create-only`: no create-only property, so it never replaces;
 * - `hook`: one id can name two resources, so `equalIdNamesDifferentResources`
 *   decides (#3892, #5137, #7071, #7072).
 *
 * A new provider type fails here until it is classified, and a `hook` row
 * fails until it is listed in `EQUAL_ID_HOOK_TYPES` (each listed type's
 * branch has its own tests).
 */
type IdClass = 'minted' | 'name' | 'composite' | 'no-create-only' | 'hook';
const ROWS: ReadonlyArray<readonly [string, IdClass, string]> = [
  ['AWS::ApiGateway::Account', 'no-create-only', 'fixed id ApiGatewayAccount; type has no create-only properties so never replaces'],
  ['AWS::ApiGateway::Authorizer', 'minted', 'AWS-assigned authorizer id'],
  ['AWS::ApiGateway::Deployment', 'minted', 'AWS-assigned deployment id'],
  ['AWS::ApiGateway::Method', 'composite', 'restApiId|resourceId|httpMethod covers all three create-only properties'],
  ['AWS::ApiGateway::Resource', 'minted', 'AWS-assigned resource id'],
  ['AWS::ApiGateway::RestApi', 'minted', 'AWS-assigned REST API id'],
  ['AWS::ApiGateway::Stage', 'hook', 'bare stageName; RestApiId create-only not in id, so new API gives same id'],
  ['AWS::ApiGatewayV2::Api', 'minted', 'AWS-assigned API id'],
  ['AWS::ApiGatewayV2::Authorizer', 'minted', 'AWS-assigned authorizer id'],
  ['AWS::ApiGatewayV2::Integration', 'minted', 'AWS-assigned integration id'],
  ['AWS::ApiGatewayV2::Route', 'minted', 'AWS-assigned route id'],
  ['AWS::ApiGatewayV2::Stage', 'hook', 'bare stageName; ApiId create-only not in id (confirmed live: $default collides)'],
  ['AWS::AppConfig::Environment', 'minted', 'applicationId|environmentId, environment id AWS-assigned'],
  ['AWS::AppSync::ApiKey', 'minted', 'apiId|apiKeyId, key id AWS-assigned'],
  ['AWS::AppSync::DataSource', 'composite', 'apiId|name covers both create-only properties ApiId and Name'],
  ['AWS::AppSync::GraphQLApi', 'minted', 'AWS-assigned API id'],
  ['AWS::AppSync::GraphQLSchema', 'no-create-only', 'api-scoped schema; type has no create-only properties so never replaces'],
  ['AWS::AppSync::Resolver', 'composite', 'apiId|typeName|fieldName covers all three create-only properties'],
  ['AWS::AutoScaling::AutoScalingGroup', 'name', 'group name, unique per account and region, which the id fully names'],
  ['AWS::BedrockAgentCore::Browser', 'minted', 'AWS-assigned browser ARN'],
  ['AWS::BedrockAgentCore::CodeInterpreter', 'minted', 'AWS-assigned code interpreter ARN'],
  ['AWS::BedrockAgentCore::Evaluator', 'minted', 'AWS-assigned evaluator ARN'],
  ['AWS::BedrockAgentCore::Runtime', 'minted', 'AWS-assigned runtime id'],
  ['AWS::Budgets::Budget', 'name', 'budget name, unique per account (global scope), fully named by id'],
  ['AWS::CertificateManager::Certificate', 'minted', 'AWS-assigned certificate ARN'],
  ['AWS::CloudFormation::Stack', 'name', 'cdkd-derived <parent>~<logicalId>; StackName is not sent, so an equal id is the same child'],
  ['AWS::CloudFormation::WaitCondition', 'minted', 'cdkd-generated id with random UUID per create'],
  ['AWS::CloudFormation::WaitConditionHandle', 'minted', 'pre-signed URL with per-create random signal key'],
  ['AWS::CloudFront::CloudFrontOriginAccessIdentity', 'minted', 'AWS-assigned OAI id'],
  ['AWS::CloudFront::Distribution', 'minted', 'AWS-assigned distribution id'],
  ['AWS::CloudFront::OriginAccessControl', 'minted', 'AWS-assigned OAC id'],
  ['AWS::CloudTrail::Trail', 'name', 'trail ARN carries account, region and name; TrailName only create-only'],
  ['AWS::CloudWatch::Alarm', 'name', 'alarm name, unique per account and region, fully named by id'],
  ['AWS::CloudWatch::AnomalyDetector', 'composite', 'account:namespace:metric:stat:dimensions, the full AWS detector identity'],
  ['AWS::CodeBuild::Project', 'name', 'project name, unique per account and region, fully named by id'],
  ['AWS::CodeCommit::Repository', 'no-create-only', 'repository name id; snapshot lists no create-only properties'],
  ['AWS::Cognito::UserPool', 'minted', 'AWS-assigned user pool id'],
  ['AWS::Connect::Instance', 'minted', 'AWS-assigned instance ARN'],
  ['AWS::DLM::LifecyclePolicy', 'minted', 'AWS-assigned policy id'],
  ['AWS::DocDB::DBCluster', 'name', 'cluster identifier, unique per account and region'],
  ['AWS::DocDB::DBInstance', 'name', 'instance identifier, unique per account and region'],
  ['AWS::DocDB::DBSubnetGroup', 'name', 'subnet group name, unique per account and region'],
  ['AWS::DynamoDB::GlobalTable', 'name', 'table name, unique per account and region'],
  ['AWS::DynamoDB::Table', 'name', 'table name, unique per account and region'],
  ['AWS::EC2::EIP', 'minted', 'publicIp|allocationId, both AWS-assigned'],
  ['AWS::EC2::Instance', 'minted', 'AWS-assigned instance id'],
  ['AWS::EC2::InternetGateway', 'minted', 'AWS-assigned igw id'],
  ['AWS::EC2::NatGateway', 'minted', 'AWS-assigned nat gateway id'],
  ['AWS::EC2::NetworkAcl', 'minted', 'AWS-assigned ACL id'],
  ['AWS::EC2::NetworkAclEntry', 'composite', 'networkAclId|ruleNumber|egress covers all three create-only properties'],
  ['AWS::EC2::Route', 'composite', 'routeTableId|destination covers RouteTableId and every destination property'],
  ['AWS::EC2::RouteTable', 'minted', 'AWS-assigned route table id'],
  ['AWS::EC2::SecurityGroup', 'minted', 'AWS-assigned sg- id'],
  ['AWS::EC2::SecurityGroupIngress', 'hook', 'GroupId|protocol|from|to with no source; source create-only not in id'],
  ['AWS::EC2::Subnet', 'minted', 'AWS-assigned subnet id'],
  ['AWS::EC2::SubnetNetworkAclAssociation', 'minted', 'AWS-assigned new association id per create'],
  ['AWS::EC2::SubnetRouteTableAssociation', 'minted', 'AWS-assigned association id'],
  ['AWS::EC2::VPC', 'minted', 'AWS-assigned vpc id'],
  ['AWS::EC2::VPCEndpoint', 'minted', 'AWS-assigned vpce id'],
  ['AWS::EC2::VPCGatewayAttachment', 'composite', 'gatewayId|vpcId includes VpcId, the only create-only property'],
  ['AWS::EC2::VPNGatewayRoutePropagation', 'no-create-only', 'opaque <logicalId>-<random> id; type has no create-only properties so never replaces'],
  ['AWS::ECR::Repository', 'name', 'repository name, unique per account and region'],
  ['AWS::ECS::Cluster', 'name', 'cluster name, unique per account and region'],
  ['AWS::ECS::Service', 'composite', 'service ARN carries cluster and service name, the create-only selectors'],
  ['AWS::ECS::TaskDefinition', 'minted', 'ARN with AWS-assigned revision number'],
  ['AWS::EFS::AccessPoint', 'minted', 'AWS-assigned access point id'],
  ['AWS::EFS::FileSystem', 'minted', 'AWS-assigned file system id'],
  ['AWS::EFS::MountTarget', 'minted', 'AWS-assigned mount target id'],
  ['AWS::ElastiCache::CacheCluster', 'name', 'cache cluster id, unique per account and region'],
  ['AWS::ElastiCache::SubnetGroup', 'name', 'subnet group name, unique per account and region'],
  ['AWS::ElasticLoadBalancingV2::Listener', 'minted', 'AWS-assigned listener ARN'],
  ['AWS::ElasticLoadBalancingV2::ListenerCertificate', 'minted', 'cdkd-generated <logicalId>-<random> id per create'],
  ['AWS::ElasticLoadBalancingV2::LoadBalancer', 'minted', 'ARN with AWS-assigned random suffix'],
  ['AWS::ElasticLoadBalancingV2::TargetGroup', 'minted', 'ARN with AWS-assigned random suffix'],
  ['AWS::EMR::Cluster', 'minted', 'AWS-assigned j- cluster id'],
  ['AWS::EMR::InstanceFleetConfig', 'minted', 'AWS-assigned fleet id'],
  ['AWS::EMR::InstanceGroupConfig', 'minted', 'AWS-assigned group id'],
  ['AWS::Events::Archive', 'name', 'archive name, unique per account and region'],
  ['AWS::Events::EventBus', 'name', 'bus name, unique per account and region'],
  ['AWS::Events::Rule', 'composite', 'rule ARN carries bus and rule name; Name is the only create-only'],
  ['AWS::FSx::FileSystem', 'minted', 'AWS-assigned fs- id'],
  ['AWS::GameLift::GameServerGroup', 'name', 'the group ARN: account, region and the unique GameServerGroupName'],
  ['AWS::Glue::Connection', 'name', 'connection name per catalog; a CatalogId move to another account is out of scope (one account)'],
  ['AWS::Glue::Crawler', 'name', 'crawler name, unique per account and region'],
  ['AWS::Glue::Database', 'name', 'database name, unique per catalog (account and region)'],
  ['AWS::Glue::Job', 'name', 'job name, unique per account and region'],
  ['AWS::Glue::SecurityConfiguration', 'name', 'configuration name, unique per account and region'],
  ['AWS::Glue::Table', 'hook', 'db|table where both names may contain a pipe, so ids can be shared'],
  ['AWS::Glue::Trigger', 'name', 'trigger name, unique per account and region'],
  ['AWS::Glue::Workflow', 'name', 'workflow name, unique per account and region'],
  ['AWS::IAM::AccessKey', 'minted', 'AWS-assigned access key id'],
  ['AWS::IAM::Group', 'name', 'group name, unique per account'],
  ['AWS::IAM::InstanceProfile', 'name', 'profile name, unique per account'],
  ['AWS::IAM::ManagedPolicy', 'name', 'policy ARN with account, path and name, unique per account'],
  ['AWS::IAM::Policy', 'no-create-only', 'policy name; snapshot lists no create-only properties'],
  ['AWS::IAM::Role', 'name', 'role name, unique per account'],
  ['AWS::IAM::User', 'name', 'user name, unique per account'],
  ['AWS::IAM::UserToGroupAddition', 'no-create-only', 'logicalId id; snapshot lists no create-only properties'],
  ['AWS::Kinesis::Stream', 'name', 'stream name, unique per account and region'],
  ['AWS::Kinesis::StreamConsumer', 'minted', 'consumer ARN with AWS-assigned creation timestamp suffix'],
  ['AWS::KinesisFirehose::DeliveryStream', 'name', 'stream name, unique per account and region'],
  ['AWS::KMS::Alias', 'name', 'alias name, unique per account and region'],
  ['AWS::KMS::Key', 'minted', 'AWS-assigned key id'],
  ['AWS::Lambda::EventInvokeConfig', 'composite', 'function|qualifier covers both create-only properties'],
  ['AWS::Lambda::EventSourceMapping', 'minted', 'AWS-assigned mapping UUID'],
  ['AWS::Lambda::Function', 'name', 'function name, unique per account and region'],
  ['AWS::Lambda::LayerVersion', 'minted', 'layer version ARN with AWS-assigned version number'],
  ['AWS::Lambda::MicrovmImage', 'minted', 'AWS-assigned image ARN'],
  ['AWS::Lambda::NetworkConnector', 'minted', 'AWS-assigned connector ARN'],
  ['AWS::Lambda::Permission', 'hook', 'statement id scoped to function; function not in id'],
  ['AWS::Lambda::Url', 'composite', 'ARN from CreateFunctionUrlConfig, qualified for alias (live-probed), so qualifier is in id'],
  ['AWS::Lambda::WebFunctionEndpoint', 'minted', 'AWS-assigned endpoint ARN'],
  ['AWS::Lambda::WebFunctionRevision', 'minted', 'AWS-assigned revision ARN'],
  ['AWS::Lightsail::Alarm', 'name', 'alarm name, unique per account and region'],
  ['AWS::Logs::Delivery', 'minted', 'AWS-assigned delivery id'],
  ['AWS::Logs::DeliveryDestination', 'name', 'destination name, unique per account and region'],
  ['AWS::Logs::DeliverySource', 'name', 'source name, unique per account and region'],
  ['AWS::Logs::LogGroup', 'name', 'log group name, unique per account and region'],
  ['AWS::Neptune::DBCluster', 'name', 'cluster identifier, unique per account and region'],
  ['AWS::Neptune::DBInstance', 'name', 'instance identifier, unique per account and region'],
  ['AWS::Neptune::DBSubnetGroup', 'name', 'subnet group name, unique per account and region'],
  ['AWS::Pipes::Pipe', 'name', 'pipe name, unique per account and region'],
  ['AWS::RDS::DBCluster', 'name', 'cluster identifier, unique per account and region'],
  ['AWS::RDS::DBInstance', 'name', 'instance identifier, unique per account and region'],
  ['AWS::RDS::DBProxy', 'name', 'proxy name, unique per account and region'],
  ['AWS::RDS::DBProxyEndpoint', 'name', 'endpoint name, unique per account and region'],
  ['AWS::RDS::DBProxyTargetGroup', 'minted', 'AWS-assigned target group ARN'],
  ['AWS::RDS::DBSubnetGroup', 'name', 'subnet group name, unique per account and region'],
  ['AWS::Route53::HostedZone', 'minted', 'AWS-assigned hosted zone id'],
  ['AWS::Route53::RecordSet', 'composite', 'zoneId|name|type, the AWS record identity; zone create-only is in id'],
  ['AWS::Route53::RecordSetGroup', 'composite', 'composite of zone and record identities; zone create-only is in id'],
  ['AWS::S3::Bucket', 'name', 'bucket name, globally unique'],
  ['AWS::S3::BucketPolicy', 'name', 'bucket name; Bucket is the only create-only and is the id'],
  ['AWS::S3Express::DirectoryBucket', 'name', 'bucket name, unique in its zone-qualified namespace'],
  ['AWS::S3Tables::Namespace', 'composite', 'tableBucketARN|namespace covers both create-only properties'],
  ['AWS::S3Tables::Table', 'minted', 'table ARN with AWS-assigned table identifier'],
  ['AWS::S3Tables::TableBucket', 'name', 'table bucket ARN with account, region and name'],
  ['AWS::S3Vectors::VectorBucket', 'name', 'vector bucket name, unique per account and region'],
  ['AWS::Scheduler::Schedule', 'hook', 'bare Name, scoped by GroupName; a rollback re-creates the old schedule create-first when its group was replaced (#7233)'],
  ['AWS::SecretsManager::Secret', 'minted', 'ARN with AWS-assigned random suffix'],
  ['AWS::ServiceDiscovery::HttpNamespace', 'minted', 'AWS-assigned namespace id'],
  ['AWS::ServiceDiscovery::PrivateDnsNamespace', 'minted', 'AWS-assigned namespace id'],
  ['AWS::ServiceDiscovery::PublicDnsNamespace', 'minted', 'AWS-assigned namespace id'],
  ['AWS::ServiceDiscovery::Service', 'minted', 'AWS-assigned service id'],
  ['AWS::SNS::Subscription', 'minted', 'AWS-assigned subscription ARN with UUID'],
  ['AWS::SNS::Topic', 'name', 'topic ARN with account, region and name; unique'],
  ['AWS::SNS::TopicPolicy', 'no-create-only', 'joined topic ARNs; snapshot lists no create-only properties'],
  ['AWS::SQS::Queue', 'name', 'queue URL with account, region and name; unique'],
  ['AWS::SQS::QueuePolicy', 'no-create-only', 'first queue URL; snapshot lists no create-only properties'],
  ['AWS::SSM::Document', 'name', 'document name, unique per account and region'],
  ['AWS::SSM::Parameter', 'name', 'parameter name, unique per account and region'],
  ['AWS::StepFunctions::StateMachine', 'name', 'state machine ARN with account, region and name; unique'],
  ['AWS::WAFv2::WebACL', 'minted', 'ARN with AWS-assigned web ACL UUID'],
];

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());
const registered = registry.getRegisteredTypes().slice().sort();

/**
 * go-to-k/cdkd#7689: a `name` verdict is checked, not trusted. #7233's
 * `AWS::Scheduler::Schedule` row read "name" although its `GroupName` scopes
 * the name and is not in the id; the schema's `createOnlyProperties` lists
 * only `Name`, so a create-only scan would not have caught it. What does:
 * the provider's own delete call has to send the property beside the name
 * to address the resource. So, per `name` row, the derivation takes every
 * `Delete*` / `Deregister*` command of the type that the provider's modules
 * import, reads that command's input members from the SDK model, and keeps
 * each one the type's schema declares as a writable property (other than a
 * single-property primary identifier). Every such property is a scope,
 * which fails the `name` verdict unless {@link NOT_A_SCOPE} records why it
 * is not one. The verdict holds on every route — forward or rollback,
 * create-first or delete-first — because the check is on what the id
 * carries, not on the route that compares it.
 */
const NOT_A_SCOPE: ReadonlyMap<string, Readonly<Record<string, string>>> = new Map<
  string,
  Readonly<Record<string, string>>
>([
  ['AWS::DocDB::DBCluster', { DBClusterIdentifier: 'the physical id itself (primary identifier is the read-only Id)' }],
  ['AWS::GameLift::GameServerGroup', {
    GameServerGroupName: 'the name the id (group ARN) carries',
    DeleteOption: 'a delete option, not an address',
  }],
  ['AWS::Glue::Connection', { CatalogId: 'defaults to the account id; a move to another account is out of scope (one account)' }],
  ['AWS::Glue::Database', { CatalogId: 'defaults to the account id; a move to another account is out of scope (one account)' }],
  ['AWS::SSM::Document', { VersionName: 'a version selector DeleteDocument takes; the provider deletes every version and never sends it' }],
  ['AWS::RDS::DBCluster', { DeleteAutomatedBackups: 'a delete option, not an address' }],
  ['AWS::RDS::DBInstance', { DeleteAutomatedBackups: 'a delete option, not an address' }],
  ['AWS::S3Vectors::VectorBucket', { VectorBucketName: 'the name the id (bucket ARN) carries' }],
]);

/**
 * A delete-input member that matches no writable template property is either
 * a delete option or account scope ({@link DELETE_OPTION}) or the id under the
 * SDK's spelling ({@link ID_SPELLING}). Anything else fails: a scope spelled
 * differently in the SDK than in the template must not pass unseen.
 */
const DELETE_OPTION: ReadonlyMap<string, string> = new Map([
  ['ForceDelete', 'delete option'],
  ['force', 'delete option'],
  ['AllowForceDelete', 'delete option'],
  ['EnforceConsumerDeletion', 'delete option'],
  ['SkipFinalSnapshot', 'delete option'],
  ['DeleteDBInstances', 'delete option (RDS DeleteDBCluster: remove member instances too)'],
  ['FinalDBSnapshotIdentifier', 'delete option (the final snapshot to write)'],
  ['FinalSnapshotIdentifier', 'delete option (the final snapshot to write)'],
  ['ExpectedBucketOwner', 'a guard on the caller account, one account'],
  ['AccountId', 'the caller account, one account'],
  ['registryId', 'the caller account registry, one account'],
  ['Qualifier', 'a version selector; the id names the unqualified function'],
  ['Force', 'delete option (SSM DeleteDocument)'],
  ['DocumentVersion', 'a version selector; the id names the whole document (SSM DeleteDocument)'],
]);
const ID_SPELLING: ReadonlyMap<string, readonly string[]> = new Map([
  ['AWS::Budgets::Budget', ['BudgetName']],
  ['AWS::CloudTrail::Trail', ['Name']],
  ['AWS::CloudWatch::Alarm', ['AlarmNames']],
  ['AWS::ECS::Cluster', ['cluster']],
  ['AWS::ElastiCache::CacheCluster', ['CacheClusterId']],
  ['AWS::Glue::Connection', ['ConnectionName']],
  ['AWS::Glue::Database', ['Name']],
  ['AWS::Glue::Job', ['JobName']],
  ['AWS::IAM::ManagedPolicy', ['PolicyArn']],
  ['AWS::Kinesis::Stream', ['StreamName', 'StreamARN', 'StreamId']],
  ['AWS::S3::Bucket', ['Bucket']],
  ['AWS::S3Express::DirectoryBucket', ['Bucket']],
  ['AWS::S3Tables::TableBucket', ['tableBucketARN']],
  ['AWS::S3Vectors::VectorBucket', ['vectorBucketArn']],
  ['AWS::SNS::Topic', ['TopicArn']],
  ['AWS::SQS::Queue', ['QueueUrl']],
  ['AWS::StepFunctions::StateMachine', ['stateMachineArn']],
]);

/** A `name` row whose type the provider deletes with no AWS delete call of its own. */
const NO_DELETE_CALL: ReadonlyMap<string, string> = new Map([
  ['AWS::CloudFormation::Stack', 'a cdkd-managed nested stack: its delete removes the child resources, no stack API call'],
]);

const REPO = join(import.meta.dirname, '../../..');
const PROVIDER_MODULE: ReadonlyMap<string, string> = (() => {
  const source = readFileSync(join(REPO, 'src/provisioning/provider-classes.ts'), 'utf8');
  const out = new Map<string, string>();
  for (const m of source.matchAll(/export\s*\{([^}]*)\}\s*from\s*'\.\/(providers\/[^']+)\.js'/g)) {
    for (const name of m[1]!.match(/\w+/g) ?? []) out.set(name, `src/provisioning/${m[2]}.ts`);
  }
  return out;
})();

/** The provider module and every module under `providers/` it reaches by relative import. */
function providerModules(entry: string): string[] {
  const seen = new Set<string>();
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const m of readFileSync(join(REPO, file), 'utf8').matchAll(/from\s+'(\.[^']+)\.js'/g)) {
      const next = join(dirname(file), `${m[1]}.ts`);
      if (next.startsWith('src/provisioning/providers/') && existsSync(join(REPO, next))) {
        stack.push(next);
      }
    }
  }
  return [...seen];
}

interface DeleteCall {
  op: string;
  members: string[];
}

/** The type's delete calls the provider imports, with each one's SDK input members. */
async function deleteCallsOf(type: string): Promise<DeleteCall[]> {
  const entry = PROVIDER_MODULE.get(registry.getProvider(type).constructor.name);
  if (entry === undefined) throw new Error(`no provider module for ${type}`);
  const segment = type.split('::')[2]!;
  const found = new Map<string, string>();
  for (const file of providerModules(entry)) {
    const text = readFileSync(join(REPO, file), 'utf8');
    for (const m of text.matchAll(
      /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*'(@aws-sdk\/client-[\w-]+)'/g
    )) {
      for (const c of m[1]!.matchAll(/\b((?:Delete|Deregister)(\w+))Command\b/g)) {
        const object = c[2]!;
        // `DeleteAlarms` for `Alarm`, `DeleteCacheSubnetGroup` for `SubnetGroup`,
        // `DeletePolicy` for `ManagedPolicy`; never `DeleteRolePolicy` for `Role`.
        const singular = object.endsWith('s') ? object.slice(0, -1) : object;
        if ([object, singular].some((o) => segment.endsWith(o) || o.endsWith(segment))) {
          found.set(`${m[2]}:${c[1]}`, m[2]!);
        }
      }
    }
  }
  const calls: DeleteCall[] = [];
  for (const [key, pkg] of found) {
    const op = key.split(':')[1]!;
    const sdk = (await import(pkg)) as Record<string, unknown>;
    const schema = sdk[`${op}$`] as [number, string, string, unknown, () => unknown[]] | undefined;
    // [9, namespace, name, traits, () => input, () => output]; the input is
    // [3, namespace, name, traits, memberNames, memberSchemas, ...].
    if (!Array.isArray(schema) || schema[0] !== 9) throw new Error(`${pkg} exports no ${op}$`);
    const input = schema[4]();
    if (input[0] !== 3 || !Array.isArray(input[4])) throw new Error(`${pkg} ${op}: no input`);
    calls.push({ op: `${pkg}:${op}`, members: input[4] as string[] });
  }
  return calls;
}

interface Schema {
  properties: string[];
  readOnlyProperties: string[];
  primaryIdentifier: string[];
}
function schemaOf(type: string): Schema {
  const path = join(REPO, 'tests/fixtures/cfn-schemas', `${type.replaceAll('::', '-')}.json`);
  return JSON.parse(readFileSync(path, 'utf8')) as Schema;
}

/** Writable template properties a delete call of the type sends beside the name. */
async function scopesOf(
  type: string
): Promise<{ calls: DeleteCall[]; scopes: string[]; unmatched: string[] }> {
  const calls = await deleteCallsOf(type);
  const schema = schemaOf(type);
  const writable = new Map(
    schema.properties
      .filter((p) => !schema.readOnlyProperties.includes(p))
      .map((p) => [p.toLowerCase(), p] as const)
  );
  const name = schema.primaryIdentifier.length === 1 ? schema.primaryIdentifier[0] : undefined;
  const scopes = new Set<string>();
  const unmatched = new Set<string>();
  for (const call of calls) {
    for (const member of call.members) {
      const property = writable.get(member.toLowerCase());
      if (property === undefined) unmatched.add(member);
      else if (property !== name) scopes.add(property);
    }
  }
  return { calls, scopes: [...scopes].sort(), unmatched: [...unmatched].sort() };
}

describe('equal physical ids across a replacement: every SDK type classified (go-to-k/cdkd#7072)', () => {
  it('classifies every registered SDK type exactly once', () => {
    const types = ROWS.map(([type]) => type);
    expect(new Set(types).size).toBe(types.length);
    expect(types.slice().sort()).toEqual(registered);
    // A literal, so a dropped registration cannot pass as a smaller table.
    expect(registered.length).toBeGreaterThanOrEqual(149);
  });

  it('lets the hook decide exactly the types whose id can name two resources', () => {
    const hookRows = ROWS.filter(([, cls]) => cls === 'hook').map(([type]) => type).sort();
    expect(hookRows).toEqual([...EQUAL_ID_HOOK_TYPES].sort());
  });

  it('derives the scope each hook type is known for (a floor: the derivation must not go blind)', async () => {
    const derived: Record<string, string[]> = {};
    for (const type of [
      'AWS::Scheduler::Schedule',
      'AWS::ApiGateway::Stage',
      'AWS::ApiGatewayV2::Stage',
      'AWS::Glue::Table',
    ]) {
      derived[type] = (await scopesOf(type)).scopes;
    }
    expect(derived).toEqual({
      'AWS::Scheduler::Schedule': ['GroupName'],
      'AWS::ApiGateway::Stage': ['RestApiId', 'StageName'],
      'AWS::ApiGatewayV2::Stage': ['ApiId', 'StageName'],
      'AWS::Glue::Table': ['CatalogId', 'DatabaseName', 'Name'],
    });
  });

  it('gives no `name` row a scope outside its id that is not recorded (go-to-k/cdkd#7689)', async () => {
    const nameRows = ROWS.filter(([, cls]) => cls === 'name').map(([type]) => type);
    // A literal, so a reclassification cannot shrink the population unseen.
    expect(nameRows.length).toBeGreaterThanOrEqual(56);
    const unrecorded: string[] = [];
    const stale: string[] = [];
    const unknownMembers: string[] = [];
    const usedOptions = new Set<string>();
    for (const type of nameRows) {
      const { calls, scopes, unmatched } = await scopesOf(type);
      const spellings = ID_SPELLING.get(type) ?? [];
      for (const member of unmatched) {
        if (DELETE_OPTION.has(member)) usedOptions.add(member);
        else if (!spellings.includes(member)) unknownMembers.push(`${type} ${member}`);
      }
      for (const spelling of spellings) {
        if (!unmatched.includes(spelling)) stale.push(`${type} id spelling ${spelling}`);
      }
      if (NO_DELETE_CALL.has(type)) {
        expect({ type, calls: calls.map((c) => c.op) }).toEqual({ type, calls: [] });
        continue;
      }
      expect({ type, resolved: calls.length > 0 }).toEqual({ type, resolved: true });
      const recorded = NOT_A_SCOPE.get(type) ?? {};
      for (const scope of scopes) {
        if (recorded[scope] === undefined) unrecorded.push(`${type} ${scope}`);
      }
      for (const key of Object.keys(recorded)) {
        if (!scopes.includes(key)) stale.push(`${type} ${key}`);
      }
    }
    expect(unrecorded).toEqual([]);
    expect(unknownMembers).toEqual([]);
    expect(stale).toEqual([]);
    expect([...DELETE_OPTION.keys()].filter((m) => !usedOptions.has(m))).toEqual([]);
    for (const type of [...NOT_A_SCOPE.keys(), ...NO_DELETE_CALL.keys(), ...ID_SPELLING.keys()]) {
      expect({ type, row: nameRows.includes(type) }).toEqual({ type, row: true });
    }
  });
});
