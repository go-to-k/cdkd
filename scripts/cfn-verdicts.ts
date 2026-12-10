/**
 * Every place cdkd refuses or fails BECAUSE a CloudFormation A/B showed
 * CloudFormation refusing or failing the same input, with the date of that
 * measurement (go-to-k/cdkd#8006).
 *
 * A verdict like that is one measurement. When CloudFormation's handler later
 * starts accepting the input, cdkd keeps refusing what CloudFormation now
 * deploys, and nothing in a deploy notices: #6226 kept an SNS
 * `SignatureVersion` removal failing on a 2026-11-13 A/B, and by 2026-12-10
 * CloudFormation reset it to `1` (#8000). So each verdict is dated here, and
 * `.github/workflows/cfn-verdict-staleness.yml` lists the rows older than
 * {@link MAX_AGE_DAYS} in one issue every week. The re-measurement is a
 * hunt or session task; no deploy ever probes AWS for it.
 *
 * What belongs here:
 *
 * - `plan-time`: a refusal before any AWS call of the deploy (a pre-flight
 *   check, a measured `CFN_ENFORCED_*` set, a provider's refusal of a
 *   declared value before its first call). It stops a deploy before it
 *   half-applies, so it stays a refusal; a stale one refuses a template
 *   CloudFormation deploys.
 * - `runtime`: a failure cdkd keeps inside create / update / delete /
 *   rollback because CloudFormation fails there too, and whose only success
 *   would be a guess. A removal whose meaning is well defined (reset to
 *   AWS's documented default) is NOT kept as a failure because CloudFormation
 *   fails it: cdkd succeeds instead, and no row is needed.
 *
 * What does not: a refusal that holds whatever CloudFormation does — the AWS
 * API cannot do it at all, it would delete data or take over a resource cdkd
 * does not own, or it is CloudFormation template-language semantics
 * (`Fn::Select` bounds, an export in use, parameter constraints).
 *
 * Each row's `id` appears as `cfn-verdict: <id>` in a comment of `file`, at
 * the verdict; `cfn-verdicts.test.ts` fails on a marker with no row and on a
 * row with no marker. Re-measuring a row means running its `remeasure` A/B
 * and setting `measuredOn` to that day. Where CloudFormation now succeeds,
 * fix cdkd instead (as #8000 did) and delete the row with its marker.
 */

/** A dated CloudFormation verdict cdkd refuses or fails on. */
export interface CfnVerdict {
  /** The marker id: `cfn-verdict: <id>` in a comment of {@link file}. */
  readonly id: string;
  /** Repository path holding the marker. */
  readonly file: string;
  /** What is refused or kept failing, and on which type. */
  readonly subject: string;
  /** When cdkd refuses: before any AWS call, or inside the operation. */
  readonly kind: 'plan-time' | 'runtime';
  /**
   * The day (UTC, `YYYY-MM-DD`) of the latest CloudFormation A/B this verdict
   * rests on; `null` when no dated measurement could be found, which counts
   * as stale until one is taken.
   */
  readonly measuredOn: string | null;
  /** The issue or PR carrying that A/B. */
  readonly evidence: string;
  /** How to measure it again: the CloudFormation template change to deploy. */
  readonly remeasure: string;
}

/** Days after which a verdict is listed for re-measurement, by kind. */
export const MAX_AGE_DAYS: Readonly<Record<CfnVerdict['kind'], number>> = {
  // A deploy or rollback failure is the #8000 shape, which went stale in
  // under a month.
  runtime: 30,
  // A plan-time refusal fails before anything is applied, and the measured
  // sets hold hundreds of types re-measured in one campaign.
  'plan-time': 90,
};

/** The comment marker naming a row. */
export const VERDICT_MARKER = /cfn-verdict: ([a-z0-9][a-z0-9-]*)/g;

