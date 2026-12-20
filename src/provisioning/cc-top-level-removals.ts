/**
 * What AWS does when a template REMOVES a top-level property of a Cloud
 * Control-routed resource, per (type, property), as measured against live AWS
 * and CloudFormation (go-to-k/cdkd#8037).
 *
 * By default cdkd sends a Cloud Control `remove` patch. For blocks listed in
 * `REMOVED_TOP_LEVEL_AS_EMPTY`, a `replace` carries just the read-only members
 * instead (see `cc-nested-create-only-patch.ts`). Cloud
 * Control applies it to the type's READ model, and the handler decides what
 * that means: it may reset the property, keep the old value, or (where the
 * read model still holds a sibling) send an update the API reads as "leave
 * unchanged". cdkd records the removal as applied whichever happens, so a
 * kept value is invisible: `cdkd drift` and `cdkd diff` compare against the
 * record, which no longer names the property. #8037 was one such row: an
 * `AWS::VpcLattice::ServiceNetworkVpcAssociation`'s `SecurityGroupIds`
 * removed from the template stayed attached after a deploy that exited 0.
 *
 * Each measured row carries one verdict:
 *
 * - `reset`: AWS cleared or defaulted the property. Some handlers read a
 *   second spelling of the same value, removed with it (`removeReadBack`).
 * - `kept-cfn-parity`: AWS keeps the old value, and CloudFormation keeps it too.
 *   A row with `omitRemoval` is one whose `remove` Cloud Control cannot
 *   apply although CloudFormation completes the update and AWS keeps the
 *   value (go-to-k/cdkd#8169): a schema-required property (`schemaRequired`;
 *   Cloud Control's model validation rejects the `remove`, while
 *   CloudFormation only warns and its handler sends the update without the
 *   key), or a handler that turns the `remove` into a call AWS refuses (an
 *   empty EKS nodegroup config update, a patch dragging create-only members).
 *   Cognito instead clears a setting CloudFormation would keep when the
 *   last WebAuthn property goes away (#8326). The update omits such a key on both sides of the
 *   patch ({@link ccKeptRemovalKeysToOmit}), so no op names it and AWS keeps
 *   the value, as under CloudFormation. The record follows the template, as
 *   for every other `kept-cfn-parity` row.
 * - `refuse-cc-cannot`: CloudFormation applies the removal, but Cloud Control
 *   cannot (its handler sends nothing AWS acts on, so the value stays while
 *   cdkd would report it gone). Refused like `refuse-cfn-fails`, with its own
 *   `cause` and `nextStep`; not a CloudFormation verdict, so never dated in
 *   `scripts/cfn-verdicts.ts`.
 * - `refuse-cfn-fails`: AWS cannot apply the removal and CloudFormation fails
 *   the update. cdkd refuses it before any AWS call of the deploy
 *   ({@link findCcTopLevelRemovalRefusals}), naming the cause and the next
 *   step, rather than reporting a removal AWS did not apply.
 *
 * A removal of a property the top-level required pre-flight enforces
 * (`./top-level-required.ts`, registry-wide since go-to-k/cdkd#8082) is
 * decided there, before this table is read, and is never a row here
 * (go-to-k/cdkd#8100).
 *
 * Every other (type, property) of the Cloud Control population is
 * UNMEASURED. `tests/unit/provisioning/cc-top-level-removals-population.test.ts`
 * derives that population from the committed registry snapshots and names
 * each UNMEASURED row in `scripts/cc-top-level-removal-unmeasured-baseline.txt`, so a measurement
 * drops its name and a type cannot join the population unnamed.
 *
 * cfn-verdict: cc-top-level-removal-refusals (dated in scripts/cfn-verdicts.ts, #8006)
 *
 * The refusal is plan-time only, so it never fires on a rollback replay, whose
 * diff runs backward (`.claude/rules/provider-replay-and-refusals.md`): a
 * revert toward a record lacking a `refuse-cfn-fails` property keeps the
 * value AWS holds and records it instead (go-to-k/cdkd#8039,
 * `deployment/rollback-executor/replay-cc-removal-keep.ts`).
 * `cdkd drift --revert` removes a top-level key only where a `reset` row here
 * covers a key the record proves was unset (go-to-k/cdkd#8224,
 * `cli/commands/drift/revert-unset-keys.ts`); otherwise its desired side is
 * the AWS readback overlaid with the record.
 */
import { KEPT_10, RESET_10, refused10 } from './cc-top-level-removals-batch-10.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_9, RESET_9 } from './cc-top-level-removals-batch-9.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../types/state.js';
import { isCertainReplacement } from '../analyzer/replacement-certainty.js';
import { displayIdent, displayStackName, safeMsg } from '../utils/display-safe.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_2 } from './cc-top-level-removals-batch-2.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_3 } from './cc-top-level-removals-batch-3.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_4 } from './cc-top-level-removals-batch-4.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_5 } from './cc-top-level-removals-batch-5.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_6 } from './cc-top-level-removals-batch-6.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_7 } from './cc-top-level-removals-batch-7.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_8 } from './cc-top-level-removals-batch-8.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_10 } from './cc-top-level-removals-batch-10.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_11 } from './cc-top-level-removals-batch-11.js';
import { CC_TOP_LEVEL_REMOVALS_BATCH_11B } from './cc-top-level-removals-batch-11b.js';
import { findTopLevelRequiredViolation } from './top-level-required.js';
import type { MeasuredValueShape } from './cc-measured-removal-shape.js';

