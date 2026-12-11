import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS,
  RETRYABLE_ERROR_MESSAGE_PATTERNS,
  isIamPropagationError,
  isRetryableTransientError,
} from '../../../src/deployment/retryable-errors.js';

/**
 * The fresh-role consumer ledger (go-to-k/cdkd#8049).
 *
 * The class: a create that validates a same-stack IAM role by acting through
 * it (assuming it, or delivering a test message as it) is refused while the
 * role propagates. CloudFormation's own latency hides the window; cdkd issues
 * the create about a second after the role's, so every such consumer needs its
 * refusal wording in the retry table or the first deploy fails.
 *
 * The population is every registry type with a role-valued property (see
 * `ROLE_KEY`, at any depth, typed as a string), read from the
 * registry snapshot the generators use. Each type is either a MEASURED row
 * below -- created live against a seconds-old role, its refusal wordings (if
 * any) in the retry table -- or a line of {@link BASELINE_FILE}, which names
 * its role paths for whoever measures it. A schema refresh adding a
 * role-bearing type, or a role path to a measured type, fails here, naming
 * it. A row may also name a type outside the population (a role reached
 * indirectly), so long as the registry knows the type.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const REGISTRY = resolve(REPO, 'tests/fixtures/cfn-registry-scalar-types.json');
const BASELINE_FILE = 'scripts/fresh-role-consumer-unmeasured-baseline.txt';

interface MeasuredConsumer {
  readonly type: string;
  /**
   * The role paths the measurement covered, exactly as the population walk
   * prints them (`''` for a type outside the population): a role property the
   * schema adds later fails the ledger instead of riding on the old row.
   */
  readonly paths: string;
  /**
   * Each refusal wording's anchor, verbatim from the retry table. Empty for a
   * type measured to create against a seconds-old role without a refusal.
   */
  readonly anchors: readonly string[];
  /**
   * `iam` when the anchor is in the IAM-propagation table (the dense retry
   * grid); `generic` when it sits in the ordinary transient table.
   */
  readonly cadence: 'iam' | 'generic';
}