/** Whole days from `measuredOn` to `today`, both `YYYY-MM-DD`. */
export function ageInDays(measuredOn: string, today: string): number {
  return Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${measuredOn}T00:00:00Z`)) / 86_400_000);
}

/** The rows due for re-measurement on `today`: undated, or older than their kind's limit. */
export function staleVerdicts(rows: readonly CfnVerdict[], today: string): CfnVerdict[] {
  return rows.filter((row) => row.measuredOn === null || ageInDays(row.measuredOn, today) > MAX_AGE_DAYS[row.kind]);
}

export const CFN_VERDICTS: readonly CfnVerdict[] = [
  // The measured pre-flight sets. One row per set: a set is re-measured as
  // one campaign, and its doc comment names the method.
  {
    id: 'nested-required-types',
    file: 'src/provisioning/nested-required.ts',
    subject: '`CFN_ENFORCED_TYPES`: a nested block missing a schema-required member, on the listed types',
    kind: 'plan-time',
    measuredOn: '2026-12-09',
    evidence: '#7908',
    remeasure: 'per type, a CREATE and an UPDATE change set with one nested block emptied; expect PROPERTY_VALIDATION',
  },
  {
    id: 'nested-required-paths',
    file: 'src/provisioning/nested-required.ts',
    subject: '`CFN_ENFORCED_PATHS` / `_COMBINATOR_PATHS` / `_ORPHAN_PATHS`: the listed nested paths missing a required member',
    kind: 'plan-time',
    measuredOn: '2026-12-09',
    evidence: '#7950',
    remeasure: 'per path, a change set with that one struct emptied or one required member dropped',
  },
  {
    id: 'top-level-required-types',
    file: 'src/provisioning/top-level-required.ts',
    subject: '`CFN_ENFORCED_TOP_LEVEL_TYPES`: a schema-required top-level property missing',
    kind: 'plan-time',
    measuredOn: '2026-12-02',
    evidence: '#7571',
    remeasure: 'per type, a CREATE change set omitting one required top-level property',
  },
  {
    id: 'undeclared-top-level-types',
    file: 'src/provisioning/undeclared-properties-measured.ts',
    subject: '`CFN_ENFORCED_UNDECLARED_TYPES`: a top-level key the schema does not declare',
    kind: 'plan-time',
    measuredOn: '2026-12-02',
    evidence: '#7573',
    remeasure: 'per type, a CREATE change set with one undeclared top-level key added',
  },
  {
    id: 'undeclared-nested-types',
    file: 'src/provisioning/undeclared-properties-measured.ts',
    subject: '`CFN_ENFORCED_NESTED_UNDECLARED_TYPES`: a nested member a closed object does not declare',
    kind: 'plan-time',
    measuredOn: '2026-12-09',
    evidence: '#7949',
    remeasure: 'per type, a CREATE change set with one undeclared member in its first closed nested object',
  },
  {
    id: 'required-alternatives',
    file: 'src/provisioning/required-alternatives.ts',
    subject: 'a block matching none of its measured `oneOf` / `anyOf` alternatives',
    kind: 'plan-time',
    measuredOn: '2026-12-09',
    evidence: '#7942',
    remeasure: 'per listed path, a change set declaring the block with no alternative satisfied',
  },
  {
    id: 'property-shape',
    file: 'src/provisioning/property-shape.ts',
    subject: 'a list where the schema admits only an object, or the reverse',
    kind: 'plan-time',
    measuredOn: '2026-10-01',
    evidence: '#4357',
    remeasure: 'a change set declaring an object-only property as a list (and the reverse)',
  },
  {
    id: 'schema-scalar-coerce',
    file: 'src/provisioning/schema-scalar-coerce.ts',
    subject: 'a scalar the schema type cannot take, refused as CloudFormation refuses it',
    kind: 'plan-time',
    measuredOn: '2026-12-08',
    evidence: '#7896',
    remeasure: 'a change set declaring a non-numeric string in an integer property and an object in a string one',
  },
  {
    id: 'empty-struct-s3-bucket',
    file: 'src/provisioning/providers/s3-bucket/empty-structs.ts',
    subject: 'AWS::S3::Bucket: the empty nested structs whose verdict is `refuse`',
    kind: 'plan-time',
    measuredOn: '2026-12-08',
    evidence: '#7868',
    remeasure: 'per `refuse` row, an UPDATE declaring that struct as `{}`',
  },
  {
    id: 'empty-struct-ecs',
    file: 'src/provisioning/providers/ecs/empty-structs.ts',
    subject: 'AWS::ECS::Service / TaskDefinition: the empty nested structs whose verdict is `refuse`',
    kind: 'plan-time',
    measuredOn: '2026-12-08',
    evidence: '#7880',
    remeasure: 'per `refuse` row, an UPDATE declaring that struct as `{}`',
  },
  {
    id: 'empty-struct-agentcore-runtime',
    file: 'src/provisioning/providers/agentcore-runtime/empty-structs.ts',
    subject: 'AWS::BedrockAgentCore::Runtime: the empty nested structs whose verdict is `refuse`',
    kind: 'plan-time',
    measuredOn: '2026-12-09',
    evidence: '#7921',
    remeasure: 'per `refuse` row, an UPDATE declaring that struct as `{}`',
  },
  // Site verdicts: one row per comment-and-refusal site, sorted by file.
  {
    id: 'replacement-evidence-safety-rule',
    file: 'src/analyzer/replacement-rules/evidence-baseline.ts',
    subject: 'AWS::FIS/Route53RecoveryControl safety rule: a RuleConfig or Name change CloudFormation refuses unless Name changes too',
    kind: 'runtime',
    measuredOn: '2026-11-26',
    evidence: '#7083',
    remeasure: 'update the safety rule RuleConfig with and without a new Name; expect the handler refusal without it',
  },
  {
    id: 'import-required-properties',
    file: 'src/cli/commands/import/required-properties.ts',
    subject: 'cdkd import: a record missing a required top-level property',
    kind: 'plan-time',
    measuredOn: '2026-12-02',
    evidence: '#7580',
    remeasure: 'an IMPORT change set for an InstanceProfile without Roles; expect "Required property [Roles] not found"',
  },
  {
    id: 'custom-resource-service-token-change',
    file: 'src/deployment/deploy-engine/deploy-flow/plan-checks.ts',
    subject: 'AWS::CloudFormation::CustomResource: a changed ServiceToken',
    kind: 'plan-time',
    measuredOn: '2026-10-08',
    evidence: '#4749',
    remeasure: 'update a custom resource ServiceToken to another function; expect the update refused',
  },
  {
    id: 'ddb-ttl-enable-without-name',
    file: 'src/provisioning/dynamodb-ttl.ts',
    subject: 'AWS::DynamoDB::Table / GlobalTable: TTL Enabled without AttributeName',
    kind: 'plan-time',
    measuredOn: '2026-12-05',
    evidence: '#7743',
    remeasure: 'a change set with TTL Enabled and no AttributeName; expect "You must specify an attribute name"',
  },
  {
    id: 'validate-mutually-exclusive',
    file: 'src/provisioning/provider-registry/validate.ts',
    subject: 'mutually exclusive top-level properties declared together',
    kind: 'plan-time',
    measuredOn: null,
    evidence: '#8006',
    remeasure: 'a change set declaring one measured exclusive pair; expect the handler refusal',
  },
  {
    id: 'validate-nested-required',
    file: 'src/provisioning/provider-registry/validate.ts',
    subject: 'a nested block missing a member it requires',
    kind: 'plan-time',
    measuredOn: '2026-12-09',
    evidence: '#7908',
    remeasure: 'a change set with one nested block emptied; expect PROPERTY_VALIDATION',
  },
  {
    id: 'validate-required-alternatives',
    file: 'src/provisioning/provider-registry/validate.ts',
    subject: 'a block matching none or more than one of its alternatives',
    kind: 'plan-time',
    measuredOn: '2026-12-09',
    evidence: '#7942',
    remeasure: 'a change set declaring the block with no alternative, then two; expect the refusal',
  },
  {
    id: 'validate-required-top-level',
    file: 'src/provisioning/provider-registry/validate.ts',
    subject: 'a required top-level property missing',
    kind: 'plan-time',
    measuredOn: '2026-12-02',
    evidence: '#7571',
    remeasure: 'a CREATE change set omitting one required top-level property; expect "Required property [...] not found"',
  },
  {
    id: 'asg-launch-template-members',
    file: 'src/provisioning/providers/asg/core.ts',
    subject: 'AWS::AutoScaling::AutoScalingGroup: LaunchTemplate without LaunchTemplateId or LaunchTemplateName',
    kind: 'plan-time',
    measuredOn: '2026-12-09',
    evidence: '#7942',
    remeasure: 'a change set declaring LaunchTemplate with neither member; expect "Exactly one of ..."',
  },
  {
    id: 'codebuild-webhook-triggers',
    file: 'src/provisioning/providers/codebuild/shared.ts',
    subject: 'AWS::CodeBuild::Project: Triggers FilterGroups / BuildType without Webhook true',
    kind: 'plan-time',
    measuredOn: '2026-11-02',
    evidence: '#5627',
    remeasure: 'a change set with FilterGroups and Webhook false; expect the handler refusal',
  },
  {
    id: 'cognito-mfa-configuration-combos',
    file: 'src/provisioning/providers/cognito/mfa-preflight.ts',
    subject: 'AWS::Cognito::UserPool: MfaConfiguration OFF with EnabledMfas, or ON with unsupported first-auth factors',
    kind: 'plan-time',
    measuredOn: '2026-08-18',
    evidence: '#1968',
    remeasure: 'a change set per combination; expect ROLLBACK_COMPLETE with the quoted messages',
  },
  {
    id: 'docdb-restore-encryption-no-key',
    file: 'src/provisioning/providers/docdb/cluster-create.ts',
    subject: 'AWS::DocDB::DBCluster: StorageEncrypted true without KmsKeyId when restoring from an unencrypted source',
    kind: 'plan-time',
    measuredOn: '2026-11-02',
    evidence: '#5628',
    remeasure: 'a CREATE change set restoring an unencrypted snapshot with StorageEncrypted true and no KmsKeyId',
  },
  {
    id: 'docdb-global-cluster-identifier-change',
    file: 'src/provisioning/providers/docdb/cluster-update.ts',
    subject: 'AWS::DocDB::DBCluster: GlobalClusterIdentifier changed to a different global cluster',
    kind: 'plan-time',
    measuredOn: '2026-11-02',
    evidence: '#5639',
    remeasure: 'update GlobalClusterIdentifier to another global cluster; expect the update fail',
  },
  {
    id: 'docdb-restore-shape',
    file: 'src/provisioning/providers/docdb/shared.ts',
    subject: 'AWS::DocDB::DBCluster: restore shapes (both identifiers, PIT with neither or both time keys, no zone)',
    kind: 'plan-time',
    measuredOn: '2026-11-02',
    evidence: '#5628',
    remeasure: 'a CREATE change set per shape; expect each refused',
  },
  {
    id: 'ddb-gt-capacity-removal',
    file: 'src/provisioning/providers/dynamodb-globaltable/capacity-removal.ts',
    subject: 'AWS::DynamoDB::GlobalTable: read/write capacity struct removed or emptied on a PROVISIONED table',
    kind: 'plan-time',
    measuredOn: '2026-12-08',
    evidence: '#7872',
    remeasure: 'an UPDATE removing the capacity struct from a PROVISIONED table; expect the handler refusal',
  },
  {
    id: 'ddb-gt-ttl-enable-without-name',
    file: 'src/provisioning/providers/dynamodb-globaltable/create-preflight.ts',
    subject: 'AWS::DynamoDB::GlobalTable: TimeToLiveSpecification Enabled without AttributeName',
    kind: 'plan-time',
    measuredOn: '2026-12-05',
    evidence: '#7743',
    remeasure: 'a CREATE change set with TTL Enabled and no AttributeName; expect "You must specify an attribute name"',
  },
  {
    id: 'ddb-gt-replica-resource-policy',
    file: 'src/provisioning/providers/dynamodb-globaltable/replica-shape.ts',
    subject: 'AWS::DynamoDB::GlobalTable: ResourcePolicy on a replica created in the same deploy',
    kind: 'plan-time',
    measuredOn: '2026-10-27',
    evidence: '#5365',
    remeasure: 'a change set adding a replica with a ResourcePolicy; expect the refusal',
  },
  {
    id: 'ddb-gt-replication-mode-replicas',
    file: 'src/provisioning/providers/dynamodb-globaltable/replica-shape.ts',
    subject: 'AWS::DynamoDB::GlobalTable: GlobalTableSettingsReplicationMode on a table without exactly one replica',
    kind: 'plan-time',
    measuredOn: '2026-10-28',
    evidence: '#5489',
    remeasure: 'a change set declaring the mode with two replicas; expect the refusal',
  },
  {
    id: 'ddb-gt-sse-type-create',
    file: 'src/provisioning/providers/dynamodb-globaltable/replica-shape.ts',
    subject: 'AWS::DynamoDB::GlobalTable: create with SSESpecification without SSEType',
    kind: 'plan-time',
    measuredOn: '2026-12-05',
    evidence: '#7744',
    remeasure: 'a CREATE change set with SSEEnabled and no SSEType; expect the refusal',
  },
  {
    id: 'ddb-gt-table-level-read-needs-enabled',
    file: 'src/provisioning/providers/dynamodb-globaltable/replica-shape.ts',
    subject: 'AWS::DynamoDB::GlobalTable: table-level read settings without ReplicationMode ENABLED',
    kind: 'plan-time',
    measuredOn: '2026-09-07',
    evidence: '#2762',
    remeasure: 'a change set declaring the table-level read block without the mode',
  },
  {
    id: 'ddb-table-ondemand-ceiling',
    file: 'src/provisioning/providers/dynamodb-table/capacity.ts',
    subject: 'AWS::DynamoDB::Table: OnDemandThroughput ceiling that is not an Integer',
    kind: 'plan-time',
    measuredOn: '2026-09-14',
    evidence: '#3135',
    remeasure: 'a change set with a non-Integer ceiling; expect the refusal',
  },
  {
    id: 'ddb-table-throughput-non-integer',
    file: 'src/provisioning/providers/dynamodb-table/index-warnings.ts',
    subject: 'AWS::DynamoDB::Table: a PROVISIONED throughput member that is not an Integer',
    kind: 'plan-time',
    measuredOn: null,
    evidence: '#8006',
    remeasure: 'a change set with a non-Integer capacity member; expect the properties-validation refusal',
  },
  {
    id: 'ddb-table-sse-specification-shape',
    file: 'src/provisioning/providers/dynamodb-table/table-helpers.ts',
    subject: 'AWS::DynamoDB::Table: SSESpecification null or not an object',
    kind: 'plan-time',
    measuredOn: '2026-10-27',
    evidence: '#5412',
    remeasure: 'a change set with SSESpecification null; expect the refusal',
  },
  {
    id: 'ddb-table-pitr-recovery-period-spelling',
    file: 'src/provisioning/providers/dynamodb-table/update-preflight.ts',
    subject: 'AWS::DynamoDB::Table: a RecoveryPeriodInDays spelling the handler rejects',
    kind: 'plan-time',
    measuredOn: '2026-09-16',
    evidence: '#3255',
    remeasure: 'an UPDATE with the spelling; expect the refusal',
  },
  {
    id: 'ddb-table-ttl-attribute-rename',
    file: 'src/provisioning/providers/dynamodb-table/update-preflight.ts',
    subject: 'AWS::DynamoDB::Table: TTL AttributeName renamed between two enabled specs',
    kind: 'plan-time',
    measuredOn: '2026-11-18',
    evidence: '#6560',
    remeasure: 'an UPDATE renaming the TTL attribute; expect the update refused',
  },
  {
    id: 'ddb-table-ttl-enable-without-name-update',
    file: 'src/provisioning/providers/dynamodb-table/update-preflight.ts',
    subject: 'AWS::DynamoDB::Table: update enabling TTL without AttributeName',
    kind: 'plan-time',
    measuredOn: '2026-12-05',
    evidence: '#7743',
    remeasure: 'an UPDATE enabling TTL with no AttributeName; expect "You must specify an attribute name"',
  },
  {
    id: 'ec2-instance-private-dns-removal',
    file: 'src/provisioning/providers/ec2/instance-apply.ts',
    subject: 'AWS::EC2::Instance: removal of a PrivateDnsNameOptions member',
    kind: 'plan-time',
    measuredOn: '2026-12-09',
    evidence: '#7683',
    remeasure: 'an UPDATE removing one member; expect "No valid attributes specified"',
  },
  {
    id: 'ec2-instance-delete-on-termination-removal',
    file: 'src/provisioning/providers/ec2/instance-delete-on-termination.ts',
    subject: 'AWS::EC2::Instance: removal of Ebs.DeleteOnTermination',
    kind: 'plan-time',
    measuredOn: '2026-12-09',
    evidence: '#7905',
    remeasure: 'an UPDATE removing the member with Ebs kept; expect the update to fail',
  },
  {
    id: 'ec2-instance-placement-az-and-id',
    file: 'src/provisioning/providers/ec2/instance-support.ts',
    subject: 'AWS::EC2::Instance: Placement.AvailabilityZone beside AvailabilityZoneId',
    kind: 'plan-time',
    measuredOn: '2026-12-05',
    evidence: '#7768',
    remeasure: 'a CREATE change set declaring both; expect the same InvalidParameterCombination',
  },
  {
    id: 'ec2-instance-ssm-associations',
    file: 'src/provisioning/providers/ec2/instance-support.ts',
    subject: 'AWS::EC2::Instance: SsmAssociations with 2+ documents or no IamInstanceProfile',
    kind: 'plan-time',
    measuredOn: '2026-11-02',
    evidence: '#5630',
    remeasure: 'a CREATE change set per shape; expect each to fail',
  },
  {
    id: 'ec2-instance-update-shape-guards',
    file: 'src/provisioning/providers/ec2/instance-update-guards.ts',
    subject: 'AWS::EC2::Instance: CreditSpecification non-object / CPUCredits non-string / Monitoring non-boolean on update',
    kind: 'plan-time',
    measuredOn: '2026-12-10',
    evidence: '#7946',
    remeasure: 'an UPDATE per malformed value; expect template validation to refuse it',
  },
  {
    id: 'ec2-sg-ingress-ip-protocol',
    file: 'src/provisioning/providers/ec2/sg-support.ts',
    subject: 'AWS::EC2::SecurityGroupIngress: IpProtocol absent or invalid',
    kind: 'plan-time',
    measuredOn: '2026-12-02',
    evidence: '#7580',
    remeasure: 'a CREATE change set without IpProtocol; expect the required-property refusal',
  },
  {
    id: 'ec2-sg-inline-ip-protocol',
    file: 'src/provisioning/providers/ec2/sg-support.ts',
    subject: 'AWS::EC2::SecurityGroup: an inline rule without a usable IpProtocol',
    kind: 'plan-time',
    measuredOn: '2026-12-02',
    evidence: '#7580',
    remeasure: 'a CREATE change set with an inline rule lacking IpProtocol; expect EC2 to refuse it',
  },
  {
    id: 'ecs-trusted-execution-non-object',
    file: 'src/provisioning/providers/ecs/cluster-task-definition.ts',
    subject: 'AWS::ECS::TaskDefinition: TrustedExecutionConfiguration that is not an object',
    kind: 'plan-time',
    measuredOn: '2026-11-14',
    evidence: '#6301',
    remeasure: 'a change set declaring a string for it; expect the refusal',
  },
  {
    id: 'ecs-service-empty-struct',
    file: 'src/provisioning/providers/ecs/service-create.ts',
    subject: 'AWS::ECS::Service: an empty nested struct',
    kind: 'plan-time',
    measuredOn: '2026-12-08',
    evidence: '#7880',
    remeasure: 'an UPDATE declaring the struct as {}; expect the refusal',
  },
  {
    id: 'ecs-deployment-circuit-breaker-required',
    file: 'src/provisioning/providers/ecs/service-update.ts',
    subject: 'AWS::ECS::Service: DeploymentCircuitBreaker without Rollback',
    kind: 'plan-time',
    measuredOn: '2026-08-13',
    evidence: '#1802',
    remeasure: 'an UPDATE declaring the breaker without Rollback; expect "required key [Rollback] not found"',
  },
  {
    id: 'efs-provisioned-throughput-missing',
    file: 'src/provisioning/providers/efs/file-system.ts',
    subject: 'AWS::EFS::FileSystem: ThroughputMode provisioned without ProvisionedThroughputInMibps',
    kind: 'plan-time',
    measuredOn: null,
    evidence: '#8006',
    remeasure: 'an UPDATE to provisioned without the member; expect the refusal',
  },
  {
    id: 'emr-policy-block-not-object-create',
    file: 'src/provisioning/providers/emr-cluster/create.ts',
    subject: 'AWS::EMR::Cluster: ManagedScalingPolicy / AutoTerminationPolicy that is not an object (create)',
    kind: 'plan-time',
    measuredOn: '2026-12-09',
    evidence: '#7946',
    remeasure: 'a CREATE change set with a string for each; expect the refusal',
  },
  {
    id: 'emr-monitoring-unknown-key',
    file: 'src/provisioning/providers/emr-cluster/shared.ts',
    subject: 'AWS::EMR::Cluster: an unknown MonitoringConfiguration key',
    kind: 'plan-time',
    measuredOn: '2026-12-09',
    evidence: '#7946',
    remeasure: 'a CREATE change set with an unknown key; expect the template rejected',
  },
  {
    id: 'emr-managed-scaling-no-compute-limits',
    file: 'src/provisioning/providers/emr-cluster/update.ts',
    subject: 'AWS::EMR::Cluster: ManagedScalingPolicy without ComputeLimits (update)',
    kind: 'plan-time',
    measuredOn: '2026-12-10',
    evidence: '#7683',
    remeasure: 'an UPDATE declaring the policy without ComputeLimits; expect "input null or empty"',
  },
  {
    id: 'emr-managed-scaling-unbuildable',
    file: 'src/provisioning/providers/emr-cluster/update.ts',
    subject: 'AWS::EMR::Cluster: ManagedScalingPolicy declared with nothing to put (update)',
    kind: 'plan-time',
    measuredOn: '2026-12-10',
    evidence: '#7946',
    remeasure: 'an UPDATE declaring an empty ManagedScalingPolicy; expect the update to fail with the live policy kept',
  },
  {
    id: 'emr-policy-block-not-object-update',
    file: 'src/provisioning/providers/emr-cluster/update.ts',
    subject: 'AWS::EMR::Cluster: ManagedScalingPolicy / AutoTerminationPolicy that is not an object (update)',
    kind: 'plan-time',
    measuredOn: '2026-12-09',
    evidence: '#7946',
    remeasure: 'an UPDATE with a string for each; expect the refusal',
  },
  {
    id: 'firehose-msk-read-from-timestamp',
    file: 'src/provisioning/providers/firehose/describe-to-cfn.ts',
    subject: 'AWS::KinesisFirehose::DeliveryStream: MSK ReadFromTimestamp that is not epoch milliseconds',
    kind: 'plan-time',
    measuredOn: '2026-11-02',
    evidence: '#5636',
    remeasure: 'a CREATE change set with an ISO date-time; expect the refusal',
  },
  {
    id: 'firehose-destination-type-switch',
    file: 'src/provisioning/providers/firehose/update.ts',
    subject: 'AWS::KinesisFirehose::DeliveryStream: switching destination type to or from HttpEndpoint',
    kind: 'plan-time',
    measuredOn: '2026-12-01',
    evidence: '#7538',
    remeasure: 'an UPDATE switching the destination type; expect "not supported at this time"',
  },
  {
    id: 'iam-instance-profile-roles',
    file: 'src/provisioning/providers/iam-instance-profile-roles.ts',
    subject: 'AWS::IAM::InstanceProfile: Roles absent',
    kind: 'plan-time',
    measuredOn: '2026-12-02',
    evidence: '#7580',
    remeasure: 'a CREATE change set for an InstanceProfile without Roles; expect "Required property [Roles] not found"',
  },
  {
    id: 'iam-policy-targets-not-list',
    file: 'src/provisioning/providers/iam-policy/create.ts',
    subject: 'AWS::IAM::Policy: Users / Roles / Groups that is not a list',
    kind: 'plan-time',
    measuredOn: null,
    evidence: '#8006',
    remeasure: 'a CREATE change set with a string for Roles; expect the refusal',
  },
  {
    id: 'kinesis-provisioned-without-shardcount',
    file: 'src/provisioning/providers/kinesis/create.ts',
    subject: 'AWS::Kinesis::Stream: PROVISIONED mode without ShardCount (create)',
    kind: 'plan-time',
    measuredOn: '2026-12-03',
    evidence: '#7619',
    remeasure: 'a CREATE change set with StreamMode PROVISIONED and no ShardCount; expect the refusal',
  },
  {
    id: 'kinesis-update-provisioned-without-shardcount',
    file: 'src/provisioning/providers/kinesis/update.ts',
    subject: 'AWS::Kinesis::Stream: PROVISIONED mode without ShardCount (update)',
    kind: 'plan-time',
    measuredOn: '2026-12-01',
    evidence: '#7538',
    remeasure: 'an UPDATE to PROVISIONED without ShardCount; expect the refusal',
  },
  {
    id: 'lambda-esm-kafka-consumption-mode',
    file: 'src/provisioning/providers/lambda-eventsource/consumption-mode.ts',
    subject: 'AWS::Lambda::EventSourceMapping: removing a Kafka { ConsumerGroupId, ConsumptionMode: Queue } block',
    kind: 'runtime',
    measuredOn: '2026-12-09',
    evidence: '#7683',
    remeasure: 'an UPDATE removing the block; expect the replace create-first to 409 and roll back',
  },
  {
    id: 'lambda-esm-kafka-queues-removal',
    file: 'src/provisioning/providers/lambda-eventsource/update.ts',
    subject: 'AWS::Lambda::EventSourceMapping: removing a Kafka config block that names a ConsumerGroupId',
    kind: 'runtime',
    measuredOn: '2026-12-01',
    evidence: '#7538',
    remeasure: 'an UPDATE removing the block; expect the re-create to 409 and roll back',
  },
  {
    id: 'lambda-esm-queues-topics-change',
    file: 'src/provisioning/providers/lambda-eventsource/update.ts',
    subject: 'AWS::Lambda::EventSourceMapping: Queues / Topics changed',
    kind: 'plan-time',
    measuredOn: '2026-10-26',
    evidence: '#5356',
    remeasure: 'an UPDATE changing Topics on a self-managed Kafka mapping; expect "can not be updated"',
  },
  {
    id: 'lambda-function-capacity-provider-members',
    file: 'src/provisioning/providers/lambda-function/shared.ts',
    subject: 'AWS::Lambda::Function: capacity-provider members without CapacityProviderConfig',
    kind: 'plan-time',
    measuredOn: '2026-11-02',
    evidence: '#5637',
    remeasure: 'a change set declaring them without it; expect the refusal',
  },
  {
    id: 'lambda-microvm-image-shape',
    file: 'src/provisioning/providers/lambda-microvm-image-shape.ts',
    subject: 'Lambda MicroVM image: malformed declared values (non-integer, wrong shape)',
    kind: 'plan-time',
    measuredOn: '2026-12-10',
    evidence: '#7946',
    remeasure: 'a change set declaring each malformed MicroVM image value; expect each refused',
  },
  {
    id: 'lambda-url-auth-type',
    file: 'src/provisioning/providers/lambda-url-provider.ts',
    subject: 'AWS::Lambda::Url: AuthType absent on create and update',
    kind: 'plan-time',
    measuredOn: '2026-12-02',
    evidence: '#7571',
    remeasure: 'a change set for a Url without AuthType; expect "Required property [AuthType] not found"',
  },
  {
    id: 'logs-retention-in-days-shape',
    file: 'src/provisioning/providers/logs-loggroup/shared.ts',
    subject: 'AWS::Logs::LogGroup: RetentionInDays null, false, 0 or non-integer',
    kind: 'plan-time',
    measuredOn: '2026-09-14',
    evidence: '#2698',
    remeasure: 'a change set with each value; expect each refused',
  },
  {
    id: 'rds-instance-az-change-provider',
    file: 'src/provisioning/providers/rds-provider.ts',
    subject: 'AWS::RDS::DBInstance: a changed AvailabilityZone',
    kind: 'plan-time',
    measuredOn: '2026-11-02',
    evidence: '#5640',
    remeasure: 'update the AvailabilityZone of a DBInstance; expect the update refused',
  },
  {
    id: 'rds-backup-replication-restart-no-kms',
    file: 'src/provisioning/providers/rds/backup-replication-guard.ts',
    subject: 'AWS::RDS::DBInstance: restarting backup replication without a KMS key on an encrypted instance',
    kind: 'plan-time',
    measuredOn: '2026-12-01',
    evidence: '#7538',
    remeasure: 'an UPDATE removing AutomaticBackupReplicationKmsKeyId; expect the update to fail and roll back',
  },
  {
    id: 'rds-cluster-restore-shape',
    file: 'src/provisioning/providers/rds/cluster-restore.ts',
    subject: 'AWS::RDS::DBCluster: restore keys (unparsable RestoreToTime, both point-in-time sources)',
    kind: 'plan-time',
    measuredOn: '2026-11-02',
    evidence: '#5639',
    remeasure: 'a CREATE change set per shape; expect each refused',
  },
  {
    id: 'rds-cluster-engine-lifecycle-change',
    file: 'src/provisioning/providers/rds/cluster-update.ts',
    subject: 'AWS::RDS::DBCluster: EngineLifecycleSupport changed',
    kind: 'plan-time',
    measuredOn: '2026-11-02',
    evidence: '#5639',
    remeasure: 'an UPDATE changing it; expect "cannot be modified"',
  },
  {
    id: 'rds-cluster-global-cluster-id-change',
    file: 'src/provisioning/providers/rds/cluster-update.ts',
    subject: 'AWS::RDS::DBCluster: GlobalClusterIdentifier added or changed',
    kind: 'plan-time',
    measuredOn: '2026-11-02',
    evidence: '#5639',
    remeasure: 'an UPDATE changing GlobalClusterIdentifier; expect the update to fail',
  },
  {
    id: 'rds-instance-backup-replication-misuse',
    file: 'src/provisioning/providers/rds/instance-members.ts',
    subject: 'AWS::RDS::DBInstance: AutomaticBackupReplication* misuse (no Region, or Retention with BackupRetentionPeriod 0)',
    kind: 'plan-time',
    measuredOn: '2026-11-02',
    evidence: '#5640',
    remeasure: 'a change set per misuse; expect each refused',
  },
  {
    id: 'rds-instance-pitr-shape',
    file: 'src/provisioning/providers/rds/instance-pitr.ts',
    subject: 'AWS::RDS::DBInstance: point-in-time restore shapes (unparsable RestoreTime, schema types)',
    kind: 'plan-time',
    measuredOn: '2026-11-02',
    evidence: '#5640',
    remeasure: 'a CREATE change set per shape; expect each refused',
  },
  {
    id: 'rds-instance-az-change',
    file: 'src/provisioning/providers/rds/instance-update.ts',
    subject: 'AWS::RDS::DBInstance: an AvailabilityZone change ModifyDBInstance cannot apply',
    kind: 'plan-time',
    measuredOn: '2026-11-02',
    evidence: '#5640',
    remeasure: 'an UPDATE changing AvailabilityZone; expect the update refused',
  },
  {
    id: 'rds-read-replica-source-change',
    file: 'src/provisioning/providers/rds/read-replica.ts',
    subject: 'AWS::RDS::DBInstance: SourceDBInstanceIdentifier added or changed on an existing instance',
    kind: 'plan-time',
    measuredOn: '2026-11-02',
    evidence: '#5640',
    remeasure: 'an UPDATE adding a source; expect "Resource is immutable"',
  },
  {
    id: 'route53-record-set-group-shapes',
    file: 'src/provisioning/providers/route53/create-preflight.ts',
    subject: 'AWS::Route53::RecordSetGroup: zone key on RecordSets, both or neither zone, empty RecordSets',
    kind: 'plan-time',
    measuredOn: '2026-11-18',
    evidence: '#6540',
    remeasure: 'a CREATE change set per shape; expect each refused',
  },
  {
    id: 's3-bucket-empty-object-lock',
    file: 'src/provisioning/providers/s3-bucket/apply-inventory-replication.ts',
    subject: 'AWS::S3::Bucket: empty ObjectLockConfiguration / Rule / RedirectRule structs',
    kind: 'plan-time',
    measuredOn: '2026-12-08',
    evidence: '#7868',
    remeasure: 'an UPDATE declaring each as {}; expect MalformedXML',
  },
  {
    id: 'undeclared-property-refusal',
    file: 'src/provisioning/undeclared-properties.ts',
    subject: 'any type: a property the type does not declare',
    kind: 'plan-time',
    measuredOn: '2026-12-02',
    evidence: '#7573',
    remeasure: 'a change set with one undeclared top-level key added; expect the template refused',
  },
  {
    id: 'lambda-esm-bisect-leave-provisioned',
    file: 'src/provisioning/providers/lambda-eventsource/update.ts',
    subject: 'AWS::Lambda::EventSourceMapping (Kafka): removing BisectBatchOnFunctionError: true in the update that removes ProvisionedPollerConfig',
    kind: 'runtime',
    measuredOn: null,
    evidence: '#7727',
    remeasure: 'Kafka ESM with BisectBatchOnFunctionError true and ProvisionedPollerConfig; one UPDATE removing both',
  },
  {
    id: 'rds-engine-lifecycle-support-change',
    file: 'src/provisioning/providers/rds/instance-members.ts',
    subject: 'AWS::RDS::DBInstance / DBCluster: EngineLifecycleSupport changed, added or removed on an existing resource',
    kind: 'runtime',
    measuredOn: '2026-12-10',
    evidence: '#8006',
    remeasure: 'DB instance with EngineLifecycleSupport open-source-rds-extended-support-disabled; UPDATE removing it (and one changing it)',
  },
  {
    id: 'sns-fifo-throughput-scope-removal',
    file: 'src/provisioning/providers/sns-topic/update.ts',
    subject: 'AWS::SNS::Topic (FIFO): FifoThroughputScope removed',
    kind: 'runtime',
    measuredOn: '2026-12-10',
    evidence: '#8006',
    remeasure: 'FIFO topic with FifoThroughputScope MessageGroup (and Topic); UPDATE removing it; expect Invalid FifoThroughputScope: null',
  },
];