/** What AWS and CloudFormation do with a removed top-level property. */
export type CcRemovalVerdict =
  | 'reset'
  | 'kept-cfn-parity'
  | 'refuse-cfn-fails'
  | 'refuse-cc-cannot';

/** Whether cdkd refuses a removal this row measured: `refuse-cfn-fails` or `refuse-cc-cannot`. */
export function refusesRemoval(measurement: CcRemovalMeasurement | undefined): boolean {
  return measurement?.verdict === 'refuse-cfn-fails' || measurement?.verdict === 'refuse-cc-cannot';
}

/** One measured (type, property) row. */
export interface CcRemovalMeasurement {
  readonly verdict: CcRemovalVerdict;
  /** UTC day (`YYYY-MM-DD`) of the live A/B this row rests on. */
  readonly measuredOn: string;
  /** The issue or PR carrying the measurement. */
  readonly evidence: string;
  /** For a refusal: why the removal cannot be applied, for the refusal. */
  readonly cause?: string;
  /** For a refusal: what the user can do instead, for the refusal. */
  readonly nextStep?: string;
  /**
   * For `refuse-cfn-fails`: refused only while at least one of these sibling
   * properties stays declared on this deploy. CloudFormation fails the removal
   * only beside them, and accepts it when they go too.
   */
  readonly onlyWhileDeclared?: readonly string[];
  /**
   * The refusal or kept-value omission applies only while none of these
   * sibling properties is declared. Otherwise send the removal.
   *
   * cfn-verdict: cc-top-level-removal-refusals (CloudFormation A/B in #8040)
   */
  readonly onlyWhileUndeclared?: readonly string[];
  /** A change of membership also gives the handler something to modify. */
  readonly onlyWhileSetUnchanged?: string;
  /** Restrict this refusal to the in-place Cloud Control route on a shared type. */
  readonly onlyViaCloudControl?: true;
  /**
   * For `kept-cfn-parity`: the property is schema-required and the top-level
   * required pre-flight does not enforce it, so Cloud Control's model
   * validation rejects its `remove` (go-to-k/cdkd#8169). Such a row always
   * carries {@link omitRemoval}.
   */
  readonly schemaRequired?: true;
  /**
   * For `kept-cfn-parity`: why removing the property in Cloud Control
   * would fail or clear a value CloudFormation keeps (#8169, #8326). The
   * Cloud Control update leaves the key out of its patch
   * ({@link ccKeptRemovalKeysToOmit}).
   */
  readonly omitRemoval?: string;
  /** Other live spellings of the value (#8643), removed too while none is declared. */
  readonly removeReadBack?: readonly string[];
  /** Measured only in this desired shape; any other is unmeasured (`cc-measured-removal-shape.ts`, #8672). */
  readonly onlyWhileValue?: MeasuredValueShape;
  /** For a refusal: only while the desired `property` declares `member` (#8673). */
  readonly onlyWhileMemberDeclared?: { readonly property: string; readonly member: string };
  /**
   * For a refusal: also refused when the desired value is an empty array,
   * which the handler sends as nothing too (go-to-k/cdkd#8169, CodeBuild
   * Fleet `Tags`).
   */
  readonly refusedWhenEmptied?: true;
}

/** The live A/Bs of go-to-k/cdkd#8040's first batch. */
const BATCH_1 = { measuredOn: '2026-12-11', evidence: '#8040' } as const;
const RESET: CcRemovalMeasurement = { ...BATCH_1, verdict: 'reset' };
const KEPT: CcRemovalMeasurement = { ...BATCH_1, verdict: 'kept-cfn-parity' };
/** Rows of batch-1 types measured in #8040's third batch (2026-12-12). */
const BATCH_3 = { measuredOn: '2026-12-12', evidence: '#8040' } as const;
const RESET_3: CcRemovalMeasurement = { ...BATCH_3, verdict: 'reset' };
const KEPT_3: CcRemovalMeasurement = { ...BATCH_3, verdict: 'kept-cfn-parity' };

/**
 * A required property of the registry schema, removed: CloudFormation fails
 * the update, and Cloud Control rejects it ("Model validation failed (#:
 * required key [X] not found)"). Measured per row in #8040.
 *
 * Only for a property the top-level required pre-flight does NOT enforce
 * (`enforcedTopLevelRequired` in `./top-level-required.ts`: CloudFormation's
 * `Properties: {}` change set did not name it, go-to-k/cdkd#8082). A removal
 * of an enforced one is refused by that pre-flight, so it is decided there
 * and never listed here (go-to-k/cdkd#8100; the population test fences it).
 *
 * cfn-verdict: cc-top-level-removal-refusals (CloudFormation A/B in #8040)
 */
