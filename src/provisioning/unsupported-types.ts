/**
 * Helpers for cdkd's genuinely-unsupported resource types.
 *
 * The data ({@link NON_PROVISIONABLE_TYPES}) is generated from the
 * provider-coverage audit (`vp run gen:unsupported-types`); this module adds
 * the runtime predicates + the actionable issue link used by the pre-flight
 * check (see {@link ../provisioning/provider-registry.ProviderRegistry.validateResourceTypes}).
 */
import { NON_PROVISIONABLE_TYPES } from './unsupported-types.generated.js';
import { CC_REFUSES_EVERY_REQUEST } from './cc-refused-types.js';

export { NON_PROVISIONABLE_TYPES };

/**
 * True if AWS reports the type as `ProvisioningType: NON_PROVISIONABLE`
 * (Cloud Control API cannot create/update/delete it), or Cloud Control refuses
 * every request for it (`CC_REFUSES_EVERY_REQUEST`), and cdkd has no SDK
 * provider for it.
 */
export function isNonProvisionable(resourceType: string): boolean {
  return NON_PROVISIONABLE_TYPES.has(resourceType);
}

/**
 * Resource types that HAVE an SDK provider and that AWS reports as
 * `ProvisioningType: NON_PROVISIONABLE` — Cloud Control has no handlers for
 * them, so the SDK provider is their only route (issue #3871).
 *
 * The generated {@link NON_PROVISIONABLE_TYPES} cannot carry them: the audit
 * behind it excludes every type with a registered provider. Without this set,
 * a route-driving key on one of these types — an SDK-unwired property (#614) or a key the
 * schema snapshot does not know (#3713) — would be auto-routed to Cloud Control
 * and fail mid-deploy with `UnsupportedActionException`. The set is per TYPE,
 * so a provider class serving provisionable types too needs nothing else.
 *
 * Membership is a MEASUREMENT: `aws cloudformation list-types --visibility
 * PUBLIC --type RESOURCE --provisioning-type NON_PROVISIONABLE`, intersected
 * with `register-providers.ts`, recorded by the daily provider-coverage audit
 * as `tier1NonProvisionable` in `docs/_generated/provider-coverage.json`.
 * `sdk-provider-non-provisionable-measured.test.ts` binds this set to that
 * list in both directions, so a refresh that finds AWS gave a type handlers
 * fails until the type leaves the set (and its provider drops any
 * `disableCcApiFallback` kept for the same reason) or is kept with a stated
 * reason there. A provider added for a Tier 3 type must add the type here;
 * `property-coverage-cc-fallback-binding.test.ts` fails while a registered type
 * is still in the generated set and missing here. Keep it sorted, one
 * `'AWS::...'` literal per line: the property-coverage generator and the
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

/**
 * Members of {@link SDK_PROVIDER_NON_PROVISIONABLE_TYPES} AWS has since given
 * Cloud Control handlers, kept on their SDK provider: why Cloud Control still
 * cannot serve cdkd's resource. `sdk-provider-non-provisionable-measured.test.ts`
 * binds this to the measured coverage.
 */
export const KEPT_DESPITE_CC_HANDLERS: ReadonlyMap<string, string> = new Map([
  [
    'AWS::CloudWatch::AnomalyDetector',
    "cdkd's physical id for it is the metric descriptor it derives and its state carries no " +
      "AnomalyDetectorId, so Cloud Control's handlers cannot address cdkd's resource (#4668)",
  ],
]);

/**
 * The reason text for a NON_PROVISIONABLE type {@link hasNoCloudControlHandlers}
 * answers true for — ONE spelling for the routing refusal and the recreate
 * refusal (#3887). {@link noCloudControlRouteReason} picks it.
 */
export const NO_CC_HANDLERS_REASON =
  'ProvisioningType: NON_PROVISIONABLE — Cloud Control has no handlers for it';

/** The reason for a {@link CC_REFUSES_EVERY_REQUEST} type. */
export const CC_REFUSES_REASON = 'Cloud Control refuses every request for this type';

/**
 * Why the Cloud Control route cannot serve `resourceType`, true for its kind:
 * a kept-despite-handlers type, a type Cloud Control refuses outright, or a
 * NON_PROVISIONABLE one; `undefined` when {@link hasNoCloudControlHandlers}
 * answers false.
 */
export function noCloudControlRouteReason(resourceType: string): string | undefined {
  if (!hasNoCloudControlHandlers(resourceType)) return undefined;
  return (
    KEPT_DESPITE_CC_HANDLERS.get(resourceType) ??
    (CC_REFUSES_EVERY_REQUEST.has(resourceType) ? CC_REFUSES_REASON : NO_CC_HANDLERS_REASON)
  );
}

/**
 * True when Cloud Control has no handlers for the type (or refuses every
 * request for it), whether or not cdkd registers an SDK provider for it: the
 * Tier 3 set plus
 * {@link SDK_PROVIDER_NON_PROVISIONABLE_TYPES}. The predicate the Cloud Control
 * auto-route reads; {@link isNonProvisionable} stays the unsupported-type one.
 */
export function hasNoCloudControlHandlers(resourceType: string): boolean {
  return isNonProvisionable(resourceType) || SDK_PROVIDER_NON_PROVISIONABLE_TYPES.has(resourceType);
}

/**
 * A 1-click pre-filled GitHub issue link requesting cdkd support for a
 * resource type. Surfaced in the pre-flight error so a user hitting an
 * unsupported type lands directly in the "request support" flow.
 */
export function unsupportedTypeIssueUrl(resourceType: string): string {
  const title = encodeURIComponent(`Support resource type ${resourceType}`);
  return `https://github.com/go-to-k/cdkd/issues/new?title=${title}&labels=resource-support`;
}
