/**
 * Codegen + CI critic: what does each SDK provider's CREATE call send for a
 * property the template omits? (issue
 * [#7366](https://github.com/go-to-k/cdkd/issues/7366))
 *
 * THE GAP THIS CLOSES
 * -------------------
 * A template OMITS a property. CloudFormation's create handler sends a value
 * anyway, and an SDK provider that forwards the property as `undefined` either
 * has the create refused or gets a service default that differs from
 * CloudFormation's. Only the CREATE is affected (an update keeps the live
 * value), so an update-path audit cannot find it. Known instances: #1920
 * (Cognito `MfaConfiguration`) and #7365 (ECS Service `DesiredCount`).
 *
 * THE MECHANICAL HALF (GATED)
 * ---------------------------
 * For every type an SDK provider serves (`handledProperties` across
 * `src/provisioning/providers/**`), the provider's create operation(s) are
 * found ({@link createOperationsFor}), and every member the SDK model marks
 * REQUIRED on that operation's input is read off the installed
 * `@aws-sdk/client-<svc>` package's schema (the `<Operation>$` operation
 * schema's input structure: its 7th slot counts the required members, which
 * the serde model lists first). A required member is a SITE when the matching
 * top-level CloudFormation property (case-insensitive name match) is OPTIONAL
 * in `tests/fixtures/cfn-schemas/` (`definitionRequired['#top']`), or when no
 * CloudFormation property matches it at all: CloudFormation fills it, so the
 * provider must too. A member matching a CFn-REQUIRED property is no site (the
 * template always carries it) and is only counted.
 *
 * Every site needs a row in {@link SITE_CLASSIFICATION}:
 *   - `constant`     — the provider sends a constant when the property is absent;
 *   - `derived`      — the provider derives it (a generated physical name, the
 *                      logical id, another property, the deploying account), or
 *                      sends the call only when its source property is present;
 *   - `cfn-required` — CloudFormation requires a value by other means (a
 *                      renamed property it requires, a `oneOf`, a documented
 *                      condition), so a template omitting it does not deploy
 *                      under CloudFormation either;
 *   - `cfn-refuses`  — the provider sends nothing (or refuses before any call),
 *                      and a CloudFormation A/B showed CloudFormation refuses a
 *                      template omitting it too; the note quotes the refusal;
 *   - `cfn-same`     — the provider sends nothing, and a CloudFormation A/B
 *                      showed CloudFormation creates the same resource;
 *   - `unmeasured`   — the provider sends nothing (or refuses before any call)
 *                      and nothing documented says what CloudFormation sends:
 *                      a CloudFormation A/B decides it. The set is frozen by
 *                      `tests/unit/scripts/gen-sdk-create-defaults.test.ts`, so a
 *                      new one is a reviewed decision, not a way to pass the check.
 * A `cfn-refuses` / `cfn-same` row's note dates its measurement as
 * `CloudFormation A/B YYYY-MM-DD`; `--check` fails on one that does not.
 * cfn-verdict: sdk-create-defaults-cfn-refuses (dated in scripts/cfn-verdicts.ts, #8006)
 * Each row names an `evidence` literal that must appear (whitespace-collapsed)
 * in the provider unit's files that SEND the site's operation, so a row whose
 * code is deleted goes stale loudly. A site with no row is UNMAPPED.
 *
 * `--check` FAILS on an UNMAPPED site, on a type whose create operation cannot
 * be found and has no {@link CREATE_OPERATION_OVERRIDES} entry, on an override
 * or extra operation naming an operation the unit no longer sends (or one the
 * automatic rule already finds), on an unnamed create-verb send, on a classification row with no site or stale evidence, on a measured row with no date, and
 * on generated files that differ from what this script writes.
 *
 * THE MEASURED HALF (NOT GATED — A CANDIDATE LIST)
 * ------------------------------------------------
 * A conditionally required member (`desiredCount`: required only for a
 * `REPLICA` service) is OPTIONAL in the SDK model, so the gated half cannot
 * see it. The candidates are listed instead: every SDK-optional input member of
 * a mapped create operation whose matching CloudFormation property is optional
 * and has a CloudFormation-documented default in the pinned
 * `@aws-cdk/aws-service-spec` (a `defaultValue`, or a documentation sentence
 * naming a default). Each needs a CloudFormation A/B deploy; the ones already
 * settled carry their issue in {@link SETTLED_CANDIDATES}.
 *
 * BOUNDS
 * ------
 * - Only TOP-LEVEL members are audited; a required member nested inside a
 *   structure (`ChangeResourceRecordSets.ChangeBatch.Changes`) is not.
 * - The member <-> property match is by name. A renamed property
 *   (`PolicyDocument` -> `Policy`) shows as an unmatched site and is classified
 *   by hand; a same-spelled member that means something else is not detected.
 * - The create operation is found by NAME in the provider unit (the
 *   `<name>-provider.ts` file plus its `<name>/` directory), not by walking
 *   `create()`; an operation the unit sends from another method still counts.
 * - Evidence is a literal's PRESENCE in the sending files, not its use on this
 *   path: a literal a sending file repeats (`Engine: 'docdb'` on the create and
 *   the restore) keeps vouching after one copy is deleted. Pick a literal the
 *   site's own assignment spells (`roleName = generateResourceNameWithFallback(
 *   properties['RoleName']`), never a bare helper name.
 * - Every create path must be named: an automatic or overridden operation,
 *   plus {@link EXTRA_CREATE_OPERATIONS} (a restore, a read replica, a
 *   create-from-backup). `--check` fails on an operation a unit sends with a
 *   {@link CREATE_PATH_VERBS} verb that no mapping names and
 *   {@link NOT_A_CREATE_PATH} does not list. `Put` / `Add` / `Set` operations
 *   are outside that rule (most are configuration follow-ups), so a NEW create
 *   path spelled with one of them is not caught; and a follow-up's own
 *   required members are not audited, since it is sent only when its source
 *   property is present.
 * - The candidate column shows the spec's STRUCTURED `defaultValue` when the
 *   property has one, else `(documented)` when the documentation states a
 *   default in prose. Prose is never parsed for a value: a `(documented)`
 *   cell does NOT move when the default it describes changes, so the
 *   measured half reads the spec sentence for those. A structured default
 *   that holds only under a condition is shown as `(documented)` too
 *   ({@link CONDITIONAL_STRUCTURED_DEFAULTS}). A new SDK member or a changed
 *   structured default moves the table: a dependabot PR bumping the SDK or
 *   `@aws-cdk/aws-service-spec` regenerates it through `gen:all-matrices`, as
 *   it does `gen-getatt-attributes`'s.
 * - The classification is about the PROVIDER's code; whether the value it
 *   sends equals CloudFormation's is the reviewer's reading, recorded in the
 *   row's note.
 *
 *   node --experimental-strip-types scripts/gen-sdk-create-defaults.ts          # regenerate
 *   node --experimental-strip-types scripts/gen-sdk-create-defaults.ts --check  # critic
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectSendSites, unitFiles } from './gen-async-operation-waits.ts';
import { loadSpec } from './gen-getatt-attributes.ts';
import { parseProviderSource } from './gen-property-coverage.ts';
import { escapeCell } from './markdown-table.ts';

const __filename = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(__filename), '..');
const PROVIDERS_DIR = resolve(repoRoot, 'src/provisioning/providers');
const FIXTURE_DIR = resolve(repoRoot, 'tests/fixtures/cfn-schemas');
const OUT_JSON = resolve(repoRoot, 'docs/_generated/sdk-create-defaults.json');
const OUT_MD = resolve(repoRoot, 'docs/_generated/sdk-create-defaults.md');

const rel = (p: string): string => relative(repoRoot, p).split(sep).join('/');

/**
 * The verbs a create operation starts with. The automatic rule takes an
 * operation the unit sends named `<Verb><Resource>`, `<Verb><Resource>s` or
 * `<Verb><Resource>es`, where `<Resource>` is the type's last segment.
 */
export const CREATE_VERBS: readonly string[] = [
  'Create',
  'Put',
  'Run',
  'Register',
  'Add',
  'Allocate',
  'Request',
  'Import',
  'Publish',
];

export type CreateOperationOverride =
  | { readonly operations: readonly string[]; readonly reason: string }
  | { readonly none: string };

/**
 * Types whose create operation the automatic rule does not find (or finds
 * wrongly). `operations` names the operation(s) the provider's create sends;
 * `none` says why there is no SDK create call to audit.
 */
export const CREATE_OPERATION_OVERRIDES: ReadonlyMap<string, CreateOperationOverride> = new Map<
  string,
  CreateOperationOverride
