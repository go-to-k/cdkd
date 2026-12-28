/**
 * Refusals are plan-time only: they never fire on a rollback replay, whose diff runs backward.
 * cfn-verdict: cc-top-level-removal-refusals (dated in scripts/cfn-verdicts.ts, #8006)
 */
import { RESET_16, refused16 } from './cc-top-level-removals-batch-16.js';
import { KEPT_10, RESET_10, refused10 } from './cc-top-level-removals-batch-10.js';
import { RESET_9 } from './cc-top-level-removals-batch-9.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../types/state.js';
import {
  planReplacesForCertain,
  type ReplacementCreatesWithSdk,
} from '../deployment/propagated-name-replacement.js';
import { displayIdent, displayStackName, safeMsg } from '../utils/display-safe.js';
import { RESET_8874 } from './cc-lifted-removal-rows.js';
import { LATER_REMOVAL_BATCHES } from './cc-removal-batches.js';
import { coerceCfnBoolean } from './config-shape.js';
import { findTopLevelRequiredViolation } from './top-level-required.js';
import { provenReadOnlyRemovalRefusal } from './cc-read-only-removal-proof.js';
import type { MeasuredValueShape } from './cc-measured-removal-shape.js';

export type CcRemovalVerdict =
  | 'reset'
  | 'kept-cfn-parity'
  | 'refuse-cfn-fails'
  | 'refuse-cc-cannot';

export function refusesRemoval(measurement: CcRemovalMeasurement | undefined): boolean {
  return measurement?.verdict === 'refuse-cfn-fails' || measurement?.verdict === 'refuse-cc-cannot';
}

export interface CcRemovalMeasurement {
  readonly verdict: CcRemovalVerdict;
  readonly measuredOn: string;
  readonly evidence: string;
  readonly cause?: string;
  readonly nextStep?: string;
  /** Refused only while at least one of these siblings stays declared. */
  readonly onlyWhileDeclared?: readonly string[];
  /** cfn-verdict: cc-top-level-removal-refusals (CloudFormation A/B in #8040) */
  readonly onlyWhileUndeclared?: readonly string[];
  /**
   * Refused only while this sibling list keeps the same members: a membership change gives the
   * handler something to modify.
   */
  readonly onlyWhileSetUnchanged?: string;
  readonly onlyViaCloudControl?: true;
  /** Such a row must also carry omitRemoval. */
  readonly schemaRequired?: true;
  readonly omitRemoval?: string;
  readonly removeReadBack?: readonly string[];
  readonly onlyWhileValue?: MeasuredValueShape;
  /** Refused only while this sibling ends the update with one of these values. */
  readonly onlyWhileSiblingValue?: {
    readonly property: string;
    readonly values: readonly (string | boolean)[];
    /** An undeclared sibling takes one of these values as its service default. */
    readonly orUndeclared?: true;
  };
  /**
   * Refused unless one of these siblings ends the update declared with a different value: AWS
   * drops this removal, then finds nothing to change.
   */
  readonly unlessSiblingChanges?: readonly string[];
  /** `unlessSiblingChanges` lifts nothing while this sibling changes too: AWS needs the removed value for it. */
  readonly liftNeedsUnchanged?: string;
  readonly onlyWhileMemberDeclared?: { readonly property: string; readonly member: string };
  /** Refused only while the recorded value of this property holds this member value. */
  readonly onlyWhileRecordedMember?: {
    readonly property: string;
    readonly member: string;
    readonly value: string;
  };
  readonly refusedWhenEmptied?: true;
  /** A refused row: AWS keeps the value where its conditions let the removal through. */
  readonly keptWhenAllowed?: true;
}

const BATCH_1 = { measuredOn: '2026-12-11', evidence: '#8040' } as const;
const RESET: CcRemovalMeasurement = { ...BATCH_1, verdict: 'reset' };
const KEPT: CcRemovalMeasurement = { ...BATCH_1, verdict: 'kept-cfn-parity' };
const BATCH_3 = { measuredOn: '2026-12-12', evidence: '#8040' } as const;
const RESET_3: CcRemovalMeasurement = { ...BATCH_3, verdict: 'reset' };
const KEPT_3: CcRemovalMeasurement = { ...BATCH_3, verdict: 'kept-cfn-parity' };

