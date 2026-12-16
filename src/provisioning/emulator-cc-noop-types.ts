/**
 * What AWS Emulator's Cloud Control does with a resource type cdkd sends it
 * (go-to-k/cdkd#8351). For many types `create-resource` reports SUCCESS with
 * an identifier while the service's own API then shows nothing, so cdkd
 * would report a resource created that the emulator does not hold.
 *
 * Both tables are MEASURED, never inferred: `cloudcontrol create-resource` on
 * the emulator SUCCEEDED, then the service's read API (the call each row
 * names) did or did not find the resource. A type an SDK provider serves
 * under `--aws-emulator` belongs in neither table; the unit test
 * `emulator-cc-noop-types.test.ts` fails on such a row, and on a type in both,
 * so a row is removed when its provider lands. Measured on AWS Emulator
 * 1.0.1237.
 *
 * A LEAF: no imports, so the deploy path pays nothing for it on real AWS.
 */

/** Stored without being created. */
export const EMULATOR_CC_NOOP_TYPES: ReadonlyMap<string, string> = new Map([
  ['AWS::ApiGateway::ApiKey', 'apigateway get-api-keys lists none'],
  ['AWS::ApiGateway::UsagePlan', 'apigateway get-usage-plans lists none'],
  ['AWS::AppConfig::Application', 'appconfig list-applications lists none'],
  [
    'AWS::ApplicationAutoScaling::ScalableTarget',
    'application-autoscaling describe-scalable-targets lists none',
  ],
  ['AWS::Athena::WorkGroup', 'athena list-work-groups lists only primary'],
  ['AWS::CloudWatch::CompositeAlarm', 'cloudwatch describe-alarms lists no composite alarm'],
  ['AWS::CloudWatch::Dashboard', 'cloudwatch get-dashboard: ResourceNotFound'],
  ['AWS::Cognito::IdentityPool', 'cognito-identity list-identity-pools lists none'],
  ['AWS::Cognito::UserPoolClient', 'cognito-idp list-user-pool-clients lists none'],
  ['AWS::Cognito::UserPoolGroup', 'cognito-idp list-groups lists none'],
  ['AWS::EC2::LaunchTemplate', 'ec2 describe-launch-templates lists none'],
  ['AWS::ElastiCache::ParameterGroup', 'elasticache describe-cache-parameter-groups lists none'],
  ['AWS::ElasticLoadBalancingV2::TrustStore', 'elbv2 describe-trust-stores lists none'],
  [
    'AWS::ElasticLoadBalancingV2::TrustStoreRevocation',
    'elbv2 describe-trust-store-revocations lists none',
  ],
  ['AWS::Events::ApiDestination', 'events list-api-destinations lists none'],
  ['AWS::Events::Connection', 'events list-connections lists none'],
  ['AWS::Logs::MetricFilter', 'logs describe-metric-filters lists none'],
  ['AWS::Logs::QueryDefinition', 'logs describe-query-definitions lists none'],
  ['AWS::Logs::ResourcePolicy', 'logs describe-resource-policies lists none'],
  ['AWS::Logs::SubscriptionFilter', 'logs describe-subscription-filters lists none'],
  ['AWS::Redshift::Cluster', 'redshift describe-clusters lists none'],
  ['AWS::SES::EmailIdentity', 'sesv2 list-email-identities lists none'],
  ['AWS::SNS::TopicInlinePolicy', 'sns get-topic-attributes keeps the default Policy'],
  ['AWS::SQS::QueueInlinePolicy', 'sqs get-queue-attributes has no Policy'],
  ['AWS::SSM::Association', 'ssm list-associations lists none'],
  ['AWS::StepFunctions::Activity', 'stepfunctions describe-activity: ActivityDoesNotExist'],
]);

/**
 * Created, as the service's API shows. Types with an SDK provider under the
 * emulator (`AWS::SNS::Topic`, `AWS::DynamoDB::Table`, `AWS::SQS::Queue`,
 * `AWS::Logs::LogGroup`, `AWS::SSM::Parameter` were also measured created)
 * stay out, as above.
 */
export const EMULATOR_CC_APPLIED_TYPES: ReadonlyMap<string, string> = new Map([
  ['AWS::Logs::LogStream', 'logs describe-log-streams lists it'],
]);

/** Where a resource goes in this run: an SDK provider, Cloud Control, or neither (unsupported). */
export type EmulatorRoute = 'sdk' | 'cloud-control' | null;

/** A template resource, with whatever its route is decided from. */
export interface EmulatorRoutedResource {
  logicalId: string;
  resourceType: string;
}

/**
 * The pre-flight warnings for the template's resources routed to Cloud
 * Control, by each resource's own route (a recorded `provisionedBy: 'cc-api'`
 * or an SDK-unwired property sends an SDK type there too): one per measured
 * no-op type, naming its resources, then one line listing every other
 * Cloud Control type in neither table. Pure: the caller gates it on
 * `--aws-emulator` and logs the lines.
 */
export function emulatorCcRouteWarnings<R extends EmulatorRoutedResource>(
  resources: ReadonlyArray<R>,
  routeOf: (resource: R) => EmulatorRoute
): string[] {
  const noop = new Map<string, string[]>();
  const unverified = new Set<string>();
  for (const resource of resources) {
    const { logicalId, resourceType } = resource;
    if (resourceType === 'AWS::CDK::Metadata' || routeOf(resource) !== 'cloud-control') continue;
    if (EMULATOR_CC_NOOP_TYPES.has(resourceType)) {
      noop.set(resourceType, [...(noop.get(resourceType) ?? []), logicalId]);
    } else if (!EMULATOR_CC_APPLIED_TYPES.has(resourceType)) {
      unverified.add(resourceType);
    }
  }
  const lines = [...noop].map(
    ([type, ids]) =>
      `--aws-emulator: AWS Emulator's Cloud Control stores ${type} without creating it, and cdkd has no SDK provider for it there, so ${ids.join(', ')} will be reported created but will not exist in the emulator. Test code that reads ${ids.length === 1 ? 'it' : 'them'} against AWS, or leave ${ids.length === 1 ? 'it' : 'them'} out of the stack you deploy to the emulator.`
  );
  if (unverified.size > 0) {
    lines.push(
      `--aws-emulator: these types go through AWS Emulator's Cloud Control and are not verified on AWS Emulator, which stores some types without creating them: ${[...unverified].sort().join(', ')}. If code cannot find one of these resources in the emulator, test that part against AWS.`
    );
  }
  return lines;
}