>([
  ['AWS::ApiGateway::Account', { operations: ['UpdateAccount'], reason: 'a per-region singleton: create is an update' }],
  ['AWS::AppSync::GraphQLApi', { operations: ['CreateGraphqlApi'], reason: 'SDK spells Graphql' }],
  ['AWS::AppSync::GraphQLSchema', { operations: ['StartSchemaCreation'], reason: 'schema creation is a start' }],
  ['AWS::BedrockAgentCore::Browser', { none: 'adopts the account default browser; no create call' }],
  ['AWS::BedrockAgentCore::CodeInterpreter', { none: 'adopts the account default code interpreter; no create call' }],
  ['AWS::BedrockAgentCore::Runtime', { operations: ['CreateAgentRuntime'], reason: 'SDK prefixes Agent' }],
  ['AWS::CloudFormation::Stack', { none: 'a nested stack is deployed by cdkd itself, not by one SDK call' }],
  ['AWS::CloudFormation::WaitCondition', { none: 'resolved in-process; no AWS call' }],
  ['AWS::CloudFormation::WaitConditionHandle', { none: 'resolved in-process; no AWS call' }],
  ['AWS::CloudWatch::Alarm', { operations: ['PutMetricAlarm'], reason: 'SDK names the metric alarm' }],
  ['AWS::DynamoDB::GlobalTable', { operations: ['CreateTable'], reason: 'a global table is a table with replicas' }],
  ['AWS::EC2::EIP', { operations: ['AllocateAddress'], reason: 'SDK names it an address' }],
  ['AWS::EC2::SecurityGroupIngress', { operations: ['AuthorizeSecurityGroupIngress'], reason: 'an ingress rule is an authorize' }],
  ['AWS::EC2::SubnetNetworkAclAssociation', { operations: ['ReplaceNetworkAclAssociation'], reason: 'association is a replace' }],
  ['AWS::EC2::SubnetRouteTableAssociation', { operations: ['AssociateRouteTable'], reason: 'association verb' }],
  ['AWS::EC2::VPC', { operations: ['CreateVpc'], reason: 'SDK spells Vpc' }],
  ['AWS::EC2::VPCEndpoint', { operations: ['CreateVpcEndpoint'], reason: 'SDK spells Vpc' }],
  ['AWS::EC2::VPCGatewayAttachment', { operations: ['AttachInternetGateway', 'AttachVpnGateway'], reason: 'one attach per gateway kind' }],
  ['AWS::EC2::VPNGatewayRoutePropagation', { operations: ['EnableVgwRoutePropagation'], reason: 'propagation is an enable' }],
  ['AWS::ElastiCache::SubnetGroup', { operations: ['CreateCacheSubnetGroup'], reason: 'SDK prefixes Cache' }],
  ['AWS::EMR::Cluster', { operations: ['RunJobFlow'], reason: 'SDK names a cluster a job flow' }],
  ['AWS::EMR::InstanceFleetConfig', { operations: ['AddInstanceFleet'], reason: 'SDK drops Config' }],
  ['AWS::EMR::InstanceGroupConfig', { operations: ['AddInstanceGroups'], reason: 'SDK drops Config' }],
  ['AWS::IAM::ManagedPolicy', { operations: ['CreatePolicy'], reason: 'SDK drops Managed' }],
  ['AWS::IAM::Policy', { operations: ['PutGroupPolicy', 'PutRolePolicy', 'PutUserPolicy'], reason: 'one inline put per principal kind' }],
  ['AWS::IAM::UserToGroupAddition', { operations: ['AddUserToGroup'], reason: 'one add per user' }],
  ['AWS::Lambda::EventInvokeConfig', { operations: ['PutFunctionEventInvokeConfig'], reason: 'SDK prefixes Function' }],
  ['AWS::Lambda::Url', { operations: ['CreateFunctionUrlConfig'], reason: 'SDK names a function URL config' }],
  ['AWS::RDS::DBProxyTargetGroup', { operations: ['RegisterDBProxyTargets'], reason: 'the default group exists; create registers targets' }],
  ['AWS::Route53::RecordSet', { operations: ['ChangeResourceRecordSets'], reason: 'a record set is a change batch' }],
  ['AWS::Route53::RecordSetGroup', { operations: ['ChangeResourceRecordSets'], reason: 'a record set is a change batch' }],
  ['AWS::S3Express::DirectoryBucket', { operations: ['CreateBucket'], reason: 'SDK names it a bucket' }],
  ['AWS::SNS::Subscription', { operations: ['Subscribe'], reason: 'SDK verb only' }],
  ['AWS::SNS::TopicPolicy', { operations: ['SetTopicAttributes'], reason: 'the policy is a topic attribute' }],
  ['AWS::SQS::QueuePolicy', { operations: ['SetQueueAttributes'], reason: 'the policy is a queue attribute' }],
]);

/**
 * Create paths a type has BESIDES its automatic or overridden operation: a
 * restore, a read replica, a create-from-backup, a create-with-tags. Each is
 * audited like the main create.
 */
export const EXTRA_CREATE_OPERATIONS: ReadonlyMap<string, { readonly operations: readonly string[]; readonly reason: string }> = new Map([
  ['AWS::CloudFront::Distribution', { operations: ['CreateDistributionWithTags'], reason: 'the create when Tags are declared' }],
  ['AWS::DocDB::DBCluster', { operations: ['RestoreDBClusterFromSnapshot', 'RestoreDBClusterToPointInTime'], reason: 'SnapshotIdentifier / RestoreType' }],
  ['AWS::FSx::FileSystem', { operations: ['CreateFileSystemFromBackup'], reason: 'BackupId' }],
  ['AWS::Neptune::DBCluster', { operations: ['RestoreDBClusterFromSnapshot', 'RestoreDBClusterToPointInTime'], reason: 'SnapshotIdentifier / RestoreType' }],
  ['AWS::RDS::DBCluster', { operations: ['RestoreDBClusterFromSnapshot', 'RestoreDBClusterToPointInTime'], reason: 'SnapshotIdentifier / RestoreType' }],
  [
    'AWS::RDS::DBInstance',
    {
      operations: ['CreateDBInstanceReadReplica', 'RestoreDBInstanceFromDBSnapshot', 'RestoreDBInstanceToPointInTime'],
      reason: 'SourceDBInstanceIdentifier / DBSnapshotIdentifier / RestoreTime',
    },
  ],
]);

/**
 * The verbs that START a resource. Every operation a provider unit sends with
 * one of them must be named by a mapping of that unit (automatic, override or
 * {@link EXTRA_CREATE_OPERATIONS}) or listed in {@link NOT_A_CREATE_PATH}, so a
 * new create path cannot go unaudited. `Put` / `Add` / `Set` are left out: most
 * of those are configuration follow-ups.
 */
export const CREATE_PATH_VERBS = /^(Create|Run|Register|Allocate|Request|Import|Publish|Restore|Copy|Clone|Subscribe)/;

/**
 * Operations a provider sends with a {@link CREATE_PATH_VERBS} verb that do not
 * create the resource itself: a follow-up the create sends only when its own
 * source property is present, or an update-path call. Keyed `<unit> <Operation>`,
 * so an exemption covers that one unit: another unit sending the same
 * operation as its own create is still flagged.
 */
export const NOT_A_CREATE_PATH: ReadonlyMap<string, string> = new Map([
  ['src/provisioning/providers/ec2-provider.ts CreateAssociation', 'EC2 instance SsmAssociations follow-up'],
  ['src/provisioning/providers/s3-bucket-provider.ts CreateBucketMetadataConfiguration', 'S3 MetadataConfiguration follow-up'],
  ['src/provisioning/providers/codecommit-repository-provider.ts CreateCommit', 'CodeCommit Code follow-up'],
  ['src/provisioning/providers/iam-user-group-provider.ts CreateLoginProfile', 'IAM user LoginProfile follow-up'],
  ['src/provisioning/providers/budgets-budget-provider.ts CreateNotification', 'Budgets NotificationsWithSubscribers follow-up'],
  ['src/provisioning/providers/asg-provider.ts CreateOrUpdateTags', 'Auto Scaling tag follow-up'],
  ['src/provisioning/providers/iam-managed-policy-provider.ts CreatePolicyVersion', 'IAM managed policy update path'],
  ['src/provisioning/providers/route53-provider.ts CreateQueryLoggingConfig', 'Route 53 QueryLoggingConfig follow-up'],
  ['src/provisioning/providers/budgets-budget-provider.ts CreateSubscriber', 'Budgets subscriber follow-up'],
  ['src/provisioning/providers/ec2-provider.ts CreateTags', 'EC2 tag follow-up'],
  ['src/provisioning/providers/ec2-vpc-endpoint-provider.ts CreateTags', 'EC2 tag follow-up'],
  ['src/provisioning/providers/codebuild-provider.ts CreateWebhook', 'CodeBuild Triggers follow-up'],
  ['src/provisioning/providers/lambda-function-provider.ts PublishVersion', 'Lambda version follow-up'],
  ['src/provisioning/providers/dynamodb-globaltable-provider.ts RegisterScalableTarget', 'DynamoDB global table auto scaling follow-up'],
  ['src/provisioning/providers/elbv2-provider.ts RegisterTargets', 'ELBv2 target group Targets follow-up'],
  ['src/provisioning/providers/sns-topic-provider.ts Subscribe', 'SNS topic Subscription follow-up (AWS::SNS::Subscription maps it as its own create)'],
]);

export type SiteKind = 'constant' | 'derived' | 'cfn-required' | 'cfn-refuses' | 'cfn-same' | 'unmeasured';

/** The kinds a CloudFormation A/B settled: their note must carry its date. */
export const MEASURED_KINDS: ReadonlySet<SiteKind> = new Set<SiteKind>(['cfn-refuses', 'cfn-same']);
/** The phrase a measured note dates its A/B with (`CloudFormation A/B 2026-11-30`). */
const MEASURED_DATE = /\bCloudFormation A\/B 20\d\d-\d\d-\d\d\b/;

export interface SiteClassification {
  readonly kind: SiteKind;
  /** A literal the provider unit's source must contain (whitespace-collapsed). */
  readonly evidence: string;
  readonly note: string;
}

/**
 * One row per site, keyed `<Type> <Operation>.<member>`. A site with no row is
 * UNMAPPED and fails `--check`.
 */
export const SITE_CLASSIFICATION: ReadonlyMap<string, SiteClassification> = new Map<
  string,
  SiteClassification