const MEASURED: readonly MeasuredConsumer[] = [
  // #8049: test notification published as RoleARN, both routes.
  {
    type: 'AWS::AutoScaling::LifecycleHook',
    paths: 'RoleARN',
    anchors: ['Unable to publish test message to notification target'],
    cadence: 'iam',
  },
  {
    type: 'AWS::AutoScaling::AutoScalingGroup',
    paths: 'LifecycleHookSpecificationList[].RoleARN ServiceLinkedRoleARN',
    anchors: ['Unable to publish test message to notification target'],
    cadence: 'iam',
  },
  {
    type: 'AWS::Lambda::Function',
    paths: 'Role',
    anchors: ['cannot be assumed', 'role defined for the function'],
    cadence: 'iam',
  },
  // #7918 for the second wording.
  {
    type: 'AWS::KinesisFirehose::DeliveryStream',
    paths: 'AmazonOpenSearchServerlessDestinationConfiguration.RoleARN AmazonOpenSearchServerlessDestinationConfiguration.S3Configuration.RoleARN AmazonOpenSearchServerlessDestinationConfiguration.VpcConfiguration.RoleARN AmazonopensearchserviceDestinationConfiguration.RoleARN AmazonopensearchserviceDestinationConfiguration.S3Configuration.RoleARN AmazonopensearchserviceDestinationConfiguration.VpcConfiguration.RoleARN DatabaseSourceConfiguration.DatabaseSourceAuthenticationConfiguration.SecretsManagerConfiguration.RoleARN ElasticsearchDestinationConfiguration.RoleARN ElasticsearchDestinationConfiguration.S3Configuration.RoleARN ElasticsearchDestinationConfiguration.VpcConfiguration.RoleARN ExtendedS3DestinationConfiguration.DataFormatConversionConfiguration.SchemaConfiguration.RoleARN ExtendedS3DestinationConfiguration.RoleARN ExtendedS3DestinationConfiguration.S3BackupConfiguration.RoleARN HttpEndpointDestinationConfiguration.RoleARN HttpEndpointDestinationConfiguration.S3Configuration.RoleARN HttpEndpointDestinationConfiguration.SecretsManagerConfiguration.RoleARN IcebergDestinationConfiguration.RoleARN IcebergDestinationConfiguration.S3Configuration.RoleARN KinesisStreamSourceConfiguration.RoleARN MSKSourceConfiguration.AuthenticationConfiguration.RoleARN RedshiftDestinationConfiguration.RoleARN RedshiftDestinationConfiguration.S3BackupConfiguration.RoleARN RedshiftDestinationConfiguration.S3Configuration.RoleARN RedshiftDestinationConfiguration.SecretsManagerConfiguration.RoleARN S3DestinationConfiguration.RoleARN SnowflakeDestinationConfiguration.RoleARN SnowflakeDestinationConfiguration.S3Configuration.RoleARN SnowflakeDestinationConfiguration.SecretsManagerConfiguration.RoleARN SnowflakeDestinationConfiguration.SnowflakeRoleConfiguration.SnowflakeRole SplunkDestinationConfiguration.S3Configuration.RoleARN SplunkDestinationConfiguration.SecretsManagerConfiguration.RoleARN',
    anchors: [
      'Firehose is unable to assume role',
      'Ensure that the provided IAM role associated with firehose is not deleted',
    ],
    cadence: 'iam',
  },
  // #6559
  {
    type: 'AWS::IoT::TopicRule',
    paths: 'TopicRulePayload.Actions[].CloudwatchAlarm.RoleArn TopicRulePayload.Actions[].CloudwatchLogs.RoleArn TopicRulePayload.Actions[].CloudwatchMetric.RoleArn TopicRulePayload.Actions[].DynamoDB.RoleArn TopicRulePayload.Actions[].DynamoDBv2.RoleArn TopicRulePayload.Actions[].Elasticsearch.RoleArn TopicRulePayload.Actions[].Firehose.RoleArn TopicRulePayload.Actions[].Http.Auth.Sigv4.RoleArn TopicRulePayload.Actions[].InfluxDB.RoleArn TopicRulePayload.Actions[].IotAnalytics.RoleArn TopicRulePayload.Actions[].IotEvents.RoleArn TopicRulePayload.Actions[].IotSiteWise.RoleArn TopicRulePayload.Actions[].Kinesis.RoleArn TopicRulePayload.Actions[].Location.RoleArn TopicRulePayload.Actions[].OpenSearch.RoleArn TopicRulePayload.Actions[].Republish.RoleArn TopicRulePayload.Actions[].S3.RoleArn TopicRulePayload.Actions[].Sns.RoleArn TopicRulePayload.Actions[].Sqs.RoleArn TopicRulePayload.Actions[].StepFunctions.RoleArn TopicRulePayload.Actions[].Timestream.RoleArn TopicRulePayload.ErrorAction.CloudwatchAlarm.RoleArn TopicRulePayload.ErrorAction.CloudwatchLogs.RoleArn TopicRulePayload.ErrorAction.CloudwatchMetric.RoleArn TopicRulePayload.ErrorAction.DynamoDB.RoleArn TopicRulePayload.ErrorAction.DynamoDBv2.RoleArn TopicRulePayload.ErrorAction.Elasticsearch.RoleArn TopicRulePayload.ErrorAction.Firehose.RoleArn TopicRulePayload.ErrorAction.Http.Auth.Sigv4.RoleArn TopicRulePayload.ErrorAction.InfluxDB.RoleArn TopicRulePayload.ErrorAction.IotAnalytics.RoleArn TopicRulePayload.ErrorAction.IotEvents.RoleArn TopicRulePayload.ErrorAction.IotSiteWise.RoleArn TopicRulePayload.ErrorAction.Kinesis.RoleArn TopicRulePayload.ErrorAction.Location.RoleArn TopicRulePayload.ErrorAction.OpenSearch.RoleArn TopicRulePayload.ErrorAction.Republish.RoleArn TopicRulePayload.ErrorAction.S3.RoleArn TopicRulePayload.ErrorAction.Sns.RoleArn TopicRulePayload.ErrorAction.Sqs.RoleArn TopicRulePayload.ErrorAction.StepFunctions.RoleArn TopicRulePayload.ErrorAction.Timestream.RoleArn',
    anchors: ['AWS IoT (iot.amazonaws.com) is unable to assume role'],
    cadence: 'iam',
  },
  // #6573
  {
    type: 'AWS::DataSync::LocationS3',
    paths: 'S3Config.BucketAccessRoleArn',
    anchors: [
      'DataSync service was unable to perform sts:AssumeRole',
      'DataSync location access test failed',
    ],
    cadence: 'iam',
  },
  // #6845
  {
    type: 'AWS::Budgets::BudgetsAction',
    paths: 'Definition.IamActionDefinition.Roles[] ExecutionRoleArn',
    anchors: ['Budgets permission required to assume [ExecutionRole'],
    cadence: 'iam',
  },
  // #7808
  {
    type: 'AWS::DLM::LifecyclePolicy',
    paths: 'ExecutionRoleArn',
    anchors: [
      'The selected IAM role does not have permission to perform one or more of the requested actions',
    ],
    cadence: 'iam',
  },
  {
    type: 'AWS::Glue::Crawler',
    paths: 'Role',
    anchors: [
      'is unable to assume provided role',
      'is unable to assume the role',
      'security token included in the request is invalid. (Service:',
    ],
    cadence: 'iam',
  },
  {
    type: 'AWS::CloudTrail::Trail',
    paths: 'CloudWatchLogsRoleArn',
    anchors: ['Verify in IAM that the role has adequate trust relationships'],
    cadence: 'iam',
  },
  // #794
  {
    type: 'AWS::RDS::DBInstance',
    paths: 'AssociatedRoles[].RoleArn MonitoringRoleArn',
    anchors: ['required permissions for: ENHANCED_MONITORING'],
    cadence: 'iam',
  },
  // #805
  {
    type: 'AWS::ECS::CapacityProvider',
    paths: 'ManagedInstancesProvider.InfrastructureRoleArn',
    anchors: ['Caught ServiceAccessDeniedException'],
    cadence: 'iam',
  },
  // #3174, #3227
  {
    type: 'AWS::Lambda::CapacityProvider',
    paths: 'PermissionsConfig.CapacityProviderOperatorRoleArn',
    anchors: [
      "The operator role is invalid or doesn't have sufficient permissions",
      "doesn't have permission to perform ec2:DescribeSecurityGroups",
    ],
    cadence: 'iam',
  },
  // #6775
  {
    type: 'AWS::Lambda::NetworkConnector',
    paths: 'OperatorRole',
    anchors: [
      "The operator role is invalid or doesn't have sufficient permissions",
      'due to invalid ConnectorOperatorRole permissions',
    ],
    cadence: 'iam',
  },
  {
    type: 'AWS::CodeDeploy::DeploymentGroup',
    paths: 'ServiceRoleArn',
    anchors: ['permissions required to assume the role'],
    cadence: 'iam',
  },
  // #2901, #5809 (`SmsConfiguration.SnsCallerArn`).
  {
    type: 'AWS::Cognito::UserPool',
    paths: 'SmsConfiguration.EumsSms.CallerArn SmsConfiguration.SnsCallerArn',
    anchors: ['does not have a trust relationship allowing', 'does not have permission to publish with SNS'],
    cadence: 'iam',
  },
  // #6081 for the managed-rule wording.
  {
    type: 'AWS::StepFunctions::StateMachine',
    paths: 'RoleArn',
    anchors: [
      'authorized to assume the provided role',
      'not authorized to access the Log Destination',
      'is not authorized to create managed-rule',
    ],
    cadence: 'iam',
  },
  {
    type: 'AWS::Glue::Job',
    paths: 'Role',
    anchors: ['is unable to assume provided role'],
    cadence: 'iam',
  },
  {
    type: 'AWS::CodeBuild::Project',
    paths: 'BuildBatchConfig.ServiceRole ResourceAccessRole ServiceRole Triggers.PullRequestBuildPolicy.ApproverRoles[]',
    anchors: ['Trusted Entity'],
    cadence: 'iam',
  },
  // The instance profile of `JobFlowRole`, propagating to EMR.
  {
    type: 'AWS::EMR::Cluster',
    paths: 'AutoScalingRole JobFlowRole PlacementGroupConfigs[].InstanceRole ServiceRole',
    anchors: ['Invalid InstanceProfile', 'Failed to authorize instance profile'],
    cadence: 'iam',
  },
  // The test delivery CloudWatch Logs sends through `RoleArn`.
  {
    type: 'AWS::Logs::SubscriptionFilter',
    paths: 'RoleArn',
    anchors: ['Could not deliver test message'],
    cadence: 'generic',
  },
  // #1160: the delivery-status feedback roles.
  {
    type: 'AWS::SNS::Topic',
    paths: 'DeliveryStatusLogging[].FailureFeedbackRoleArn DeliveryStatusLogging[].SuccessFeedbackRoleArn',
    anchors: ['is not a valid role to allow SNS'],
    cadence: 'iam',
  },
  // #5661
  {
    type: 'AWS::ECS::Gateway',
    paths: 'InfrastructureRoleArn',
    anchors: [
      'Could not assume the infrastructure role',
      'AWS was not able to validate the provided access credentials (Service: Ecs,',
    ],
    cadence: 'iam',
  },
];

