import { NON_PROVISIONABLE_TYPES } from './unsupported-types.generated.js';
import { CC_REFUSES_EVERY_REQUEST } from './cc-refused-types.js';

export { NON_PROVISIONABLE_TYPES };

export function isNonProvisionable(resourceType: string): boolean {
  return NON_PROVISIONABLE_TYPES.has(resourceType);
}

/**
 * Keep sorted, one `'AWS::...'` literal per line: the property-coverage generator and
 * schema-refresh diagnosis read it as text.
 */
export const SDK_PROVIDER_NON_PROVISIONABLE_TYPES: ReadonlySet<string> = new Set([
  'AWS::AppSync::GraphQLSchema',
  'AWS::BedrockAgentCore::Browser',
  'AWS::BedrockAgentCore::CodeInterpreter',
  'AWS::CloudFormation::WaitCondition',
  'AWS::CloudFormation::WaitConditionHandle',
  'AWS::CloudWatch::AnomalyDetector',
  'AWS::EC2::NetworkAclEntry',
  'AWS::EC2::VPNGatewayRoutePropagation',
  'AWS::ElasticLoadBalancingV2::ListenerCertificate',
  'AWS::FSx::FileSystem',
  'AWS::IAM::AccessKey',
  'AWS::IAM::Policy',
  'AWS::IAM::UserToGroupAddition',
  'AWS::Route53::RecordSetGroup',
  'AWS::SNS::TopicPolicy',
  'AWS::SQS::QueuePolicy',
]);

export const KEPT_DESPITE_CC_HANDLERS: ReadonlyMap<string, string> = new Map([
  [
    'AWS::CloudWatch::AnomalyDetector',
    "cdkd's physical id for it is the metric descriptor it derives and its state carries no " +
      "AnomalyDetectorId, so Cloud Control's handlers cannot address cdkd's resource (#4668)",
  ],
]);

export const NO_CC_HANDLERS_REASON =
  'ProvisioningType: NON_PROVISIONABLE — Cloud Control has no handlers for it';

export const CC_REFUSES_REASON = 'Cloud Control refuses every request for this type';

export function closedCloudControlRouteReason(resourceType: string): string {
  return (
    KEPT_DESPITE_CC_HANDLERS.get(resourceType) ??
    (CC_REFUSES_EVERY_REQUEST.has(resourceType) ? CC_REFUSES_REASON : NO_CC_HANDLERS_REASON)
  );
}

export function hasNoCloudControlHandlers(resourceType: string): boolean {
  return isNonProvisionable(resourceType) || SDK_PROVIDER_NON_PROVISIONABLE_TYPES.has(resourceType);
}

export function unsupportedTypeIssueUrl(resourceType: string): string {
  const title = encodeURIComponent(`Support resource type ${resourceType}`);
  return `https://github.com/go-to-k/cdkd/issues/new?title=${title}&labels=resource-support`;
}