>([
  [
    'AWS::CloudFront::Distribution CreateDistributionWithTags.DistributionConfigWithTags',
    { kind: 'derived', evidence: 'DistributionConfigWithTags: { DistributionConfig: sdkConfig', note: 'wraps the CFn-required DistributionConfig and the declared Tags' },
  ],
  [
    'AWS::DocDB::DBCluster RestoreDBClusterFromSnapshot.DBClusterIdentifier',
    { kind: 'derived', evidence: 'const sharedInput = { DBClusterIdentifier: dbClusterIdentifier,', note: 'the create\'s generated name when the template names none' },
  ],
  [
    'AWS::DocDB::DBCluster RestoreDBClusterFromSnapshot.Engine',
    { kind: 'constant', evidence: 'Engine: \'docdb\'', note: 'the only engine of the type' },
  ],
  [
    'AWS::DocDB::DBCluster RestoreDBClusterFromSnapshot.SnapshotIdentifier',
    { kind: 'derived', evidence: 'SnapshotIdentifier: restore.snapshotIdentifier', note: 'the path runs only when SnapshotIdentifier is set' },
  ],
  [
    'AWS::DocDB::DBCluster RestoreDBClusterToPointInTime.DBClusterIdentifier',
    { kind: 'derived', evidence: 'const sharedInput = { DBClusterIdentifier: dbClusterIdentifier,', note: 'the create\'s generated name when the template names none' },
  ],
  [
    'AWS::DocDB::DBCluster RestoreDBClusterToPointInTime.SourceDBClusterIdentifier',
    { kind: 'derived', evidence: 'SourceDBClusterIdentifier: restore.sourceDBClusterIdentifier', note: 'the path runs only when SourceDBClusterIdentifier is set' },
  ],
  [
    'AWS::GameLift::GameServerGroup CreateGameServerGroup.LaunchTemplate',
    { kind: 'cfn-refuses', evidence: 'LaunchTemplate is required (CloudFormation refuses a group without one)', note: 'refused before any call; CloudFormation refuses the omission too: "Cannot invoke \"software.amazon.gamelift.gameservergroup.LaunchTemplate.getLaunchTemplateId()\" because \"launchTemplate\" is null" (HandlerErrorCode: InternalFailure; CloudFormation A/B 2026-12-02, us-east-1, #7549)' },
  ],
  [
    'AWS::GameLift::GameServerGroup CreateGameServerGroup.MaxSize',
    { kind: 'constant', evidence: 'const DEFAULT_MAX_SIZE = 1;', note: '1, what CloudFormation creates the group with when MaxSize is omitted: its Auto Scaling group read MaxSize 1 (CloudFormation A/B 2026-12-02, us-east-1, #7549)' },
  ],
  [
    'AWS::GameLift::GameServerGroup CreateGameServerGroup.MinSize',
    { kind: 'constant', evidence: 'const DEFAULT_MIN_SIZE = 0;', note: '0, what CloudFormation creates the group with when MinSize is omitted: its Auto Scaling group read MinSize 0 (CloudFormation A/B 2026-12-02, us-east-1, #7549)' },
  ],
  [
    'AWS::FSx::FileSystem CreateFileSystemFromBackup.BackupId',
    { kind: 'derived', evidence: 'BackupId: backupId', note: 'the path runs only when BackupId is set' },
  ],
  [
    'AWS::Neptune::DBCluster RestoreDBClusterFromSnapshot.DBClusterIdentifier',
    { kind: 'derived', evidence: 'const restoreInput = { ...sharedInput,', note: 'the create\'s generated name when the template names none' },
  ],
  [
    'AWS::Neptune::DBCluster RestoreDBClusterFromSnapshot.Engine',
    { kind: 'constant', evidence: 'Engine: \'neptune\'', note: 'the only engine of the type' },
  ],
  [
    'AWS::Neptune::DBCluster RestoreDBClusterFromSnapshot.SnapshotIdentifier',
    { kind: 'derived', evidence: 'SnapshotIdentifier: restore.snapshotIdentifier', note: 'the path runs only when SnapshotIdentifier is set' },
  ],
  [
    'AWS::Neptune::DBCluster RestoreDBClusterToPointInTime.DBClusterIdentifier',
    { kind: 'derived', evidence: 'const restoreInput = { ...sharedInput,', note: 'the create\'s generated name when the template names none' },
  ],
  [
    'AWS::Neptune::DBCluster RestoreDBClusterToPointInTime.SourceDBClusterIdentifier',
    { kind: 'derived', evidence: 'SourceDBClusterIdentifier: restore.sourceDBClusterIdentifier', note: 'the path runs only when SourceDBClusterIdentifier is set' },
  ],
  [
    'AWS::RDS::DBCluster RestoreDBClusterFromSnapshot.DBClusterIdentifier',
    { kind: 'derived', evidence: 'DBClusterIdentifier: dbClusterIdentifier, SnapshotIdentifier: restore.snapshotIdentifier,', note: 'the create\'s generated name when the template names none' },
  ],
  [
    'AWS::RDS::DBCluster RestoreDBClusterFromSnapshot.Engine',
    { kind: 'cfn-refuses', evidence: 'Engine: string(\'Engine\'),', note: 'CloudFormation refuses a snapshot restore without Engine too: "Invalid DB engine" (CloudFormation A/B 2026-11-30, us-east-1)' },
  ],
  [
    'AWS::RDS::DBCluster RestoreDBClusterFromSnapshot.SnapshotIdentifier',
    { kind: 'derived', evidence: 'SnapshotIdentifier: restore.snapshotIdentifier', note: 'the path runs only when SnapshotIdentifier is set' },
  ],
  [
    'AWS::RDS::DBCluster RestoreDBClusterToPointInTime.DBClusterIdentifier',
    { kind: 'derived', evidence: 'pointInTimeRestoreInput( properties, restore, dbClusterIdentifier,', note: 'the create\'s generated name when the template names none' },
  ],
  [
    'AWS::RDS::DBInstance CreateDBInstanceReadReplica.DBInstanceIdentifier',
    { kind: 'derived', evidence: 'identifier: dbInstanceIdentifier, source: replicaSource,', note: 'the create\'s generated name when the template names none' },
  ],
  [
    'AWS::RDS::DBInstance RestoreDBInstanceFromDBSnapshot.DBInstanceIdentifier',
    { kind: 'derived', evidence: 'identifier: dbInstanceIdentifier, restore: snapshotRestore,', note: 'the create\'s generated name when the template names none' },
  ],
  [
    'AWS::RDS::DBInstance RestoreDBInstanceToPointInTime.TargetDBInstanceIdentifier',
    { kind: 'derived', evidence: 'identifier: dbInstanceIdentifier, restore: pointInTime,', note: 'the create\'s generated name when the template names none' },
  ],
  [
    'AWS::ApiGateway::Method PutMethod.authorizationType',
    { kind: 'constant', evidence: 'properties[\'AuthorizationType\'], \'NONE\'', note: 'NONE, CloudFormation\'s documented default' },
  ],
  [
    'AWS::ApiGateway::RestApi CreateRestApi.name',
    { kind: 'cfn-required', evidence: 'typeof properties[\'Name\'] === \'string\' ? properties[\'Name\'] : undefined', note: 'CFn: a name is required unless the API is based on an OpenAPI Body / BodyS3Location (ImportRestApi then)' },
  ],
  [
    'AWS::ApiGateway::RestApi ImportRestApi.body',
    { kind: 'derived', evidence: 'resolveRestApiBody.call(', note: 'sent only when Body / BodyS3Location is set' },
  ],
  [
    'AWS::ApiGateway::RestApi PutRestApi.body',
    { kind: 'derived', evidence: 'resolveRestApiBody.call(', note: 'sent only when Body / BodyS3Location is set' },
  ],
  [
    'AWS::ApiGateway::RestApi PutRestApi.restApiId',
    { kind: 'derived', evidence: 'restApiId: physicalId', note: 'the API\'s own id' },
  ],
  [
    'AWS::ApiGateway::Stage CreateStage.deploymentId',
    { kind: 'cfn-refuses', evidence: 'RestApiId and DeploymentId are required for API Gateway Stage', note: 'refused before any call; CloudFormation refuses the omission too: "DeploymentId cannot be empty" (CloudFormation A/B 2026-11-30, us-east-1)' },
  ],
  [
    'AWS::ApiGateway::Stage CreateStage.stageName',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::ApiGateway::Stage\', logicalId)', note: 'a generated physical name when the template names none (#7366: CloudFormation generates one, CloudFormation A/B 2026-11-30, us-east-1)' },
  ],
  [
    'AWS::ApiGatewayV2::Api CreateApi.Name',
    { kind: 'cfn-required', evidence: 'Name and ProtocolType are required for API Gateway V2 Api', note: 'CFn: required unless Body / BodyS3Location, which route the API through Cloud Control' },
  ],
  [
    'AWS::ApiGatewayV2::Api CreateApi.ProtocolType',
    { kind: 'cfn-required', evidence: 'Name and ProtocolType are required for API Gateway V2 Api', note: 'CFn: required unless Body / BodyS3Location, which route the API through Cloud Control' },
  ],
  [
    'AWS::ApiGatewayV2::Authorizer CreateAuthorizer.IdentitySource',
    { kind: 'cfn-same', evidence: 'IdentitySource: (properties[\'IdentitySource\'] as string | string[] | undefined)', note: 'cdkd sends none, and CloudFormation also creates the authorizer with IdentitySource null, for an HTTP and a WEBSOCKET API (CloudFormation A/B 2026-11-30, us-east-1)' },
  ],
  [
    'AWS::AppSync::GraphQLSchema StartSchemaCreation.definition',
    { kind: 'cfn-refuses', evidence: 'definitionS3Location !== undefined', note: 'with neither Definition nor DefinitionS3Location cdkd starts no schema creation; CloudFormation refuses it: "Both the Definition and the DefinitionS3Location cannot be null." (CloudFormation A/B 2026-11-30, us-east-1)' },
  ],
  [
    'AWS::AutoScaling::AutoScalingGroup CreateAutoScalingGroup.AutoScalingGroupName',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::AutoScaling::AutoScalingGroup\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::Budgets::Budget CreateBudget.AccountId',
    { kind: 'derived', evidence: 'await this.resolveAccountId()', note: 'the deploying account' },
  ],
  [
    'AWS::CloudTrail::Trail CreateTrail.Name',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::CloudTrail::Trail\', logicalId', note: 'a generated physical name when the template names none (CFn TrailName)' },
  ],
  [
    'AWS::CloudWatch::Alarm PutMetricAlarm.AlarmName',
    { kind: 'derived', evidence: 'this.generatedCreateName(resourceType, logicalId, properties)', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::CodeBuild::Project CreateProject.name',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::CodeBuild::Project\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::Cognito::UserPool CreateUserPool.PoolName',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::Cognito::UserPool\', logicalId', note: 'a generated physical name when the template names none (CFn UserPoolName)' },
  ],
  [
    'AWS::Connect::Instance CreateInstance.InboundCallsEnabled',
    { kind: 'derived', evidence: 'InboundCallsEnabled: attributes.get(\'InboundCalls\') === true', note: 'from the CFn-required Attributes.InboundCalls' },
  ],
  [
    'AWS::Connect::Instance CreateInstance.OutboundCallsEnabled',
    { kind: 'derived', evidence: 'OutboundCallsEnabled: attributes.get(\'OutboundCalls\') === true', note: 'from the CFn-required Attributes.OutboundCalls' },
  ],
  [
    'AWS::DLM::LifecyclePolicy CreateLifecyclePolicy.Description',
    { kind: 'cfn-refuses', evidence: '...this.toSdkFields(properties)', note: 'sent only when present; CloudFormation refuses a DefaultPolicy VOLUME policy omitting it: "The following required parameter(s) are missing: {Description}" (Service: Dlm, Status Code: 400, HandlerErrorCode: InvalidRequest; each omission tested separately, CloudFormation A/B 2026-11-30, us-east-1)' },
  ],
  [
    'AWS::DLM::LifecyclePolicy CreateLifecyclePolicy.ExecutionRoleArn',
    { kind: 'cfn-refuses', evidence: '...this.toSdkFields(properties)', note: 'sent only when present; CloudFormation refuses a DefaultPolicy VOLUME policy omitting it: "The following required parameter(s) are missing: {ExecutionRoleArn}" (Service: Dlm, Status Code: 400, HandlerErrorCode: InvalidRequest; each omission tested separately, CloudFormation A/B 2026-11-30, us-east-1)' },
  ],
  [
    'AWS::DLM::LifecyclePolicy CreateLifecyclePolicy.State',
    { kind: 'cfn-refuses', evidence: '...this.toSdkFields(properties)', note: 'sent only when present; CloudFormation refuses a DefaultPolicy VOLUME policy omitting it: "The following required parameter(s) are missing: {State}" (Service: Dlm, Status Code: 400, HandlerErrorCode: InvalidRequest; each omission tested separately, CloudFormation A/B 2026-11-30, us-east-1)' },
  ],
  [
    'AWS::DocDB::DBCluster CreateDBCluster.DBClusterIdentifier',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::DocDB::DBCluster\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::DocDB::DBCluster CreateDBCluster.Engine',
    { kind: 'constant', evidence: 'Engine: \'docdb\'', note: 'the only engine of the type' },
  ],
  [
    'AWS::DocDB::DBInstance CreateDBInstance.DBInstanceIdentifier',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::DocDB::DBInstance\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::DocDB::DBInstance CreateDBInstance.Engine',
    { kind: 'constant', evidence: 'Engine: \'docdb\'', note: 'the only engine of the type' },
  ],
  [
    'AWS::DocDB::DBSubnetGroup CreateDBSubnetGroup.DBSubnetGroupName',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::DocDB::DBSubnetGroup\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::DynamoDB::GlobalTable CreateTable.TableName',
    { kind: 'derived', evidence: 'createRequestPlan.call(', note: 'a generated physical name when the template names none (`generatedNameFor`, computed in the call-free pre-flight `dynamodb-globaltable/create-preflight.ts`, go-to-k/cdkd#7627); the request carrying it (`TableName: tableName`) is built by `createRequestPlan` in `dynamodb-globaltable/create-request.ts` (go-to-k/cdkd#7632)' },
  ],
  [
    'AWS::DynamoDB::Table CreateTable.TableName',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::DynamoDB::Table\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::EC2::Instance RunInstances.MaxCount',
    { kind: 'constant', evidence: 'MaxCount: 1', note: 'one instance per resource' },
  ],
  [
    'AWS::EC2::Instance RunInstances.MinCount',
    { kind: 'constant', evidence: 'MinCount: 1', note: 'one instance per resource' },
  ],
  [
    'AWS::EC2::NetworkAclEntry CreateNetworkAclEntry.Egress',
    { kind: 'constant', evidence: 'coerceCfnBoolean(properties[\'Egress\']) ?? false', note: 'false, CloudFormation\'s documented default' },
  ],
  [
    'AWS::EC2::SecurityGroup CreateSecurityGroup.Description',
    { kind: 'cfn-required', evidence: 'GroupDescription is required for SecurityGroup', note: 'from the CFn-required GroupDescription' },
  ],
  [
    'AWS::EC2::SecurityGroup CreateSecurityGroup.GroupName',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::EC2::SecurityGroup\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::EC2::SubnetNetworkAclAssociation ReplaceNetworkAclAssociation.AssociationId',
    { kind: 'derived', evidence: 'currentAssociationId = assoc.NetworkAclAssociationId', note: 'the subnet\'s current association, read from EC2' },
  ],
  [
    'AWS::EC2::VPCGatewayAttachment AttachInternetGateway.InternetGatewayId',
    { kind: 'cfn-required', evidence: 'exactly one of InternetGatewayId / VpnGatewayId are required', note: 'CFn requires one of the two gateways' },
  ],
  [
    'AWS::EC2::VPCGatewayAttachment AttachVpnGateway.VpnGatewayId',
    { kind: 'cfn-required', evidence: 'exactly one of InternetGatewayId / VpnGatewayId are required', note: 'CFn requires one of the two gateways' },
  ],
  [
    'AWS::EC2::VPNGatewayRoutePropagation EnableVgwRoutePropagation.GatewayId',
    { kind: 'cfn-required', evidence: 'properties[\'VpnGatewayId\']', note: 'from the CFn-required VpnGatewayId' },
  ],
  [
    'AWS::EC2::VPNGatewayRoutePropagation EnableVgwRoutePropagation.RouteTableId',
    { kind: 'cfn-required', evidence: 'readRouteTableIds(properties[\'RouteTableIds\'])', note: 'one call per entry of the CFn-required RouteTableIds' },
  ],
  [
    'AWS::ECR::Repository CreateRepository.repositoryName',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::ECR::Repository\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::ECS::Service CreateService.serviceName',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::ECS::Service\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::ECS::TaskDefinition RegisterTaskDefinition.containerDefinitions',
    { kind: 'cfn-refuses', evidence: 'containerDefinitions: this.convertContainerDefinitions(', note: 'the converter returns undefined for an absent list, so cdkd sends none; CloudFormation refuses it: "Container list cannot be empty" (CloudFormation A/B 2026-11-30, us-east-1)' },
  ],
  [
    'AWS::ECS::TaskDefinition RegisterTaskDefinition.family',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::ECS::TaskDefinition\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::ElastiCache::CacheCluster CreateCacheCluster.CacheClusterId',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::ElastiCache::CacheCluster\', logicalId', note: 'a generated physical name when the template names none (CFn ClusterName)' },
  ],
  [
    'AWS::ElastiCache::SubnetGroup CreateCacheSubnetGroup.CacheSubnetGroupDescription',
    { kind: 'cfn-required', evidence: '(properties[\'Description\'] as string | undefined)', note: 'from the CFn-required Description' },
  ],
  [
    'AWS::ElastiCache::SubnetGroup CreateCacheSubnetGroup.CacheSubnetGroupName',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::ElastiCache::SubnetGroup\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::ElasticLoadBalancingV2::LoadBalancer CreateLoadBalancer.Name',
    { kind: 'derived', evidence: 'sentElbv2Name(properties, logicalId)', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::ElasticLoadBalancingV2::TargetGroup CreateTargetGroup.Name',
    { kind: 'derived', evidence: 'sentElbv2Name(properties, logicalId)', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::EMR::InstanceFleetConfig AddInstanceFleet.InstanceFleet',
    { kind: 'derived', evidence: 'this.toInstanceFleetConfig(properties)', note: 'built from the CFn-required InstanceFleetType and its siblings' },
  ],
  [
    'AWS::EMR::InstanceGroupConfig AddInstanceGroups.InstanceGroups',
    { kind: 'derived', evidence: 'InstanceGroups: [group]', note: 'built from the CFn-required InstanceRole, InstanceType, InstanceCount' },
  ],
  [
    'AWS::Events::Archive CreateArchive.ArchiveName',
    { kind: 'derived', evidence: 'ArchiveName: name, EventSourceArn: sourceArn', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::Events::Archive CreateArchive.EventSourceArn',
    { kind: 'cfn-required', evidence: 'ArchiveName: name, EventSourceArn: sourceArn', note: 'from the CFn-required SourceArn' },
  ],
  [
    'AWS::Events::Rule PutRule.Name',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::Events::Rule\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::Glue::Crawler CreateCrawler.Name',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::Glue::Crawler\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::Glue::Job CreateJob.Name',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::Glue::Job\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::Glue::Trigger CreateTrigger.Name',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::Glue::Trigger\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::Glue::Workflow CreateWorkflow.Name',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::Glue::Workflow\', logicalId', note: 'a generated physical name when the template names none (#7366: refused before)' },
  ],
  [
    'AWS::IAM::Group CreateGroup.GroupName',
    { kind: 'derived', evidence: "groupName = generateResourceNameWithFallback( properties['GroupName']", note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::IAM::InstanceProfile CreateInstanceProfile.InstanceProfileName',
    { kind: 'derived', evidence: "instanceProfileName = generateResourceNameWithFallback( properties['InstanceProfileName']", note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::IAM::ManagedPolicy CreatePolicy.PolicyName',
    { kind: 'derived', evidence: "policyName = generateResourceNameWithFallback( properties['ManagedPolicyName']", note: 'a generated physical name when the template names none (CFn ManagedPolicyName)' },
  ],
  [
    'AWS::IAM::Policy PutGroupPolicy.GroupName',
    { kind: 'derived', evidence: 'for (const groupName of groups)', note: 'one call per Groups entry, none without' },
  ],
  [
    'AWS::IAM::Policy PutRolePolicy.RoleName',
    { kind: 'derived', evidence: 'for (const roleName of roles)', note: 'one call per Roles entry, none without' },
  ],
  [
    'AWS::IAM::Policy PutUserPolicy.UserName',
    { kind: 'derived', evidence: 'for (const userName of users)', note: 'one call per Users entry, none without' },
  ],
  [
    'AWS::IAM::Role CreateRole.RoleName',
    { kind: 'derived', evidence: "roleName = generateResourceNameWithFallback( properties['RoleName']", note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::IAM::User CreateUser.UserName',
    { kind: 'derived', evidence: "userName = generateResourceNameWithFallback( properties['UserName']", note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::IAM::UserToGroupAddition AddUserToGroup.UserName',
    { kind: 'cfn-required', evidence: 'for (const userName of users)', note: 'one call per entry of the CFn-required Users' },
  ],
  [
    'AWS::Kinesis::Stream CreateStream.StreamName',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::Kinesis::Stream\', logicalId', note: 'a generated physical name when the template names none (CFn Name)' },
  ],
  [
    'AWS::KinesisFirehose::DeliveryStream CreateDeliveryStream.DeliveryStreamName',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::KinesisFirehose::DeliveryStream\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::Lambda::Function CreateFunction.FunctionName',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::Lambda::Function\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::Lambda::LayerVersion PublishLayerVersion.LayerName',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::Lambda::LayerVersion\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::Lambda::NetworkConnector CreateNetworkConnector.Name',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::Lambda::NetworkConnector\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::Lambda::Permission AddPermission.StatementId',
    { kind: 'derived', evidence: 'permissionStatementId(logicalId)', note: 'from the logical id' },
  ],
  [
    'AWS::Lambda::Url CreateFunctionUrlConfig.FunctionName',
    { kind: 'cfn-required', evidence: 'FunctionName: targetFunctionArn', note: 'from the CFn-required TargetFunctionArn' },
  ],
  [
    'AWS::Logs::DeliverySource PutDeliverySource.logType',
    { kind: 'cfn-refuses', evidence: 'reader.requiredString(\'LogType\')', note: 'refused before any call; CloudFormation refuses it too: "... must not be null" (CloudFormation A/B 2026-11-30, us-east-1)' },
  ],
  [
    'AWS::Logs::DeliverySource PutDeliverySource.resourceArn',
    { kind: 'cfn-refuses', evidence: 'reader.requiredString(\'ResourceArn\')', note: 'refused before any call; CloudFormation refuses it too: "... must not be null" (CloudFormation A/B 2026-11-30, us-east-1)' },
  ],
  [
    'AWS::Logs::LogGroup CreateLogGroup.logGroupName',
    { kind: 'derived', evidence: 'this.generatedCreateName(resourceType, logicalId, properties)', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::Neptune::DBCluster CreateDBCluster.DBClusterIdentifier',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::Neptune::DBCluster\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::Neptune::DBCluster CreateDBCluster.Engine',
    { kind: 'constant', evidence: 'Engine: \'neptune\'', note: 'the only engine of the type' },
  ],
  [
    'AWS::Neptune::DBInstance CreateDBInstance.DBClusterIdentifier',
    { kind: 'cfn-refuses', evidence: 'DBClusterIdentifier: properties[\'DBClusterIdentifier\'] as string', note: 'cdkd sends none; the Neptune API refuses a cluster-less instance on both routes: CloudFormation\'s create failed with "Invalid master password (Service: Neptune, Status Code: 400, HandlerErrorCode: InvalidRequest)" and created nothing (CloudFormation A/B 2026-12-01, us-east-1)' },
  ],
  [
    'AWS::Neptune::DBInstance CreateDBInstance.DBInstanceIdentifier',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::Neptune::DBInstance\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::Neptune::DBInstance CreateDBInstance.Engine',
    { kind: 'constant', evidence: 'Engine: \'neptune\'', note: 'the only engine of the type' },
  ],
  [
    'AWS::Neptune::DBSubnetGroup CreateDBSubnetGroup.DBSubnetGroupName',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::Neptune::DBSubnetGroup\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::Pipes::Pipe CreatePipe.Name',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::Pipes::Pipe\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::RDS::DBCluster CreateDBCluster.DBClusterIdentifier',
    { kind: 'derived', evidence: 'DBClusterIdentifier: dbClusterIdentifier', note: 'a generated physical name when the template names none (`generatedNameFor`, computed in the call-free pre-flight `rds/cluster-create-preflight.ts`, go-to-k/cdkd#7627)' },
  ],
  [
    'AWS::RDS::DBCluster CreateDBCluster.Engine',
    { kind: 'cfn-refuses', evidence: 'Engine: properties[\'Engine\'] as string,', note: 'cdkd sends none outside a restore; CloudFormation refuses it: "Value null at \'engine\' ... must not be null" (CloudFormation A/B 2026-11-30, us-east-1)' },
  ],
  [
    'AWS::RDS::DBInstance CreateDBInstance.DBInstanceClass',
    { kind: 'cfn-refuses', evidence: 'DBInstanceClass: properties[\'DBInstanceClass\'] as string,', note: 'cdkd sends none outside a restore; CloudFormation refuses it: "Invalid DB Instance class: null" (CloudFormation A/B 2026-11-30, us-east-1)' },
  ],
  [
    'AWS::RDS::DBInstance CreateDBInstance.DBInstanceIdentifier',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::RDS::DBInstance\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::RDS::DBInstance CreateDBInstance.Engine',
    { kind: 'cfn-required', evidence: 'Engine: properties[\'Engine\'] as string,', note: 'CFn: "This property is required when creating a DB instance"' },
  ],
  [
    'AWS::RDS::DBSubnetGroup CreateDBSubnetGroup.DBSubnetGroupName',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::RDS::DBSubnetGroup\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::Route53::HostedZone CreateHostedZone.CallerReference',
    { kind: 'derived', evidence: 'CallerReference: callerReferenceToken.value', note: 'an idempotency token' },
  ],
  [
    'AWS::Route53::HostedZone CreateHostedZone.Name',
    { kind: 'cfn-refuses', evidence: 'hostedZoneCreatePreflight.call(', note: 'refused before any call by the call-free pre-flight ("Name is required for hosted zone", `route53/create-preflight.ts`, go-to-k/cdkd#7627); CloudFormation refuses it too (InvalidInputException, Invalid XML): "The content of element \'CreateHostedZoneRequest\' is not complete. One of \'{...:Name, ...:VPC, ...}\' is expected" (CloudFormation A/B 2026-11-30, us-east-1)' },
  ],
  [
    'AWS::Route53::RecordSet ChangeResourceRecordSets.ChangeBatch',
    { kind: 'derived', evidence: 'Action: \'CREATE\'', note: 'built from the CFn-required Name and Type' },
  ],
  [
    'AWS::Route53::RecordSet ChangeResourceRecordSets.HostedZoneId',
    { kind: 'cfn-required', evidence: 'this.resolveHostedZoneId(', note: 'CFn requires HostedZoneId or HostedZoneName' },
  ],
  [
    'AWS::Route53::RecordSetGroup ChangeResourceRecordSets.ChangeBatch',
    { kind: 'derived', evidence: 'Action: \'CREATE\'', note: 'built from each RecordSets entry' },
  ],
  [
    'AWS::Route53::RecordSetGroup ChangeResourceRecordSets.HostedZoneId',
    { kind: 'cfn-required', evidence: 'this.resolveHostedZoneId(', note: 'CFn requires HostedZoneId or HostedZoneName' },
  ],
  [
    'AWS::S3::Bucket CreateBucket.Bucket',
    { kind: 'derived', evidence: '(properties[\'BucketName\'] as string | undefined) ||', note: 'a generated physical name when the template names none (CFn BucketName)' },
  ],
  [
    'AWS::S3::BucketPolicy PutBucketPolicy.Policy',
    { kind: 'cfn-required', evidence: 'serializeResourcePolicy(policyDocument', note: 'from the CFn-required PolicyDocument' },
  ],
  [
    'AWS::S3Express::DirectoryBucket CreateBucket.Bucket',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::S3Express::DirectoryBucket\', logicalId', note: 'a generated physical name when the template names none (CFn BucketName)' },
  ],
  [
    'AWS::S3Tables::Table CreateTable.format',
    { kind: 'cfn-required', evidence: 'format: format as \'ICEBERG\'', note: 'from the CFn-required OpenTableFormat' },
  ],
  [
    'AWS::S3Tables::Table CreateTable.name',
    { kind: 'cfn-required', evidence: '(properties[\'TableName\'] as string | undefined)', note: 'from the CFn-required TableName' },
  ],
  [
    'AWS::S3Tables::TableBucket CreateTableBucket.name',
    { kind: 'cfn-required', evidence: 'properties[\'TableBucketName\'] as string | undefined', note: 'from the CFn-required TableBucketName' },
  ],
  [
    'AWS::S3Vectors::VectorBucket CreateVectorBucket.vectorBucketName',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::S3Vectors::VectorBucket\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::Scheduler::Schedule CreateSchedule.Name',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::Scheduler::Schedule\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::SecretsManager::Secret CreateSecret.Name',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::SecretsManager::Secret\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::ServiceDiscovery::PrivateDnsNamespace CreatePrivateDnsNamespace.Vpc',
    { kind: 'cfn-refuses', evidence: 'properties[\'Vpc\'] as string', note: 'cdkd sends none; CloudFormation refuses it: "Vpc is required for creating a PrivateDnsNamespace" (CloudFormation A/B 2026-11-30, us-east-1)' },
  ],
  [
    'AWS::ServiceDiscovery::Service CreateService.Name',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::ServiceDiscovery::Service\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::SNS::Topic CreateTopic.Name',
    { kind: 'derived', evidence: 'this.generatedCreateName(resourceType, logicalId, properties)', note: 'a generated physical name when the template names none (CFn TopicName)' },
  ],
  [
    'AWS::SNS::TopicPolicy SetTopicAttributes.AttributeName',
    { kind: 'constant', evidence: 'AttributeName: \'Policy\'', note: 'the policy attribute' },
  ],
  [
    'AWS::SNS::TopicPolicy SetTopicAttributes.TopicArn',
    { kind: 'cfn-required', evidence: 'for (const topicArn of topics)', note: 'one call per entry of the CFn-required Topics' },
  ],
  [
    'AWS::SQS::Queue CreateQueue.QueueName',
    { kind: 'derived', evidence: 'this.generatedCreateName(resourceType, logicalId, properties)', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::SQS::QueuePolicy SetQueueAttributes.Attributes',
    { kind: 'cfn-required', evidence: 'Policy: policyDoc ?? \'\'', note: 'from the CFn-required PolicyDocument' },
  ],
  [
    'AWS::SQS::QueuePolicy SetQueueAttributes.QueueUrl',
    { kind: 'cfn-required', evidence: 'for (const queueUrl of queues)', note: 'one call per entry of the CFn-required Queues' },
  ],
  [
    'AWS::SSM::Document CreateDocument.Name',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::SSM::Document\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::SSM::Parameter PutParameter.Name',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::SSM::Parameter\', logicalId', note: 'a generated physical name when the template names none' },
  ],
  [
    'AWS::StepFunctions::StateMachine CreateStateMachine.definition',
    { kind: 'constant', evidence: 'return \'{}\';', note: '\'{}\' without Definition / DefinitionString / DefinitionS3Location, which AWS refuses' },
  ],
  [
    'AWS::StepFunctions::StateMachine CreateStateMachine.name',
    { kind: 'derived', evidence: 'this.generatedCreateName(resourceType, logicalId, properties)', note: 'a generated physical name when the template names none (CFn StateMachineName)' },
  ],
  [
    'AWS::WAFv2::WebACL CreateWebACL.Name',
    { kind: 'derived', evidence: 'generatedNameFor(\'AWS::WAFv2::WebACL\', logicalId', note: 'a generated physical name when the template names none' },
  ],
]);

/**
 * Structured `defaultValue`s that hold only under a condition the cell cannot
 * show, keyed `<Type>.<Property>`: they render as `(documented)`.
 */
export const CONDITIONAL_STRUCTURED_DEFAULTS: ReadonlyMap<string, string> = new Map([
  ['AWS::ECS::Service.PlatformVersion', 'LATEST applies to the Fargate launch type only'],
]);

/**
 * Measured-half candidates already settled, keyed `<Type> <Operation>.<member>`,
 * each naming the issue that settled it and how. Informational: it annotates
 * the candidate list and never gates.
 */
export const SETTLED_CANDIDATES: ReadonlyMap<string, string> = new Map<string, string>([
  [
    'AWS::RDS::DBCluster RestoreDBClusterToPointInTime.BackupRetentionPeriod',
    '#7366: not an instance; measured equal in a CloudFormation A/B 2026-12-01, us-east-1: both restored BackupRetentionPeriod 1, the default, from a source with 3',
  ],
  [
    'AWS::RDS::DBCluster RestoreDBClusterToPointInTime.Port',
    '#7366: not an instance; measured equal in a CloudFormation A/B 2026-12-01, us-east-1: both restored Port 3306, the engine default, from a source on 3307',
  ],
  [
    'AWS::RDS::DBInstance CreateDBInstanceReadReplica.Port',
    '#7366: not an instance; measured equal in a CloudFormation A/B 2026-12-01, us-east-1: both replicas took the source\'s Port 3307',
  ],
  [
    'AWS::RDS::DBInstance RestoreDBInstanceFromDBSnapshot.BackupRetentionPeriod',
    '#7366: not an instance; measured equal in a CloudFormation A/B 2026-12-01, us-east-1: both restored BackupRetentionPeriod 3 from a source with 3',
  ],
  [
    'AWS::RDS::DBInstance RestoreDBInstanceFromDBSnapshot.Port',
    '#7366: not an instance; measured equal in a CloudFormation A/B 2026-12-01, us-east-1: both restored Port 3307 from a source on 3307',
  ],
  [
    'AWS::RDS::DBInstance RestoreDBInstanceToPointInTime.BackupRetentionPeriod',
    '#7366: not an instance; measured equal in a CloudFormation A/B 2026-12-01, us-east-1: both restored BackupRetentionPeriod 3 from a source with 3',
  ],
  [
    'AWS::RDS::DBInstance RestoreDBInstanceToPointInTime.Port',
    '#7366: not an instance; measured equal in a CloudFormation A/B 2026-12-01, us-east-1: both restored Port 3307 from a source on 3307',
  ],
  ['AWS::ECS::Service CreateService.desiredCount', '#7365: sends 1 for a REPLICA service'],
  [
    'AWS::EMR::Cluster RunJobFlow.VisibleToAllUsers',
    '#7366: not an instance; the EMR API ignores false (the SDK model: no longer supported, always true), so both routes create true',
  ],
  [
    'AWS::ApiGateway::RestApi PutRestApi.mode',
    '#7366: not measured; settled by reading: the CFn docs\' overwrite applies to APIs created before 2021-03-29, and a new API gets merge, the API default (2026-11-30)',
  ],
  [
    'AWS::DocDB::DBCluster CreateDBCluster.EngineVersion',
    '#7366: not measured; settled by reading: the CFn and API docs both name the latest engine version (2026-11-30)',
  ],
  [
    'AWS::ECS::Cluster CreateCluster.clusterName',
    '#7366: not measured; settled by reading: cdkd sends a generated name, as CloudFormation does, so the API\'s `default` cluster is never created (2026-11-30)',
  ],
  [
    'AWS::FSx::FileSystem CreateFileSystemFromBackup.FileSystemTypeVersion',
    '#7366: not an instance; measured equal in a CloudFormation A/B 2026-12-01, us-east-1: both created a Lustre file system from a PERSISTENT_2 2.15 backup as 2.15',
  ],
  [
    'AWS::Glue::Job CreateJob.GlueVersion',
    '#7366: not an instance; measured equal in a CloudFormation A/B 2026-11-30, us-east-1: both create GlueVersion 6.0',
  ],
  [
    'AWS::Glue::Job CreateJob.MaxCapacity',
    '#7366: not an instance; measured equal in a CloudFormation A/B 2026-11-30, us-east-1: both create MaxCapacity 10',
  ],
  [
    'AWS::Glue::Job CreateJob.Timeout',
    '#7366: not an instance; measured equal in a CloudFormation A/B 2026-11-30, us-east-1: both create Timeout 480 (the CFn docs\' 2880 does not apply to Glue 5.0+)',
  ],
  [
    'AWS::Lambda::EventSourceMapping CreateEventSourceMapping.BisectBatchOnFunctionError',
    '#7366: not an instance; measured equal in a CloudFormation A/B 2026-11-30, us-east-1: both create false',
  ],
  [
    'AWS::Lambda::EventSourceMapping CreateEventSourceMapping.MaximumRetryAttempts',
    '#7366: not an instance; measured equal in a CloudFormation A/B 2026-11-30, us-east-1: both create -1 (the API documents 0 for a Kafka source in Queue mode: unmeasured)',
  ],
  [
    'AWS::Lambda::EventSourceMapping CreateEventSourceMapping.ParallelizationFactor',
    '#7366: not an instance; measured equal in a CloudFormation A/B 2026-11-30, us-east-1: both create 1',
  ],
  [
    'AWS::RDS::DBCluster RestoreDBClusterFromSnapshot.BackupRetentionPeriod',
    '#7366: not an instance; measured equal in a CloudFormation A/B 2026-11-30, us-east-1: both restore BackupRetentionPeriod 1 from a source with 3',
  ],
  [
    'AWS::RDS::DBCluster RestoreDBClusterFromSnapshot.Port',
    '#7366: not an instance; measured equal in a CloudFormation A/B 2026-11-30, us-east-1: both restore Port 3306 from a source on 3307',
  ],
  [
    'AWS::RDS::DBInstance CreateDBInstanceReadReplica.ReplicaMode',
    '#7366: not measured; settled by reading: the API names no default, and RDS creates an Oracle replica open-read-only when the mode is omitted, the CFn docs\' default (2026-11-30)',
  ],
]);

// ---------------------------------------------------------------------------
// Population
// ---------------------------------------------------------------------------

export interface ProviderUnit {
  /** Repo-relative path of the unit's root file. */
  readonly unit: string;
  readonly types: readonly string[];
  /** `<Operation>` -> SDK client package suffix (`ecs`), for each send. */
  readonly sends: ReadonlyMap<string, string>;
  /** The unit's source, whitespace-collapsed. */
  readonly source: string;
  /**
   * `<Operation>` -> the whitespace-collapsed source of the unit files that
   * send it. A site's evidence is looked for here first, so a literal the unit
   * repeats in another type's file cannot vouch for this one.
   */
  readonly sendSources?: ReadonlyMap<string, string>;
}

const collapse = (s: string): string => s.replace(/\s+/g, ' ');

export function loadProviderUnits(dir: string = PROVIDERS_DIR): ProviderUnit[] {
  const out: ProviderUnit[] = [];
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith('.ts') || file.endsWith('.test.ts') || file.endsWith('.d.ts')) continue;
    const root = join(dir, file);
    const files = unitFiles(root);
    const types = new Set<string>();
    let source = '';
    const texts = new Map<string, string>();
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      texts.set(rel(f), text);
      source += `${text}\n`;
      for (const t of parseProviderSource(text, f).handled.keys()) types.add(t);
    }
    if (types.size === 0) continue;
    const sends = new Map<string, string>();
    const sendFiles = new Map<string, Set<string>>();
    for (const s of files.flatMap(collectSendSites)) {
      sends.set(s.operation, s.client);
      sendFiles.set(s.operation, (sendFiles.get(s.operation) ?? new Set()).add(s.file));
    }
    const sendSources = new Map(
      [...sendFiles].map(([op, fs]) => [op, collapse([...fs].map((f) => texts.get(f) ?? '').join('\n'))])
    );
    out.push({ unit: rel(root), types: [...types].sort(), sends, source: collapse(source), sendSources });
  }
  return out;
}