/** cfn-verdict: cc-top-level-removal-refusals (CloudFormation A/B in #8040) */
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
      PredictiveScalingPolicyConfiguration: refused16(
        'a predictive scaling policy needs its configuration and cannot become another policy type',
        'keep PredictiveScalingPolicyConfiguration in the template'
      ),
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
      AdjustmentType: refused16(
        'Auto Scaling requires AdjustmentType while PolicyType is SimpleScaling or StepScaling',
        'keep AdjustmentType in the template',
        {
          onlyWhileSiblingValue: {
            property: 'PolicyType',
            values: ['SimpleScaling', 'StepScaling'],
            orUndeclared: true,
          },
        }
      ),
      PolicyType: refused16(
        'without PolicyType the policy is SimpleScaling, which needs ScalingAdjustment',
        'keep PolicyType in the template',
        { onlyWhileUndeclared: ['ScalingAdjustment'] }
      ),
      PredictiveScalingConfiguration: refused16(
        'Auto Scaling requires PredictiveScalingConfiguration while PolicyType is PredictiveScaling',
        'keep PredictiveScalingConfiguration in the template',
        { onlyWhileSiblingValue: { property: 'PolicyType', values: ['PredictiveScaling'] } }
      ),
      ScalingAdjustment: refused16(
        'Auto Scaling requires ScalingAdjustment while PolicyType is SimpleScaling',
        'keep ScalingAdjustment, or change PolicyType to StepScaling with StepAdjustments in the same deploy',
        {
          onlyWhileSiblingValue: {
            property: 'PolicyType',
            values: ['SimpleScaling'],
            orUndeclared: true,
          },
        }
      ),
      StepAdjustments: refused16(
        'Auto Scaling requires StepAdjustments while PolicyType is StepScaling',
        'keep StepAdjustments in the template',
        { onlyWhileSiblingValue: { property: 'PolicyType', values: ['StepScaling'] } }
      ),
      TargetTrackingConfiguration: refused16(
        'Auto Scaling requires TargetTrackingConfiguration while PolicyType is TargetTrackingScaling',
        'keep TargetTrackingConfiguration in the template',
        { onlyWhileSiblingValue: { property: 'PolicyType', values: ['TargetTrackingScaling'] } }
      ),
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
      AllowedOAuthFlows: refused16(
        'Cognito requires AllowedOAuthFlows while AllowedOAuthFlowsUserPoolClient is true',
        'keep AllowedOAuthFlows, or set AllowedOAuthFlowsUserPoolClient to false and remove AllowedOAuthFlows and AllowedOAuthScopes together',
        { onlyWhileSiblingValue: { property: 'AllowedOAuthFlowsUserPoolClient', values: [true] } }
      ),
      AllowedOAuthScopes: refused16(
        'Cognito requires AllowedOAuthScopes while AllowedOAuthFlowsUserPoolClient is true',
        'keep AllowedOAuthScopes, or set AllowedOAuthFlowsUserPoolClient to false and remove AllowedOAuthFlows and AllowedOAuthScopes together',
        { onlyWhileSiblingValue: { property: 'AllowedOAuthFlowsUserPoolClient', values: [true] } }
      ),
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
      // VersionDescription is write-only, so cc-write-only-removals.ts decides it.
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
      InvocationConnectivityParameters: RESET_8874,
      KmsKeyIdentifier: RESET,
    },
  ],
  [
    'AWS::IAM::OIDCProvider',
    {
      IdentityCenterInstanceArn: RESET_16,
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
      IdentityCenterInstanceArn: RESET_16,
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
      // cfn-verdict: cc-top-level-removal-refusals (CloudFormation A/B in #8040)
      PrivateDnsEnabled: {
        ...BATCH_3,
        verdict: 'refuse-cfn-fails',
        onlyWhileDeclared: ['DnsOptions'],
        cause:
          'VPC Lattice requires PrivateDnsEnabled whenever DnsOptions is declared ("PrivateDnsEnabled is required when DnsOptions is provided"); Cloud Control and CloudFormation both fail this update',
        nextStep: 'remove DnsOptions in the same deploy, or keep PrivateDnsEnabled',
      },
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

export const CC_TOP_LEVEL_REMOVALS: ReadonlyMap<
  string,
  Readonly<Record<string, CcRemovalMeasurement>>
> = measuredTable(BATCH_1_ROWS, ...LATER_REMOVAL_BATCHES);

export function topLevelRequiredDecides(resourceType: string, property: string): boolean {
  return (
    findTopLevelRequiredViolation(resourceType, {}, undefined)?.missing.includes(property) === true
  );
}

export function topLevelRequiredRemovalMeasurement(property: string): CcRemovalMeasurement {
  return { ...requiredProperty(property), measuredOn: '2026-12-11', evidence: '#8082' };
}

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

export interface CcTopLevelRemovalRefusal {
  readonly logicalId: string;
  readonly resourceType: string;
  readonly property: string;
  readonly measurement: CcRemovalMeasurement;
  readonly emptied?: true;
}

function emptiedAndRefused(measurement: CcRemovalMeasurement, desired: unknown): boolean {
  return measurement.refusedWhenEmptied === true && Array.isArray(desired) && desired.length === 0;
}

export function declaresCcProperty(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function nothingRecorded(value: unknown): boolean {
  return !declaresCcProperty(value) || (Array.isArray(value) && value.length === 0);
}

/** AWS still holds the value after a removal cdkd completes, as after CloudFormation's. */
export function keepsRemovedValue(row: CcRemovalMeasurement): boolean {
  return row.verdict === 'kept-cfn-parity' || row.keptWhenAllowed === true;
}

function holdsSiblingValue(
  condition: NonNullable<CcRemovalMeasurement['onlyWhileSiblingValue']>,
  value: unknown
): boolean {
  if (!declaresCcProperty(value)) return condition.orUndeclared === true;
  return condition.values.some((wanted) =>
    typeof wanted === 'boolean' ? coerceCfnBoolean(value) === wanted : value === wanted
  );
}

/** A producer the deploy still changes may keep or change the planned value. */
function provesValue(row: PropertyChange | undefined): boolean {
  return !(
    row?.newValueKnownAfterDeploy ||
    row?.inPlacePropagated ||
    row?.replacementPropagated ||
    row?.maskedExpressionChanged
  );
}

/**
 * `planned` is the plan's own row for a sibling. A row with an unsettled value counts as a change
 * and proves no value: this refusal has no override.
 */
export function refusalAppliesBeside(
  measurement: CcRemovalMeasurement,
  declared: (sibling: string) => boolean,
  values: (sibling: string) => readonly [unknown, unknown],
  planned?: (sibling: string) => PropertyChange | undefined
): boolean {
  if (
    measurement.onlyWhileDeclared !== undefined &&
    !measurement.onlyWhileDeclared.some(declared)
  ) {
    return false;
  }
  if (measurement.onlyWhileUndeclared?.some(declared)) return false;
  const sibling = measurement.onlyWhileSiblingValue;
  if (sibling !== undefined) {
    if (!provesValue(planned?.(sibling.property))) return false;
    if (!holdsSiblingValue(sibling, values(sibling.property)[1])) return false;
  }
  const changes = (key: string): boolean => {
    const [before, after] = values(key);
    return declaresCcProperty(after) && (planned?.(key) !== undefined || before !== after);
  };
  if (measurement.unlessSiblingChanges?.some(changes)) {
    const needs = measurement.liftNeedsUnchanged;
    if (needs === undefined || !provesValue(planned?.(needs))) return false;
    const [before, after] = values(needs);
    if (!declaresCcProperty(after) || typeof after === 'object' || before === after) return false;
  }
  const recorded = measurement.onlyWhileRecordedMember;
  if (recorded !== undefined) {
    const holder = values(recorded.property)[0];
    if (typeof holder !== 'object' || holder === null) return false;
    if ((holder as Record<string, unknown>)[recorded.member] !== recorded.value) return false;
  }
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
  // EC2 adds and removes individual CIDRs: a reorder or absent/[] swap sends nothing. An
  // unresolved change may still supply one.
  const [before, after] = values(key);
  if (before === after) return true;
  if (!Array.isArray(before ?? []) || !Array.isArray(after ?? [])) return false;
  const oldMembers = new Set<unknown>(Array.isArray(before) ? before : []);
  const newMembers = new Set<unknown>(Array.isArray(after) ? after : []);
  return (
    oldMembers.size === newMembers.size && [...oldMembers].every((item) => newMembers.has(item))
  );
}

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
 * A replacement ceiling is still refused, as it may update in place. The record alone cannot tell
 * the update route.
 */
export function findCcTopLevelRemovalRefusals(input: {
  changes: ReadonlyMap<string, ResourceChange>;
  stateResources: Record<string, ResourceState>;
  /** Without it, a replacement that only propagates from a renamed resource stays refused. */
  template?: CloudFormationTemplate | undefined;
  stackName?: string | undefined;
  createsWithSdk?: ReplacementCreatesWithSdk | undefined;
  recreateTargetIds?: ReadonlySet<string> | undefined;
  routesToCloudControl?: (
    logicalId: string,
    change: ResourceChange,
    record: ResourceState
  ) => boolean;
  table?: ReadonlyMap<string, Readonly<Record<string, CcRemovalMeasurement>>>;
}): CcTopLevelRemovalRefusal[] {
  const table = input.table ?? CC_TOP_LEVEL_REMOVALS;
  const refused: CcTopLevelRemovalRefusal[] = [];
  for (const [logicalId, change] of input.changes) {
    if (change.changeType !== 'UPDATE') continue;
    const measured = table.get(change.resourceType) ?? {};
    if (!Object.hasOwn(input.stateResources, logicalId)) continue;
    const record = input.stateResources[logicalId];
    if (record === undefined) continue;
    if (
      planReplacesForCertain(logicalId, {
        changes: input.changes,
        resources: input.stateResources,
        template: input.template,
        stackName: input.stackName,
        createsWithSdk: input.createsWithSdk,
      })
    ) {
      continue;
    }
    if (input.recreateTargetIds?.has(logicalId) === true) continue;
    const propertyChanges = change.propertyChanges ?? [];
    for (const pc of propertyChanges) {
      const measurement = Object.hasOwn(measured, pc.path)
        ? measured[pc.path]
        : topLevelRequiredDecides(change.resourceType, pc.path)
          ? undefined
          : provenReadOnlyRemovalRefusal(change.resourceType, pc.path, record);
      if (measurement === undefined || !refusesRemoval(measurement)) continue;
      const emptied = emptiedAndRefused(measurement, pc.newValue);
      if (declaresCcProperty(pc.newValue) && !emptied) continue;
      if (nothingRecorded(record.properties?.[pc.path])) continue;
      const declared = (sibling: string): boolean =>
        siblingDeclared(sibling, propertyChanges, record.properties);
      const planned = (key: string): PropertyChange | undefined =>
        propertyChanges.find((item) => item.path === key);
      const values = (key: string): readonly [unknown, unknown] => {
        const row = planned(key);
        const previous = record.properties?.[key];
        return [previous, row ? row.newValue : previous];
      };
      if (!refusalAppliesBeside(measurement, declared, values, planned)) continue;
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

export const CC_TOP_LEVEL_REMOVAL_REFUSED = 'CC_TOP_LEVEL_REMOVAL_REFUSED';

function rowText(refusal: CcTopLevelRemovalRefusal): string {
  return (
    `${displayIdent(refusal.logicalId)} (${displayIdent(refusal.resourceType)}): ` +
    `${displayIdent(refusal.property)} is ${refusal.emptied === true ? 'emptied in' : 'removed from'} the template, but ` +
    `${refusal.measurement.cause ?? 'AWS cannot apply the removal'}. ` +
    `Instead: ${refusal.measurement.nextStep ?? 'keep the property in the template'}.`
  );
}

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

export function ccTopLevelRemovalBlockingReason(refusal: CcTopLevelRemovalRefusal): string {
  return `${rowText(refusal)} cdkd deploy refuses this removal before any AWS call.`;
}
