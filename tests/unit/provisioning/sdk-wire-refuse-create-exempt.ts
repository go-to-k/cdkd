/**
 * go-to-k/cdkd#7627: the create probes of `sdk-wire-harness.ts` whose
 * `refuseCreate` may disagree with `create()` (`refuseCreateMismatch`), as
 * `<resource type> <bag name> <probe label>` -> why. Exact: a key the probe no
 * longer reports fails, so a fixed entry must leave the list.
 */
/**
 * `AWS::DynamoDB::GlobalTable` probes whose refusal `create()` makes only
 * after `await client.config.region()` (the GSI translation, SSE, the replica
 * settings): a synchronous `refuseCreate` cannot read the region, so these
 * still refuse after the delete until the async pre-flight hook of
 * go-to-k/cdkd#7632 lands. `<bag> <probe label>`.
 */
const GLOBAL_TABLE_AFTER_REGION_READ = [
  'provisioned create-malformed:GlobalSecondaryIndexes',
  'provisioned create-malformed:SSESpecification',
  'provisioned create-malformed:SSESpecification.SSEEnabled',
  'provisioned create-malformed:Replicas.0.GlobalSecondaryIndexes.0.ContributorInsightsSpecification',
  'provisioned create-malformed:Replicas.0.GlobalSecondaryIndexes.0.ContributorInsightsSpecification.Enabled',
  'provisioned create-malformed:Replicas.0.GlobalSecondaryIndexes.0.ContributorInsightsSpecification.Mode',
  'provisioned create-malformed:Replicas.0.ContributorInsightsSpecification',
  'provisioned create-malformed:Replicas.0.ContributorInsightsSpecification.Enabled',
  'provisioned create-malformed:Replicas.0.ContributorInsightsSpecification.Mode',
  'provisioned create-malformed:Replicas.0.PointInTimeRecoverySpecification',
  'provisioned create-malformed:Replicas.0.PointInTimeRecoverySpecification.PointInTimeRecoveryEnabled',
  'provisioned create-malformed:Replicas.0.PointInTimeRecoverySpecification.RecoveryPeriodInDays',
  'provisioned create-malformed:Replicas.0.KinesisStreamSpecification',
  'provisioned create-malformed:Replicas.0.KinesisStreamSpecification.StreamArn',
  'provisioned create:Replicas.0.KinesisStreamSpecification.StreamArn',
  'provisioned create-malformed:Replicas.0.KinesisStreamSpecification.ApproximateCreationDateTimePrecision',
  'on-demand create-malformed:GlobalSecondaryIndexes',
  'on-demand create-malformed:Replicas.0.ReplicaStreamSpecification',
  'on-demand create-malformed:Replicas.0.ReplicaStreamSpecification.Tags',
  'on-demand create-malformed:Replicas.0.ReplicaStreamSpecification.Tags.0',
  'on-demand create-malformed:Replicas.0.ReplicaStreamSpecification.Tags.0.Key',
  'on-demand create:Replicas.0.ReplicaStreamSpecification.Tags.0.Key',
  'on-demand create-malformed:Replicas.0.ReplicaStreamSpecification.Tags.0.Value',
  'on-demand create:Replicas.0.ReplicaStreamSpecification.Tags.0.Value',
  'on-demand create-malformed:Replicas.0.ReplicaStreamSpecification.Tags.1',
  'on-demand create-malformed:Replicas.0.ReplicaStreamSpecification.Tags.1.Key',
  'on-demand create:Replicas.0.ReplicaStreamSpecification.Tags.1.Key',
  'on-demand create-malformed:Replicas.0.ReplicaStreamSpecification.Tags.1.Value',
  'on-demand create:Replicas.0.ReplicaStreamSpecification.Tags.1.Value',
  'single-region create-vary:Replicas.0.Region',
  'single-region create-malformed:Replicas.0.ResourcePolicy',
  'single-region create:Replicas.0.ResourcePolicy.PolicyDocument',
  'single-region create-malformed:Replicas.0.ReplicaStreamSpecification',
  'single-region create-malformed:Replicas.0.ReplicaStreamSpecification.ResourcePolicy',
  'single-region create:Replicas.0.ReplicaStreamSpecification.ResourcePolicy.PolicyDocument',
  'single-region create-malformed:Replicas.0.GlobalTableSettingsReplicationMode',
  'table-level create:Replicas',
  'table-level create-malformed:Replicas.0',
  'table-level create:Replicas.0',
  'table-level create-malformed:Replicas.0.GlobalTableSettingsReplicationMode',
  'table-level create:Replicas.0.GlobalTableSettingsReplicationMode',
  'table-level create-vary:Replicas.0.GlobalTableSettingsReplicationMode',
  'table-level provisioned create:Replicas',
  'table-level provisioned create-malformed:Replicas.0',
  'table-level provisioned create:Replicas.0',
  'table-level provisioned create-malformed:Replicas.0.GlobalTableSettingsReplicationMode',
  'table-level provisioned create:Replicas.0.GlobalTableSettingsReplicationMode',
  'table-level provisioned create-vary:Replicas.0.GlobalTableSettingsReplicationMode',
];