/** The operations the automatic rule takes as `type`'s create. */
export function autoCreateOperations(type: string, sends: ReadonlyMap<string, string>): string[] {
  const res = type.split('::')[2] ?? '';
  const names = new Set(
    CREATE_VERBS.flatMap((v) => [`${v}${res}`, `${v}${res}s`, `${v}${res}es`])
  );
  return [...sends.keys()].filter((op) => names.has(op)).sort();
}

export interface TypeMapping {
  readonly type: string;
  readonly unit: string;
  readonly mapping: 'auto' | 'override' | 'none' | 'unmapped';
  readonly operations: readonly { readonly client: string; readonly operation: string }[];
  readonly note: string;
}

export interface MappingFindings {
  readonly mappings: TypeMapping[];
  readonly errors: string[];
}

/** {@link autoCreateOperations} plus {@link CREATE_OPERATION_OVERRIDES}, with staleness findings. */
export function createOperationsFor(
  units: readonly ProviderUnit[],
  overrides: ReadonlyMap<string, CreateOperationOverride> = CREATE_OPERATION_OVERRIDES,
  extras: ReadonlyMap<string, { readonly operations: readonly string[]; readonly reason: string }> = EXTRA_CREATE_OPERATIONS,
  notCreate: ReadonlyMap<string, string> = NOT_A_CREATE_PATH
): MappingFindings {
  const mappings: TypeMapping[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const u of units) {
    for (const type of u.types) {
      seen.add(type);
      const auto = autoCreateOperations(type, u.sends);
      const o = overrides.get(type);
      if (o && 'none' in o) {
        if (auto.length > 0) {
          errors.push(`${type}: override says no create call, but ${u.unit} sends ${auto.join(', ')}`);
        }
        mappings.push({ type, unit: u.unit, mapping: 'none', operations: [], note: o.none });
        continue;
      }
      if (o) {
        const missing = o.operations.filter((op) => !u.sends.has(op));
        if (missing.length > 0) {
          errors.push(`${type}: override names ${missing.join(', ')}, which ${u.unit} no longer sends`);
        }
        if (auto.length > 0 && auto.join() === [...o.operations].sort().join()) {
          errors.push(`${type}: override is redundant, the automatic rule finds ${auto.join(', ')}`);
        }
        mappings.push({
          type,
          unit: u.unit,
          mapping: 'override',
          operations: o.operations
            .filter((op) => u.sends.has(op))
            .map((operation) => ({ client: u.sends.get(operation)!, operation })),
          note: o.reason,
        });
        continue;
      }
      if (auto.length === 0) {
        errors.push(
          `${type}: no create operation found in ${u.unit}; add a CREATE_OPERATION_OVERRIDES entry`
        );
        mappings.push({ type, unit: u.unit, mapping: 'unmapped', operations: [], note: '' });
        continue;
      }
      mappings.push({
        type,
        unit: u.unit,
        mapping: 'auto',
        operations: auto.map((operation) => ({ client: u.sends.get(operation)!, operation })),
        note: '',
      });
    }
  }
  for (const type of overrides.keys()) {
    if (!seen.has(type)) errors.push(`${type}: override for a type no SDK provider serves`);
  }
  const unitByName = new Map(units.map((u) => [u.unit, u]));
  const withExtras = mappings.map((m): TypeMapping => {
    const e = extras.get(m.type);
    if (!e) return m;
    const u = unitByName.get(m.unit)!;
    const have = new Set(m.operations.map((o) => o.operation));
    const missing = e.operations.filter((op) => !u.sends.has(op));
    if (missing.length > 0) {
      errors.push(`${m.type}: extra create operation ${missing.join(', ')}, which ${m.unit} no longer sends`);
    }
    const dup = e.operations.filter((op) => have.has(op));
    if (dup.length > 0) errors.push(`${m.type}: extra create operation ${dup.join(', ')} is already mapped`);
    const added = e.operations
      .filter((op) => u.sends.has(op) && !have.has(op))
      .map((operation) => ({ client: u.sends.get(operation)!, operation }));
    return {
      ...m,
      operations: [...m.operations, ...added],
      note: [m.note, `extra: ${e.reason}`].filter((x) => x !== '').join('; '),
    };
  });
  for (const type of extras.keys()) {
    if (!seen.has(type)) errors.push(`${type}: extra create operations for a type no SDK provider serves`);
  }
  // A create-verb send no mapping of its unit names, and that is not a
  // declared follow-up, is a create path the audit does not see.
  const sentAnywhere = new Set<string>();
  for (const u of units) {
    const named = new Set(
      withExtras.filter((m) => m.unit === u.unit).flatMap((m) => m.operations.map((o) => o.operation))
    );
    for (const op of u.sends.keys()) {
      sentAnywhere.add(`${u.unit} ${op}`);
      if (CREATE_PATH_VERBS.test(op) && !named.has(op) && !notCreate.has(`${u.unit} ${op}`)) {
        errors.push(
          `${u.unit} sends ${op}, which no create mapping names: add it to EXTRA_CREATE_OPERATIONS, or to NOT_A_CREATE_PATH when it is a follow-up`
        );
      }
    }
  }
  for (const key of notCreate.keys()) {
    if (!sentAnywhere.has(key)) errors.push(`NOT_A_CREATE_PATH ${key}: that unit does not send it`);
  }
  withExtras.sort((a, b) => a.type.localeCompare(b.type));
  return { mappings: withExtras, errors };
}