type ScalarTree = { readonly [key: string]: ScalarTree | string };

function registryTypes(): Record<string, ScalarTree> {
  const parsed = JSON.parse(readFileSync(REGISTRY, 'utf8')) as { types?: Record<string, ScalarTree> };
  if (!parsed.types || Object.keys(parsed.types).length === 0) {
    throw new Error(`${REGISTRY} has no "types" map`);
  }
  return parsed.types;
}

/**
 * A key naming a role, or a list of roles (`Role`, `RoleArn`, `IamRoles`,
 * `RoleArns`, `ExecutionRoleARN`, `IamRoleForIdentityCenterApplicationArn`),
 * or a property that takes a role under
 * another name (API Gateway's `Credentials` / `CredentialsArn`, Cognito's
 * `SnsCallerArn`).
 *
 * The population's limit: only paths the snapshot types as a single string
 * scalar (`'s'`), and only names this pattern matches. A role property typed
 * as a union, or named otherwise, and a consumer reached through an instance
 * profile (EC2, EMR) rather than a role property, are outside it: such a type
 * enters the ledger only as a MEASURED row someone adds by hand.
 */
const ROLE_KEY = /(roles?(arns?)?|role\w*arns?|credentials(arn)?|callerarn)$/i;

/**
 * Every string-typed property path whose key names a role, `[]` / `{}` for an
 * array or map item (a list of role ARNs is `Key[]`).
 */