export const REFUSE_CREATE_EXEMPT: Readonly<Record<string, string>> = {
  ...Object.fromEntries(
    GLOBAL_TABLE_AFTER_REGION_READ.map((key) => [
      `AWS::DynamoDB::GlobalTable ${key}`,
      'refused after the region read, which a synchronous refuseCreate cannot make (go-to-k/cdkd#7632)',
    ])
  ),
  'AWS::Scheduler::Schedule every declared property create:Target':
    'a TypeError reading Target.EcsParameters, not a refusal: Target is required by the CloudFormation schema, so no template that validates omits it',
  'AWS::Scheduler::Schedule every declared property replay:create:Target':
    'the same TypeError on the state-replay pass: a record that validated carried Target',
};

/**
 * Types whose `create()` refuses a template before its first AWS call while
 * the provider does not implement `refuseCreate` yet (go-to-k/cdkd#7627 wires
 * them in batches) -> the batch. A wired type must leave the list, and a
 * listed type must still refuse something before its first call.
 */
export const REFUSE_CREATE_UNWIRED: Readonly<Record<string, string>> = {
  'AWS::ApiGateway::Authorizer': 'batch 4',
  'AWS::ApiGateway::Deployment': 'batch 4',
  'AWS::ApiGateway::Method': 'batch 4',
  'AWS::ApiGateway::Resource': 'batch 4',
  'AWS::ApiGateway::RestApi': 'batch 4',
  'AWS::ApiGateway::Stage': 'batch 4',
  'AWS::ApiGatewayV2::Api': 'batch 4',
  'AWS::ApiGatewayV2::Authorizer': 'batch 4',
  'AWS::ApiGatewayV2::Integration': 'batch 4',
  'AWS::ApiGatewayV2::Route': 'batch 4',
  'AWS::ApiGatewayV2::Stage': 'batch 4',
  'AWS::AppConfig::Environment': 'batch 4',
  'AWS::AppSync::ApiKey': 'batch 4',
  'AWS::AppSync::DataSource': 'batch 4',
  'AWS::AppSync::GraphQLApi': 'batch 4',
  'AWS::AppSync::GraphQLSchema': 'batch 4',
  'AWS::AppSync::Resolver': 'batch 4',
  'AWS::BedrockAgentCore::Evaluator': 'batch 4',
  'AWS::BedrockAgentCore::Runtime': 'batch 4',
  'AWS::Budgets::Budget': 'batch 4',
  'AWS::CertificateManager::Certificate': 'batch 4',
  'AWS::CloudFormation::Stack': 'batch 4',
  'AWS::CloudFront::CloudFrontOriginAccessIdentity': 'batch 4',
  'AWS::CloudFront::Distribution': 'batch 4',
  'AWS::CloudFront::OriginAccessControl': 'batch 4',
  'AWS::CloudTrail::Trail': 'batch 4',
  'AWS::CloudWatch::Alarm': 'batch 4',
  'AWS::CloudWatch::AnomalyDetector': 'batch 4',
  'AWS::CodeBuild::Project': 'batch 4',
  'AWS::CodeCommit::Repository': 'batch 4',
  'AWS::Cognito::UserPool': 'batch 4',
  'AWS::Connect::Instance': 'batch 4',
  'AWS::EMR::Cluster': 'batch 4',
  'AWS::EMR::InstanceFleetConfig': 'batch 4',
  'AWS::EMR::InstanceGroupConfig': 'batch 4',
  'AWS::Events::Archive': 'batch 4',
  'AWS::Events::EventBus': 'batch 4',
  'AWS::Events::Rule': 'batch 4',
  'AWS::GameLift::GameServerGroup': 'batch 4',
  'AWS::Lightsail::Alarm': 'batch 4',
  'AWS::Pipes::Pipe': 'batch 4',
  'AWS::Route53::HostedZone': 'batch 4',
  'AWS::Route53::RecordSet': 'batch 4',
  'AWS::Route53::RecordSetGroup': 'batch 4',
  'AWS::ServiceDiscovery::HttpNamespace': 'batch 4',
  'AWS::ServiceDiscovery::PrivateDnsNamespace': 'batch 4',
  'AWS::ServiceDiscovery::PublicDnsNamespace': 'batch 4',
  'AWS::ServiceDiscovery::Service': 'batch 4',
  'AWS::StepFunctions::StateMachine': 'batch 4',
  'AWS::WAFv2::WebACL': 'batch 4',
};

export const REFUSE_CREATE_EXEMPT_FILE = 'tests/unit/provisioning/sdk-wire-refuse-create-exempt.ts';

/** The exemptions of one bag, by probe label. */
export function refuseCreateExemptFor(
  resourceType: string,
  bagName: string
): Record<string, string> {
  const prefix = `${resourceType} ${bagName} `;
  return Object.fromEntries(
    Object.entries(REFUSE_CREATE_EXEMPT)
      .map(([key, why]) => [key.startsWith(prefix) ? key.slice(prefix.length) : '', why] as const)
      // A probe label opens with its kind: a bag name ending where another
      // starts (`table-level` / `table-level provisioned`) is not this bag.
      .filter(([label]) => /^(create|replay:)/.test(label))
  );
}