// ---------------------------------------------------------------------------
// SDK model + CFn schema
// ---------------------------------------------------------------------------

export interface InputShape {
  readonly name: string;
  readonly members: readonly string[];
  readonly required: readonly string[];
}

const requireFromRepo = createRequire(join(repoRoot, 'package.json'));

/**
 * The input structure of `<operation>` in `@aws-sdk/client-<client>`, read off
 * the operation schema the package exports as `<operation>$`:
 * `[9, namespace, name, traits, () => input, () => output]`, the input being
 * `[3, namespace, name, traits, memberNames, memberSchemas, requiredCount?]`.
 */
export function loadInputShape(client: string, operation: string): InputShape {
  const mod = requireFromRepo(`@aws-sdk/client-${client}`) as Record<string, unknown>;
  const op = mod[`${operation}$`];
  if (!Array.isArray(op) || op[0] !== 9 || typeof op[4] !== 'function') {
    throw new Error(`@aws-sdk/client-${client}: no operation schema ${operation}$`);
  }
  const input = (op[4] as () => unknown)();
  if (!Array.isArray(input) || input[0] !== 3 || !Array.isArray(input[4])) {
    throw new Error(`@aws-sdk/client-${client}: ${operation} input is not a structure schema`);
  }
  const members = input[4] as string[];
  const n = typeof input[6] === 'number' ? input[6] : 0;
  return { name: String(input[2]), members, required: members.slice(0, n) };
}