function rolePaths(node: ScalarTree, prefix = '', parentKey = ''): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(node)) {
    const isItem = key === '[]' || key === '{}';
    const path = isItem ? `${prefix}${key}` : prefix ? `${prefix}.${key}` : key;
    // An item takes the name of the property holding it.
    const named = isItem ? parentKey : key;
    if (typeof value !== 'string') out.push(...rolePaths(value, path, named));
    else if (value === 's' && ROLE_KEY.test(named)) out.push(path);
  }
  return out.sort();
}

function readBaseline(): Map<string, string> {
  const rows = new Map<string, string>();
  for (const line of readFileSync(resolve(REPO, BASELINE_FILE), 'utf8').split('\n')) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    const [type, ...paths] = line.trim().split(/\s+/);
    if (rows.has(type!)) throw new Error(`${BASELINE_FILE} lists ${type} twice`);
    rows.set(type!, paths.join(' '));
  }
  return rows;
}

describe('fresh-role consumer ledger (#8049)', () => {
  const types = registryTypes();
  const population = new Map(
    Object.keys(types)
      .sort()
      .map((type) => [type, rolePaths(types[type]!).join(' ')] as const)
      .filter(([, paths]) => paths !== '')
  );

  it('derives a population that holds the known role consumers', () => {
    // A vacuity guard on the walk: these three carry a role at the top level,
    // inside an array, and inside a nested struct.
    expect(population.get('AWS::AutoScaling::LifecycleHook')).toBe('RoleARN');
    expect(population.get('AWS::AutoScaling::AutoScalingGroup')).toContain(
      'LifecycleHookSpecificationList[].RoleARN'
    );
    expect(population.get('AWS::DataSync::LocationS3')).toBe('S3Config.BucketAccessRoleArn');
    // A list of role ARNs, and a role under another name.
    expect(population.get('AWS::Redshift::Cluster')).toContain('IamRoles[]');
    expect(population.get('AWS::Cognito::UserPool')).toContain('SmsConfiguration.SnsCallerArn');
    expect(population.size).toBeGreaterThan(100);
  });

  it('names each measured type once, and only types the registry knows', () => {
    const seen = MEASURED.map((row) => row.type);
    expect(new Set(seen).size).toBe(seen.length);
    for (const type of seen) expect(Object.keys(types)).toContain(type);
  });

  it('records, for each measured type, exactly the role paths the registry gives it', () => {
    const drift = MEASURED.filter((row) => row.paths !== (population.get(row.type) ?? '')).map(
      (row) => `${row.type}: recorded "${row.paths}", registry "${population.get(row.type) ?? ''}"`
    );
    expect(drift, 'measure the new role paths, then record them on the row').toEqual([]);
  });

  it.each(MEASURED.flatMap((row) => row.anchors.map((anchor) => [row.type, anchor, row.cadence] as const)))(
    '%s: "%s" is retried (%s cadence)',
    (_type, anchor, cadence) => {
      expect(RETRYABLE_ERROR_MESSAGE_PATTERNS).toContain(anchor);
      // The anchor inside a service-shaped sentence, as AWS relays it.
      const message = `CREATE failed for R: ${anchor} arn:aws:iam::111122223333:role/R. (Service: X, Status Code: 400)`;
      expect(isRetryableTransientError(new Error(message), message)).toBe(true);
      expect(IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS.includes(anchor)).toBe(cadence === 'iam');
      if (cadence === 'iam') expect(isIamPropagationError(message)).toBe(true);
    }
  );

  it(`lists every other role-bearing type, and only those, in ${BASELINE_FILE}`, () => {
    const measured = new Set(MEASURED.map((row) => row.type));
    const expected = [...population].filter(([type]) => !measured.has(type));
    const baseline = readBaseline();
    const missing = expected
      .filter(([type, paths]) => baseline.get(type) !== paths)
      .map(([type, paths]) => `${type} ${paths}`);
    const stale = [...baseline.keys()].filter(
      (type) => measured.has(type) || !population.has(type)
    );
    expect(
      { missing, stale },
      `measure each MISSING type against a seconds-old role and add its MEASURED row (its ` +
        `refusal wordings, which join the retry table, or none when the create succeeded), or ` +
        `add its line to ${BASELINE_FILE} as printed; drop each STALE line (measured, or no ` +
        `longer role-bearing).`
    ).toEqual({ missing: [], stale: [] });
  });
});