function requiredProperty(property: string): CcRemovalMeasurement {
  return {
    ...BATCH_1,
    verdict: 'refuse-cfn-fails',
    cause:
      `${property} is a required property, so CloudFormation and Cloud Control both reject ` +
      `the update`,
    nextStep: `keep ${property} in the template`,
  };
}

/** Batch 1's rows (2026-12-11), by resource type then top-level property. */
const BATCH_1_ROWS: ReadonlyArray<
  readonly [string, Readonly<Record<string, CcRemovalMeasurement>>]
> = [
  [
    'AWS::ApiGateway::ApiKey',
    {
      CustomerId: KEPT,
      Description: KEPT,
      Enabled: KEPT,
      StageKeys: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::ApiGateway::GatewayResponse',
    {
      StatusCode: RESET,
      ResponseParameters: RESET_9,
      ResponseTemplates: RESET_9,
    },
  ],
  [
    'AWS::ApiGateway::Model',
    {
      Description: RESET,
      Schema: RESET_9,
    },
  ],
  [
    'AWS::ApiGateway::RequestValidator',
    {
      ValidateRequestBody: RESET,
      ValidateRequestParameters: RESET,
    },
  ],
  [
    'AWS::ApiGateway::UsagePlan',
    {
      ApiStages: RESET,
      Description: KEPT,
      Quota: RESET,
      Tags: RESET,
      Throttle: RESET,
      UsagePlanName: KEPT,
    },
  ],
  [
    'AWS::ApiGatewayV2::Deployment',
    {
      Description: KEPT,
      StageName: KEPT,
    },
  ],
  [
    'AWS::ApiGatewayV2::Model',
    {
      ContentType: KEPT,
      Description: KEPT,
    },
  ],
  [
    'AWS::ApiGatewayV2::RouteResponse',
    {
      ModelSelectionExpression: KEPT,
      ResponseModels: KEPT_10,
    },
  ],
  [
    'AWS::ApplicationAutoScaling::ScalableTarget',
    {
      ScheduledActions: RESET,
      SuspendedState: KEPT,
      Tags: RESET,
    },
  ],
  [
    'AWS::ApplicationAutoScaling::ScalingPolicy',
    {
      StepScalingPolicyConfiguration: KEPT,
      TargetTrackingScalingPolicyConfiguration: KEPT,
    },
  ],
  [
    'AWS::AutoScaling::LifecycleHook',
    {
      DefaultResult: KEPT,
      HeartbeatTimeout: KEPT,
      NotificationMetadata: KEPT,
      NotificationTargetARN: KEPT,
      RoleARN: {
        ...BATCH_1,
        verdict: 'refuse-cfn-fails',
        onlyWhileDeclared: ['NotificationTargetARN'],
        cause:
          "a lifecycle hook with a notification target needs a role to publish with; Cloud Control and CloudFormation both fail this update (\"'RoleARN' parameter required when 'NotificationTargetARN' parameter is specified\")",
        nextStep: 'remove NotificationTargetARN together with RoleARN, or keep it',
      },
    },
  ],
  [
    'AWS::AutoScaling::ScalingPolicy',
    {
      Cooldown: RESET,
      EstimatedInstanceWarmup: RESET,
      MetricAggregationType: RESET,
      MinAdjustmentMagnitude: RESET,
    },
  ],
  [
    'AWS::AutoScaling::ScheduledAction',
    {
      DesiredCapacity: RESET,
      EndTime: RESET,
      MaxSize: RESET,
      MinSize: RESET,
      Recurrence: RESET,
      StartTime: RESET,
      TimeZone: RESET,
    },
  ],
  [
    'AWS::AutoScaling::WarmPool',
    {
      InstanceReusePolicy: KEPT,
      MaxGroupPreparedCapacity: RESET,
      MinSize: RESET,
      PoolState: RESET,
    },
  ],
  [
    'AWS::CloudFront::CachePolicy',
    {
      CachePolicyConfig: requiredProperty('CachePolicyConfig'),
    },
  ],
  [
    'AWS::CloudFront::Function',
    {
      AutoPublish: KEPT,
      FunctionMetadata: KEPT_3,
      Tags: RESET,
    },
  ],
  ['AWS::CloudFront::KeyGroup', {}],
  [
    'AWS::CloudFront::KeyValueStore',
    {
      Comment: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::CloudFront::OriginRequestPolicy',
    {
      OriginRequestPolicyConfig: requiredProperty('OriginRequestPolicyConfig'),
    },
  ],
  ['AWS::CloudFront::PublicKey', {}],
  [
    'AWS::CloudFront::RealtimeLogConfig',
    {
      EndPoints: requiredProperty('EndPoints'),
      Fields: requiredProperty('Fields'),
      SamplingRate: requiredProperty('SamplingRate'),
    },
  ],
  ['AWS::CloudFront::ResponseHeadersPolicy', {}],
  [
    'AWS::CloudWatch::CompositeAlarm',
    {
      ActionConfiguration: RESET,
      ActionsEnabled: RESET,
      // cfn-verdict: cc-top-level-removal-refusals (CloudFormation A/B in #8040)
      ActionsSuppressor: {
        ...BATCH_1,
        verdict: 'refuse-cfn-fails',
        onlyWhileDeclared: ['ActionsSuppressorWaitPeriod', 'ActionsSuppressorExtensionPeriod'],
        cause:
          'the suppressor\'s wait and extension periods need a suppressor alarm; CloudFormation fails this update ("ActionsSuppressorWaitPeriod requires an ActionSuppressor")',
        nextStep:
          'remove ActionsSuppressorWaitPeriod and ActionsSuppressorExtensionPeriod together with ActionsSuppressor, or keep it',
      },
      // cfn-verdict: cc-top-level-removal-refusals (CloudFormation A/B in #8040)
      ActionsSuppressorExtensionPeriod: {
        ...BATCH_1,
        verdict: 'refuse-cfn-fails',
        onlyWhileDeclared: ['ActionsSuppressor'],
        cause:
          'a composite alarm with an actions suppressor needs its extension period; CloudFormation fails this update ("ActionsSuppressorExtensionPeriod must not be null")',
        nextStep:
          'remove ActionsSuppressor, ActionsSuppressorWaitPeriod and ActionsSuppressorExtensionPeriod together, or keep it',
      },
      // cfn-verdict: cc-top-level-removal-refusals (CloudFormation A/B in #8040)
      ActionsSuppressorWaitPeriod: {
        ...BATCH_1,
        verdict: 'refuse-cfn-fails',
        onlyWhileDeclared: ['ActionsSuppressor'],
        cause:
          'a composite alarm with an actions suppressor needs its wait period; CloudFormation fails this update ("ActionsSuppressorWaitPeriod must not be null")',
        nextStep:
          'remove ActionsSuppressor, ActionsSuppressorWaitPeriod and ActionsSuppressorExtensionPeriod together, or keep it',
      },
      AlarmActions: RESET,
      AlarmDescription: RESET,
      AlarmRule: requiredProperty('AlarmRule'),
      InsufficientDataActions: RESET,
      OKActions: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::CloudWatch::Dashboard',
    {
      Tags: RESET,
    },
  ],
  [
    'AWS::Cognito::IdentityPool',
    {
      AllowClassicFlow: KEPT,
      CognitoIdentityProviders: RESET,
      DeveloperProviderName: KEPT,
      IdentityPoolName: KEPT,
      IdentityPoolTags: RESET,
      OpenIdConnectProviderARNs: RESET,
      SamlProviderARNs: KEPT,
      SupportedLoginProviders: RESET_10,
    },
  ],
  [
    'AWS::Cognito::IdentityPoolRoleAttachment',
    {
      RoleMappings: RESET,
      Roles: refused10(
        "Cognito requires Roles to set an identity pool's roles",
        'keep Roles in the template'
      ),
    },
  ],
  [
    'AWS::Cognito::UserPoolClient',
    {
      AccessTokenValidity: KEPT,
      AllowedOAuthFlowsUserPoolClient: RESET,
      AnalyticsConfiguration: RESET,
      AuthSessionValidity: KEPT,
      ClientName: KEPT,
      DefaultRedirectURI: RESET,
      EnablePropagateAdditionalUserContextData: KEPT,
      EnableTokenRevocation: KEPT,
      ExplicitAuthFlows: RESET,
      IdTokenValidity: KEPT,
      LogoutURLs: RESET,
      PreventUserExistenceErrors: KEPT,
      PublishSecretsInAWSSecretsManager: RESET_3,
      ReadAttributes: RESET,
      RefreshTokenRotation: KEPT,
      RefreshTokenValidity: KEPT,
      SupportedIdentityProviders: RESET,
      TokenValidityUnits: KEPT,
      WriteAttributes: RESET,
    },
  ],
  [
    'AWS::Cognito::UserPoolDomain',
    {
      ManagedLoginVersion: KEPT,
    },
  ],
  [
    'AWS::Cognito::UserPoolGroup',
    {
      Description: KEPT,
      Precedence: KEPT,
      RoleArn: KEPT,
    },
  ],
  [
    'AWS::Cognito::UserPoolResourceServer',
    {
      Scopes: RESET,
    },
  ],
  [
    'AWS::EC2::CustomerGateway',
    {
      Tags: RESET,
    },
  ],
  [
    'AWS::EC2::EgressOnlyInternetGateway',
    {
      Tags: RESET,
    },
  ],
  [
    'AWS::EC2::FlowLog',
    {
      Tags: RESET,
    },
  ],
  [
    'AWS::EC2::LaunchTemplate',
    {
      TagSpecifications: KEPT,
      // VersionDescription is write-only, so no `remove` is ever sent: the
      // #8081 ledger decides it (`cc-write-only-removals.ts`).
    },
  ],
  [
    'AWS::EC2::PrefixList',
    {
      AddressFamily: requiredProperty('AddressFamily'),
      Entries: RESET,
      // cfn-verdict: cc-top-level-removal-refusals (CloudFormation A/B in #8040)
      MaxEntries: {
        ...BATCH_1,
        verdict: 'refuse-cfn-fails',
        cause:
          'a prefix list\'s maximum entries cannot be unset; CloudFormation fails this update ("MaxEntries not updated.") and its rollback fails too',
        nextStep: 'keep MaxEntries in the template',
      },
      PrefixListName: requiredProperty('PrefixListName'),
      Tags: RESET,
    },
  ],
  [
    'AWS::EC2::SecurityGroupEgress',
    {
      Description: RESET,
    },
  ],
  [
    'AWS::EC2::VPNGateway',
    {
      Tags: RESET,
    },
  ],
  [
    'AWS::Events::ApiDestination',
    {
      Description: KEPT,
      InvocationRateLimitPerSecond: KEPT,
    },
  ],
  [
    'AWS::Events::Connection',
    {
      // cfn-verdict: cc-top-level-removal-refusals (CloudFormation A/B in #8040)
      AuthParameters: {
        ...BATCH_1,
        verdict: 'refuse-cfn-fails',
        cause:
          'the EventBridge connection keeps its authorization parameters when Cloud Control removes them and reports success; CloudFormation fails this update ("Couldn\'t create AWS::Events::Connection due to AuthorizationParameters not being provided.")',
        nextStep:
          'keep AuthParameters in the template, or remove the connection from the template and deploy, then add it back without AuthParameters',
      },
      AuthorizationType: {
        ...BATCH_1,
        verdict: 'refuse-cfn-fails',
        cause:
          'an EventBridge connection cannot drop its authorization type; Cloud Control and CloudFormation both fail this update ("Couldn\'t create AWS::Events::Connection due to AuthorizationType not being provided.")',
        nextStep: 'keep AuthorizationType in the template',
      },
      Description: KEPT,
      KmsKeyIdentifier: RESET,
    },
  ],
  [
    'AWS::IAM::OIDCProvider',
    {
      ClientIdList: RESET,
      ContextProvider: RESET_3,
      Tags: RESET,
      // cfn-verdict: cc-top-level-removal-refusals (CloudFormation A/B in #8040)
      ThumbprintList: {
        ...BATCH_1,
        verdict: 'refuse-cfn-fails',
        cause:
          'IAM cannot remove an OIDC provider\'s thumbprint list this way; CloudFormation fails this update ("thumbprintList ... Member must not be null") and Cloud Control fails after about five minutes',
        nextStep: 'keep ThumbprintList in the template',
      },
    },
  ],
  [
    'AWS::IAM::SAMLProvider',
    {
      AssertionEncryptionMode: KEPT,
      ContextProvider: RESET_3,
      SamlMetadataDocument: KEPT,
      Tags: RESET,
    },
  ],
  [
    'AWS::Lambda::Alias',
    {
      Description: KEPT,
      ProvisionedConcurrencyConfig: RESET,
      RoutingConfig: RESET,
    },
  ],
  [
    'AWS::Lambda::CodeSigningConfig',
    {
      AllowedPublishers: requiredProperty('AllowedPublishers'),
      CodeSigningPolicies: KEPT,
      Description: KEPT,
      Tags: RESET,
    },
  ],
  [
    'AWS::Logs::Destination',
    {
      DestinationPolicy: KEPT,
      Tags: RESET,
    },
  ],
  [
    'AWS::Logs::MetricFilter',
    {
      ApplyOnTransformedLogs: RESET,
      EmitSystemFieldDimensions: RESET,
      FieldSelectionCriteria: RESET,
    },
  ],
  [
    'AWS::Logs::QueryDefinition',
    {
      LogGroupNames: RESET,
      Parameters: RESET,
      QueryLanguage: RESET,
    },
  ],
  [
    'AWS::Logs::SubscriptionFilter',
    {
      ApplyOnTransformedLogs: RESET,
      Distribution: RESET,
      EmitSystemFields: RESET,
      FieldSelectionCriteria: RESET,
    },
  ],
  ['AWS::Logs::Transformer', {}],
  [
    'AWS::Route53::HealthCheck',
    {
      HealthCheckConfig: requiredProperty('HealthCheckConfig'),
      HealthCheckTags: RESET,
    },
  ],
  [
    'AWS::S3::AccessPoint',
    {
      PublicAccessBlockConfiguration: KEPT,
      Tags: RESET,
      Policy: RESET_10,
    },
  ],
  [
    'AWS::Scheduler::ScheduleGroup',
    {
      Tags: RESET,
    },
  ],
  [
    'AWS::StepFunctions::Activity',
    {
      Tags: RESET,
    },
  ],
  [
    'AWS::Synthetics::Group',
    {
      ResourceArns: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::VpcLattice::ServiceNetworkVpcAssociation',
    {
      DnsOptions: KEPT_3,
      // Measured in #8040's third batch: with DnsOptions declared, VPC Lattice
      // requires PrivateDnsEnabled; removing both together completes on both
      // engines.
      // cfn-verdict: cc-top-level-removal-refusals (CloudFormation A/B in #8040)
      PrivateDnsEnabled: {
        ...BATCH_3,
        verdict: 'refuse-cfn-fails',
        onlyWhileDeclared: ['DnsOptions'],
        cause:
          'VPC Lattice requires PrivateDnsEnabled whenever DnsOptions is declared ("PrivateDnsEnabled is required when DnsOptions is provided"); Cloud Control and CloudFormation both fail this update',
        nextStep: 'remove DnsOptions in the same deploy, or keep PrivateDnsEnabled',
      },
      // Measured on a template declaring neither SecurityGroupIds nor
      // PrivateDnsEnabled (#8037): CloudFormation fails. With
      // PrivateDnsEnabled still declared, CloudFormation completes the update
      // and AWS keeps the groups (#8040), so that shape is not refused. A
      // desired `SecurityGroupIds: []` is unmeasured and not refused.
      // cfn-verdict: cc-top-level-removal-refusals (CloudFormation A/B in #8037)
      SecurityGroupIds: {
        verdict: 'refuse-cfn-fails',
        measuredOn: '2026-12-11',
        evidence: '#8037',
        onlyWhileUndeclared: ['PrivateDnsEnabled'],
        cause:
          'the VPC Lattice API cannot remove every security group from a VPC association, so Cloud ' +
          'Control would keep them and report success; CloudFormation fails this update when ' +
          'PrivateDnsEnabled is not declared either ("At least one of the following fields are ' +
          'required: SecurityGroupIds, PrivateDnsEnabled")',
        nextStep:
          'keep at least one security group in SecurityGroupIds, or remove the association from ' +
          'the template and deploy, then add it back without SecurityGroupIds',
      },
      Tags: RESET_3,
    },
  ],
];

/**
 * The measured rows, by resource type then top-level property: batch 1 here,
 * later batches in `./cc-top-level-removals-batch-*.ts`. Add a row with its evidence
 * when a removal is measured; a refusal row needs a `cause` and a
 * `nextStep`.
 */
export const CC_TOP_LEVEL_REMOVALS: ReadonlyMap<
  string,
  Readonly<Record<string, CcRemovalMeasurement>>
> = measuredTable(
  BATCH_1_ROWS,
  CC_TOP_LEVEL_REMOVALS_BATCH_2,
  CC_TOP_LEVEL_REMOVALS_BATCH_3,
  CC_TOP_LEVEL_REMOVALS_BATCH_4,
  CC_TOP_LEVEL_REMOVALS_BATCH_5,
  CC_TOP_LEVEL_REMOVALS_BATCH_6,
  CC_TOP_LEVEL_REMOVALS_BATCH_7,
  CC_TOP_LEVEL_REMOVALS_BATCH_8,
  CC_TOP_LEVEL_REMOVALS_BATCH_9,
  CC_TOP_LEVEL_REMOVALS_BATCH_10,
  CC_TOP_LEVEL_REMOVALS_BATCH_11,
  CC_TOP_LEVEL_REMOVALS_BATCH_11B
);

/**
 * Whether the top-level required pre-flight (`./top-level-required.ts`)
 * decides a removal of `property` from a `resourceType` resource: the deploy
 * refuses a template without it before any removal ledger is read, so neither
 * this table nor the write-only ledger (`./cc-write-only-removals.ts`) holds
 * it (go-to-k/cdkd#8100). Read through the pre-flight's own finder, so a
 * name cdkd generates and an unchecked type stay out.
 */
export function topLevelRequiredDecides(resourceType: string, property: string): boolean {
  return (
    findTopLevelRequiredViolation(resourceType, {}, undefined)?.missing.includes(property) === true
  );
}

/**
 * The refusal text of a removal {@link topLevelRequiredDecides}: what the
 * folded `requiredProperty` rows said (go-to-k/cdkd#8100), for a reader
 * that explains one (the rollback replay's warning).
 */
export function topLevelRequiredRemovalMeasurement(property: string): CcRemovalMeasurement {
  return { ...requiredProperty(property), measuredOn: '2026-12-11', evidence: '#8082' };
}

/**
 * One table from the batches' rows. A type measured in two batches would let
 * the later batch's rows silently replace the earlier ones', so it throws:
 * merge such rows into one batch instead.
 */
export function measuredTable(
  ...batches: ReadonlyArray<
    ReadonlyArray<readonly [string, Readonly<Record<string, CcRemovalMeasurement>>]>
  >
): ReadonlyMap<string, Readonly<Record<string, CcRemovalMeasurement>>> {
  const table = new Map<string, Readonly<Record<string, CcRemovalMeasurement>>>();
  for (const [type, rows] of batches.flat()) {
    if (table.has(type)) throw new Error(`CC_TOP_LEVEL_REMOVALS: ${type} is listed in two batches`);
    table.set(type, rows);
  }
  return table;
}

/**
 * The top-level keys a Cloud Control update leaves out of BOTH sides of its
 * patch for `resourceType` (go-to-k/cdkd#8169): each `kept-cfn-parity` row
 * with `omitRemoval` whose property the desired bag does not declare
 * (absent or `null`, as the patch's null strip reads it) while the previous
 * bag holds a value. CloudFormation completes such an update and AWS keeps
 * the value. A Cloud Control removal would fail or clear it. A desired value is sent as a change;
 * a previous side holding nothing has nothing to remove. Sorted; empty for a
 * type with no such row.
 */
export function ccKeptRemovalKeysToOmit(
  resourceType: string,
  desired: Readonly<Record<string, unknown>> | undefined,
  previous: Readonly<Record<string, unknown>> | undefined,
  table: ReadonlyMap<string, Readonly<Record<string, CcRemovalMeasurement>>> = CC_TOP_LEVEL_REMOVALS
): ReadonlySet<string> {
  const measured = table.get(resourceType);
  if (measured === undefined || previous === undefined) return new Set();
  const held = (bag: Readonly<Record<string, unknown>> | undefined, key: string): boolean =>
    bag !== undefined && Object.hasOwn(bag, key) && declaresCcProperty(bag[key]);
  return new Set(
    Object.entries(measured)
      .filter(
        ([property, measurement]) =>
          measurement.verdict === 'kept-cfn-parity' &&
          measurement.omitRemoval !== undefined &&
          !measurement.onlyWhileUndeclared?.some((key) => held(desired, key)) &&
          !held(desired, property) &&
          held(previous, property)
      )
      .map(([property]) => property)
      .sort()
  );
}

/** One removal refused before any AWS call. */
export interface CcTopLevelRemovalRefusal {
  readonly logicalId: string;
  readonly resourceType: string;
  readonly property: string;
  readonly measurement: CcRemovalMeasurement;
  /** The desired value is an empty list (a `refusedWhenEmptied` row), not absent. */
  readonly emptied?: true;
}

/** A desired empty array on a `refusedWhenEmptied` row: refused like a removal. */
function emptiedAndRefused(measurement: CcRemovalMeasurement, desired: unknown): boolean {
  return measurement.refusedWhenEmptied === true && Array.isArray(desired) && desired.length === 0;
}

/** Cloud Control strips nulls when building the update model, including CDK overrides. */
export function declaresCcProperty(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/** A recorded value whose removal changes nothing: absent, null, or an empty array. */
function nothingRecorded(value: unknown): boolean {
  return !declaresCcProperty(value) || (Array.isArray(value) && value.length === 0);
}

/**
 * Whether a `refuse-cfn-fails` row's sibling condition holds
 * (`onlyWhileDeclared` / `onlyWhileUndeclared` / `onlyWhileMemberDeclared`),
 * given which siblings the desired properties declare and hold. Shared with
 * the rollback keep (#8039), whose desired side is the restored record.
 */
export function refusalAppliesBeside(
  measurement: CcRemovalMeasurement,
  declared: (sibling: string) => boolean,
  values: (sibling: string) => readonly [unknown, unknown]
): boolean {
  if (
    measurement.onlyWhileDeclared !== undefined &&
    !measurement.onlyWhileDeclared.some(declared)
  ) {
    return false;
  }
  if (measurement.onlyWhileUndeclared?.some(declared)) return false;
  const nested = measurement.onlyWhileMemberDeclared;
  if (nested !== undefined) {
    const holder = values(nested.property)[1];
    if (
      typeof holder !== 'object' ||
      holder === null ||
      Array.isArray(holder) ||
      !declaresCcProperty((holder as Record<string, unknown>)[nested.member])
    ) {
      return false;
    }
  }
  const key = measurement.onlyWhileSetUnchanged;
  if (!key) return true;
  // EC2 adds and removes individual CIDRs. Reordering or exchanging an
  // absent list for [] sends neither operation. Do not refuse an unresolved
  // change that may supply a real option once resolved.
  const [before, after] = values(key);
  if (before === after) return true;
  if (!Array.isArray(before ?? []) || !Array.isArray(after ?? [])) return false;
  const oldMembers = new Set<unknown>(Array.isArray(before) ? before : []);
  const newMembers = new Set<unknown>(Array.isArray(after) ? after : []);
  return (
    oldMembers.size === newMembers.size && [...oldMembers].every((item) => newMembers.has(item))
  );
}

/**
 * Whether a sibling top-level property is declared on this deploy: its diff
 * row's resolved desired side when it changes, else the record's value, which
 * an unchanged property keeps.
 */
function siblingDeclared(
  sibling: string,
  propertyChanges: readonly PropertyChange[],
  recorded: Record<string, unknown> | undefined
): boolean {
  const change = propertyChanges.find((pc) => pc.path === sibling);
  const value = change !== undefined ? change.newValue : recorded?.[sibling];
  return declaresCcProperty(value);
}

/**
 * The plan's in-place updates that remove a property a refusal row measured
 * (`refusesRemoval`), or empty a `refusedWhenEmptied` one.
 *
 * A row is judged from the diff's own property change (its resolved desired
 * side is absent or null, so a condition-collapsed `AWS::NoValue` counts) and
 * the RECORD's value, which must hold something to remove. Not refused: a
 * resource this deploy CERTAINLY replaces (a property change requiring
 * replacement on the template's own word, which is how `--replace-resource`
 * marks its targets), a `--recreate-via-*` target, and a record of another
 * type. Refusals on types with an SDK provider require the actual in-place
 * update route. A record alone cannot tell us (`cdkd import` writes `sdk`,
 * and a deploy can pin an update to Cloud Control). A
 * replacement CEILING (a promoted reader whose referent may keep its value)
 * is still refused: when the value does not move, the engine updates in
 * place and sends the removal. The cost, stated: when a ceiling's referent
 * does move, the resource would have been replaced, which CloudFormation
 * allows; cdkd still stops that deploy, and the refusal's next step applies.
 */
export function findCcTopLevelRemovalRefusals(input: {
  changes: ReadonlyMap<string, ResourceChange>;
  stateResources: Record<string, ResourceState>;
  /** This stack's `--recreate-via-*` targets, which are re-created rather than updated. */
  recreateTargetIds?: ReadonlySet<string> | undefined;
  routesToCloudControl?: (
    logicalId: string,
    change: ResourceChange,
    record: ResourceState
  ) => boolean;
  /** The measured rows; tests pass their own. */
  table?: ReadonlyMap<string, Readonly<Record<string, CcRemovalMeasurement>>>;
}): CcTopLevelRemovalRefusal[] {
  const table = input.table ?? CC_TOP_LEVEL_REMOVALS;
  const refused: CcTopLevelRemovalRefusal[] = [];
  for (const [logicalId, change] of input.changes) {
    if (change.changeType !== 'UPDATE') continue;
    const measured = table.get(change.resourceType);
    if (measured === undefined) continue;
    if (!Object.hasOwn(input.stateResources, logicalId)) continue;
    const record = input.stateResources[logicalId];
    if (record === undefined || record.resourceType !== change.resourceType) continue;
    if (input.recreateTargetIds?.has(logicalId) === true) continue;
    const propertyChanges = change.propertyChanges ?? [];
    if (propertyChanges.some(isCertainReplacement)) continue;
    for (const pc of propertyChanges) {
      if (!Object.hasOwn(measured, pc.path)) continue;
      const measurement = measured[pc.path]!;
      if (!refusesRemoval(measurement)) continue;
      const emptied = emptiedAndRefused(measurement, pc.newValue);
      if (declaresCcProperty(pc.newValue) && !emptied) continue;
      if (nothingRecorded(record.properties?.[pc.path])) continue;
      const declared = (sibling: string): boolean =>
        siblingDeclared(sibling, propertyChanges, record.properties);
      if (
        !refusalAppliesBeside(measurement, declared, (key) => {
          const change = propertyChanges.find((item) => item.path === key);
          const previous = record.properties?.[key];
          return [previous, change ? change.newValue : previous];
        })
      )
        continue;
      if (
        measurement.onlyViaCloudControl &&
        !input.routesToCloudControl?.(logicalId, change, record)
      )
        continue;
      refused.push({
        logicalId,
        resourceType: change.resourceType,
        property: pc.path,
        measurement,
        ...(emptied ? { emptied: true } : {}),
      });
    }
  }
  return refused;
}

/** The error code of the deploy's refusal. */
export const CC_TOP_LEVEL_REMOVAL_REFUSED = 'CC_TOP_LEVEL_REMOVAL_REFUSED';

function rowText(refusal: CcTopLevelRemovalRefusal): string {
  return (
    `${displayIdent(refusal.logicalId)} (${displayIdent(refusal.resourceType)}): ` +
    `${displayIdent(refusal.property)} is ${refusal.emptied === true ? 'emptied in' : 'removed from'} the template, but ` +
    `${refusal.measurement.cause ?? 'AWS cannot apply the removal'}. ` +
    `Instead: ${refusal.measurement.nextStep ?? 'keep the property in the template'}.`
  );
}

/** The deploy's refusal message. Names properties only, never their values. */
export function renderCcTopLevelRemovalRefusal(
  refusals: readonly CcTopLevelRemovalRefusal[],
  stackName: string
): string {
  return (
    safeMsg`Refusing to deploy ${displayStackName(stackName)}: ` +
    (refusals.length === 1
      ? 'a property removal cannot be applied'
      : `${refusals.length} property removals cannot be applied`) +
    `. No resource was changed.\n` +
    refusals.map((refusal) => `  - ${rowText(refusal)}`).join('\n')
  );
}

/** One `cdkd diff` `blocking` line per refused removal. */
export function ccTopLevelRemovalBlockingReason(refusal: CcTopLevelRemovalRefusal): string {
  return `${rowText(refusal)} cdkd deploy refuses this removal before any AWS call.`;
}