export interface CfnSchema {
  readonly properties: readonly string[];
  readonly required: readonly string[];
}

export function loadCfnSchema(type: string, dir: string = FIXTURE_DIR): CfnSchema {
  const path = join(dir, `${type.replace(/::/g, '-')}.json`);
  if (!existsSync(path)) throw new Error(`${type}: no schema fixture ${rel(path)}`);
  const j = JSON.parse(readFileSync(path, 'utf8')) as {
    properties?: string[];
    definitionRequired?: Record<string, string[]>;
  };
  return { properties: j.properties ?? [], required: j.definitionRequired?.['#top'] ?? [] };
}

const matchProperty = (schema: CfnSchema, member: string): string | null =>
  schema.properties.find((p) => p.toLowerCase() === member.toLowerCase()) ?? null;

// ---------------------------------------------------------------------------
// Sites
// ---------------------------------------------------------------------------

export interface Site {
  readonly key: string;
  readonly type: string;
  readonly unit: string;
  readonly operation: string;
  readonly member: string;
  /** The same-named CloudFormation property, or null when none matches. */
  readonly cfnProperty: string | null;
  readonly classification: SiteKind | 'unmapped';
  readonly evidence: string;
  readonly note: string;
}

export interface Candidate {
  readonly key: string;
  readonly type: string;
  readonly operation: string;
  readonly member: string;
  readonly cfnProperty: string;
  readonly cfnDefault: string;
  readonly settled: string;
}

