/**
 * Resource types AWS Emulator's Cloud Control stores without creating
 * (go-to-k/cdkd#8351): `create-resource` reports SUCCESS with an identifier,
 * and the service's own API then shows nothing. cdkd would report such a
 * resource created while the emulator holds none of it.
 *
 * MEASURED, never inferred: a row is added only after `cloudcontrol
 * create-resource` on the emulator SUCCEEDED and the service's read API (the
 * call named in the row) did not find the resource. A type with an SDK
 * provider under `--aws-emulator` does not belong here; the unit test
 * `emulator-cc-noop-types.test.ts` fails on such a row, so the row is removed
 * when its provider lands. Measured on AWS Emulator 1.0.1237.
 *
 * A LEAF: no imports, so the deploy path pays nothing for it on real AWS.
 */
export const EMULATOR_CC_NOOP_TYPES: ReadonlyMap<string, string> = new Map([
  ['AWS::ApiGateway::ApiKey', 'apigateway get-api-keys lists none'],
  ['AWS::Athena::WorkGroup', 'athena list-work-groups lists only primary'],
  ['AWS::CloudWatch::CompositeAlarm', 'cloudwatch describe-alarms lists no composite alarm'],
  ['AWS::CloudWatch::Dashboard', 'cloudwatch get-dashboard: ResourceNotFound'],
  ['AWS::Cognito::UserPoolClient', 'cognito-idp list-user-pool-clients lists none'],
  ['AWS::EC2::LaunchTemplate', 'ec2 describe-launch-templates lists none'],
  ['AWS::Events::Connection', 'events list-connections lists none'],
  ['AWS::Lambda::Alias', 'lambda get-alias: ResourceNotFoundException'],
  ['AWS::Lambda::Version', 'lambda list-versions-by-function lists no new version'],
  ['AWS::Logs::MetricFilter', 'logs describe-metric-filters lists none'],
  ['AWS::Logs::ResourcePolicy', 'logs describe-resource-policies lists none'],
  ['AWS::Logs::SubscriptionFilter', 'logs describe-subscription-filters lists none'],
  ['AWS::Redshift::Cluster', 'redshift describe-clusters lists none'],
  ['AWS::SNS::TopicInlinePolicy', 'sns get-topic-attributes keeps the default Policy'],
  ['AWS::SQS::QueueInlinePolicy', 'sqs get-queue-attributes has no Policy'],
  ['AWS::SSM::Association', 'ssm list-associations lists none'],
  ['AWS::StepFunctions::Activity', 'stepfunctions describe-activity: ActivityDoesNotExist'],
]);

/**
 * One warning per table type the template declares and no SDK provider
 * serves, naming its resources. Pure: the caller gates it on
 * `--aws-emulator` and logs the lines.
 */
export function emulatorCcNoopWarnings(
  resources: ReadonlyArray<{ logicalId: string; resourceType: string }>,
  hasSdkProvider: (resourceType: string) => boolean
): string[] {
  const byType = new Map<string, string[]>();
  for (const { logicalId, resourceType } of resources) {
    if (!EMULATOR_CC_NOOP_TYPES.has(resourceType) || hasSdkProvider(resourceType)) continue;
    const ids = byType.get(resourceType) ?? [];
    ids.push(logicalId);
    byType.set(resourceType, ids);
  }
  return [...byType].map(
    ([type, ids]) =>
      `--aws-emulator: AWS Emulator's Cloud Control stores ${type} without creating it, and cdkd has no SDK provider for it there, so ${ids.join(', ')} will be reported created but will not exist in the emulator. Test code that reads ${ids.length === 1 ? 'it' : 'them'} against AWS, or leave ${ids.length === 1 ? 'it' : 'them'} out of the stack you deploy to the emulator.`
  );
}