export interface Report {
  readonly schemaVersion: 1;
  readonly summary: {
    readonly types: number;
    readonly typesWithoutCreateCall: number;
    readonly createOperations: number;
    readonly requiredMembersCfnRequired: number;
    readonly sites: number;
    readonly constant: number;
    readonly derived: number;
    readonly cfnRequired: number;
    readonly cfnRefuses: number;
    readonly cfnSame: number;
    readonly unmeasured: number;
    readonly unmapped: number;
    readonly candidates: number;
  };
  readonly types: readonly TypeMapping[];
  readonly sites: readonly Site[];
  readonly candidates: readonly Candidate[];
}

/**
 * A documentation sentence that states a default VALUE ("The default is
 * false.", "Default: `0`", "If you don't specify ..."), not one that merely
 * mentions a default resource ("the default VPC", "default attributes").
 */
export const DEFAULT_VALUE_PHRASE =
  /\b(default (value )?(is|of|was)\b|defaults? to\b|default:|(is|are) (the|used as the) default\b|is used by default|by default, (the|a|it)\b|if (you )?(do not|don't|omit)\b|if (it is |this (field|property|parameter) is )?not (specified|provided|set)\b|if no value)/i;

/**
 * A spec property's CloudFormation default for the candidate column: its
 * structured `defaultValue` (a JSON string unquoted), else `(documented)` when
 * a documentation sentence states a default ({@link DEFAULT_VALUE_PHRASE}),
 * else `null`. Prose is never parsed for a value, so a reworded sentence leaves
 * the cell unchanged.
 */
export function cfnDocumentedDefault(prop: { defaultValue?: unknown; documentation?: unknown }): string | null {
  if (prop.defaultValue !== undefined && prop.defaultValue !== null) {
    // The spec stores a string default as its JSON text (`"LATEST"`).
    const v = prop.defaultValue;
    if (typeof v !== 'string') return JSON.stringify(v);
    try {
      const parsed: unknown = JSON.parse(v);
      return typeof parsed === 'string' ? parsed : v;
    } catch {
      return v;
    }
  }
  if (typeof prop.documentation !== 'string') return null;
  const states = prop.documentation
    .replace(/\s+/g, ' ')
    .split(/(?<=\.)\s+/)
    .some((s) => DEFAULT_VALUE_PHRASE.test(s));
  return states ? '(documented)' : null;
}

export interface SpecProps {
  /** type -> property -> spec property entry. */
  readonly get: (type: string, property: string) => { defaultValue?: unknown; documentation?: unknown } | undefined;
}

export function loadSpecProps(): SpecProps {
  const byType = new Map<string, Record<string, { defaultValue?: unknown; documentation?: unknown }>>();
  for (const r of loadSpec().resources) {
    if (typeof r.cloudFormationType === 'string' && r.properties && typeof r.properties === 'object') {
      byType.set(r.cloudFormationType, r.properties as Record<string, { defaultValue?: unknown; documentation?: unknown }>);
    }
  }
  return { get: (type, property) => byType.get(type)?.[property] };
}

export interface BuildInputs {
  readonly units: readonly ProviderUnit[];
  readonly mappings: readonly TypeMapping[];
  readonly shape: (client: string, operation: string) => InputShape;
  readonly schema: (type: string) => CfnSchema;
  readonly spec: SpecProps;
  readonly classification?: ReadonlyMap<string, SiteClassification>;
  readonly settled?: ReadonlyMap<string, string>;
  readonly conditionalDefaults?: ReadonlyMap<string, string>;
}

export interface BuildResult {
  readonly report: Report;
  readonly errors: string[];
}

export function buildReport(inputs: BuildInputs): BuildResult {
  const classification = inputs.classification ?? SITE_CLASSIFICATION;
  const settled = inputs.settled ?? SETTLED_CANDIDATES;
  const conditionalDefaults = inputs.conditionalDefaults ?? CONDITIONAL_STRUCTURED_DEFAULTS;
  const usedConditional = new Set<string>();
  const errors: string[] = [];
  const unitOf = new Map(inputs.units.map((u) => [u.unit, u]));
  const evidenceScope = (unit: string, operation: string): string => {
    const u = unitOf.get(unit);
    return collapse(u?.sendSources?.get(operation) ?? u?.source ?? '');
  };
  const sites: Site[] = [];
  const candidates: Candidate[] = [];
  let cfnRequiredMembers = 0;
  let createOperations = 0;
  for (const m of inputs.mappings) {
    if (m.operations.length === 0) continue;
    const schema = inputs.schema(m.type);
    for (const { client, operation } of m.operations) {
      createOperations++;
      const shape = inputs.shape(client, operation);
      for (const member of shape.members) {
        const cfnProperty = matchProperty(schema, member);
        const key = `${m.type} ${operation}.${member}`;
        const isRequired = shape.required.includes(member);
        if (!isRequired) {
          if (!cfnProperty || schema.required.includes(cfnProperty)) continue;
          const spec = inputs.spec.get(m.type, cfnProperty);
          const documented = spec ? cfnDocumentedDefault(spec) : null;
          const conditionalKey = `${m.type}.${cfnProperty}`;
          const conditional = spec?.defaultValue != null && conditionalDefaults.has(conditionalKey);
          if (conditional) usedConditional.add(conditionalKey);
          const cfnDefault = conditional ? '(documented)' : documented;
          if (cfnDefault) {
            candidates.push({
              key,
              type: m.type,
              operation,
              member,
              cfnProperty,
              cfnDefault,
              settled: settled.get(key) ?? '',
            });
          }
          continue;
        }
        if (cfnProperty && schema.required.includes(cfnProperty)) {
          cfnRequiredMembers++;
          continue;
        }
        const row = classification.get(key);
        if (!row) {
          errors.push(`UNMAPPED ${key} (${m.unit}): the SDK requires it, CloudFormation does not`);
        } else if (!evidenceScope(m.unit, operation).includes(collapse(row.evidence))) {
          errors.push(
            `STALE evidence for ${key}: the ${m.unit} files sending ${operation} no longer contain ${JSON.stringify(row.evidence)}`
          );
        }
        if (row && MEASURED_KINDS.has(row.kind) && !MEASURED_DATE.test(row.note)) {
          errors.push(`UNDATED ${row.kind} row ${key}: its note must date the measurement as "CloudFormation A/B YYYY-MM-DD"`);
        }
        sites.push({
          key,
          type: m.type,
          unit: m.unit,
          operation,
          member,
          cfnProperty,
          classification: row?.kind ?? 'unmapped',
          evidence: row?.evidence ?? '',
          note: row?.note ?? '',
        });
      }
    }
  }
  const siteKeys = new Set(sites.map((s) => s.key));
  for (const key of classification.keys()) {
    if (!siteKeys.has(key)) errors.push(`ORPHAN classification ${key}: no such site`);
  }
  const candidateKeys = new Set(candidates.map((c) => c.key));
  for (const key of conditionalDefaults.keys()) {
    if (!usedConditional.has(key)) {
      errors.push(`STALE conditional default ${key}: no candidate has a structured default there`);
    }
  }
  for (const key of settled.keys()) {
    if (!candidateKeys.has(key)) errors.push(`ORPHAN settled candidate ${key}: no such candidate`);
  }
  sites.sort((a, b) => a.key.localeCompare(b.key));
  candidates.sort((a, b) => a.key.localeCompare(b.key));
  const count = (k: Site['classification']): number => sites.filter((s) => s.classification === k).length;
  const report: Report = {
    schemaVersion: 1,
    summary: {
      types: inputs.mappings.length,
      typesWithoutCreateCall: inputs.mappings.filter((m) => m.mapping === 'none').length,
      createOperations,
      requiredMembersCfnRequired: cfnRequiredMembers,
      sites: sites.length,
      constant: count('constant'),
      derived: count('derived'),
      cfnRequired: count('cfn-required'),
      cfnRefuses: count('cfn-refuses'),
      cfnSame: count('cfn-same'),
      unmeasured: count('unmeasured'),
      unmapped: count('unmapped'),
      candidates: candidates.length,
    },
    types: inputs.mappings,
    sites,
    candidates,
  };
  return { report, errors };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------


export function renderMarkdown(report: Report): string {
  const s = report.summary;
  const lines: string[] = [
    '---',
    'title: "SDK create defaults"',
    'unlisted: true',
    '---',
    '',
    '# SDK create defaults',
    '',
    'Generated by `scripts/gen-sdk-create-defaults.ts` (issue #7366). Do not edit by hand.',
    '',
    'A template that omits a property CloudFormation fills on create must not reach AWS as `undefined`.',
    'The **sites** are the create-input members the AWS SDK model marks required while the CloudFormation',
    'schema leaves the matching property optional (or has none). Each is classified: `constant` (the',
    'provider sends a constant), `derived` (from the template, the logical id or the account),',
    '`cfn-required` (CloudFormation requires a value by other means), `cfn-refuses` (the provider sends',
    'nothing, and a CloudFormation A/B showed CloudFormation refuses the omission too; the note quotes',
    'the refusal and dates the A/B), `cfn-same` (the provider sends nothing, and a CloudFormation A/B',
    'showed the same result), or `unmeasured` (the provider sends nothing and only a CloudFormation A/B',
    'can say what CloudFormation sends).',
    '`vp run audit:sdk-create-defaults:check` fails on an unmapped one.',
    '',
    `- Types: ${s.types} (${s.typesWithoutCreateCall} without an SDK create call)`,
    `- Create operations audited: ${s.createOperations}`,
    `- Required members CloudFormation also requires: ${s.requiredMembersCfnRequired}`,
    `- Sites: ${s.sites} (constant ${s.constant}, derived ${s.derived}, cfn-required ${s.cfnRequired}, cfn-refuses ${s.cfnRefuses}, cfn-same ${s.cfnSame}, unmeasured ${s.unmeasured}, unmapped ${s.unmapped})`,
    `- Measured-half candidates: ${s.candidates}`,
    '',
    '## Sites',
    '',
    '| Type | Member | CFn property | Class | Note |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const x of report.sites) {
    lines.push(
      `| ${x.type} | \`${x.operation}.${x.member}\` | ${x.cfnProperty ?? '(none)'} | ${x.classification} | ${escapeCell(x.note)} |`
    );
  }
  lines.push(
    '',
    '## Measured-half candidates',
    '',
    'SDK-optional create-input members whose CloudFormation property is optional and documents a',
    'default (`@aws-cdk/aws-service-spec`). Each needs a CloudFormation A/B deploy of the type with the',
    'property omitted, or a reading of the CloudFormation and API documentation; `Settled` names the',
    'issue that settled it and how. #7366 read both for every candidate listed on 2026-11-30: a row',
    'where they disagree, or where the default holds only under a condition, carries a `Settled` note;',
    'on every row listed then without one the API documentation names the same default or none. A candidate added after that',
    'reading is listed unreviewed: an empty `Settled` cell is no evidence it was read.',
    '',
    '| Type | Member | CFn property | CFn default | Settled |',
    '| --- | --- | --- | --- | --- |'
  );
  for (const c of report.candidates) {
    lines.push(
      `| ${c.type} | \`${c.operation}.${c.member}\` | ${c.cfnProperty} | ${escapeCell(c.cfnDefault)} | ${escapeCell(c.settled)} |`
    );
  }
  lines.push(
    '',
    '## Create operations',
    '',
    '| Type | Mapping | Operations | Note |',
    '| --- | --- | --- | --- |'
  );
  for (const t of report.types) {
    lines.push(
      `| ${t.type} | ${t.mapping} | ${t.operations.map((o) => `${o.client}:${o.operation}`).join(', ')} | ${escapeCell(t.note)} |`
    );
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export function loadReport(): BuildResult {
  const units = loadProviderUnits();
  const { mappings, errors: mappingErrors } = createOperationsFor(units);
  const shapes = new Map<string, InputShape>();
  const result = buildReport({
    units,
    mappings,
    shape: (client, operation) => {
      const k = `${client}:${operation}`;
      if (!shapes.has(k)) shapes.set(k, loadInputShape(client, operation));
      return shapes.get(k)!;
    },
    schema: (type) => loadCfnSchema(type),
    spec: loadSpecProps(),
  });
  return { report: result.report, errors: [...mappingErrors, ...result.errors] };
}

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

function main(): void {
  const check = process.argv.includes('--check');
  const { report, errors } = loadReport();
  const json = `${JSON.stringify(report, null, 2)}\n`;
  const md = `${renderMarkdown(report)}\n`;
  if (check) {
    for (const [path, content] of [
      [OUT_JSON, json],
      [OUT_MD, md],
    ] as const) {
      if (!existsSync(path) || readFileSync(path, 'utf8') !== content) {
        errors.push(`STALE ${rel(path)}: run \`vp run gen:sdk-create-defaults\` and commit it`);
      }
    }
    if (errors.length > 0) {
      process.stderr.write(`sdk-create-defaults: FAIL\n${errors.map((e) => `  ${e}`).join('\n')}\n`);
      process.exit(1);
    }
    process.stderr.write(
      `sdk-create-defaults: OK — ${report.summary.sites} sites classified, ` +
        `${report.summary.candidates} measured-half candidates.\n`
    );
    return;
  }
  mkdirSync(dirname(OUT_JSON), { recursive: true });
  atomicWrite(OUT_JSON, json);
  atomicWrite(OUT_MD, md);
  process.stderr.write(
    `sdk-create-defaults: wrote sdk-create-defaults.{json,md} — ${report.summary.sites} sites ` +
      `(${report.summary.unmapped} unmapped), ${report.summary.candidates} candidates.\n`
  );
  for (const e of errors) process.stderr.write(`  ${e}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`sdk-create-defaults: failed — ${(err as Error).message}\n`);
    process.exit(1);
  }
}
