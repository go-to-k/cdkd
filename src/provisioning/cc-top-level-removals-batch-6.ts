/** cfn-verdict: cc-top-level-removal-refusals-batch-6 (dated in scripts/cfn-verdicts.ts) */
import { refused16, TAGS_RESET_9081 } from './cc-top-level-removals-batch-16.js';
import { KEPT_14 } from './cc-top-level-removals-batch-14.js';
import { RESET_13 } from './cc-top-level-removals-batch-13.js';
import { refused12 } from './cc-top-level-removals-batch-12.js';
import { RESET_9 } from './cc-top-level-removals-batch-9.js';
import { requiredInBatch8 } from './cc-top-level-removals-batch-8.js';
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

const BATCH_6 = { measuredOn: '2026-12-13', evidence: '#8040' } as const;
const RESET: CcRemovalMeasurement = { ...BATCH_6, verdict: 'reset' };
const KEPT: CcRemovalMeasurement = { ...BATCH_6, verdict: 'kept-cfn-parity' };

// Tags use a separate API and cannot supply the field UpdateRoom requires; an explicit empty
// logging list can.
const ROOM_SETTINGS = [
  'LoggingConfigurationIdentifiers',
  'MaximumMessageLength',
  'MaximumMessageRatePerSecond',
  'MessageReviewHandler',
  'Name',
];

function roomRemoval(property: string): CcRemovalMeasurement {
  return {
    ...BATCH_6,
    verdict: 'refuse-cfn-fails',
    onlyWhileUndeclared: ROOM_SETTINGS.filter((key) => key !== property),
    cause:
      'CloudFormation calls UpdateRoom without a room setting, which IVS Chat rejects even when tags remain',
    nextStep: 'declare at least one room setting such as MaximumMessageLength or Name',
  };
}

const NEEDS_DATAPOINTS: CcRemovalMeasurement = {
  ...BATCH_6,
  verdict: 'refuse-cfn-fails',
  cause: 'the CloudFormation MediaLive update handler fails when DatapointsToAlarm is absent',
  nextStep: 'specify DatapointsToAlarm explicitly in the alarm template',
};

export const CC_TOP_LEVEL_REMOVALS_BATCH_6: ReadonlyArray<
  readonly [string, Readonly<Record<string, CcRemovalMeasurement>>]
> = [
  [
    'AWS::GameLift::Alias',
    {
      Name: requiredInBatch8('Name'),
      RoutingStrategy: requiredInBatch8('RoutingStrategy'),
      Description: KEPT,
      Tags: RESET,
    },
  ],
  [
    'AWS::GameLift::GameSessionQueue',
    {
      LogConfiguration: RESET_13,
      Destinations: KEPT,
      FilterConfiguration: KEPT,
      NotificationTarget: KEPT,
      PriorityConfiguration: KEPT,
      CustomEventData: KEPT,
      PlayerLatencyPolicies: KEPT,
      Tags: RESET,
      TimeoutInSeconds: KEPT,
    },
  ],
  ['AWS::GameLift::Location', { Tags: RESET }],
  ['AWS::GameLift::MatchmakingRuleSet', { Tags: RESET }],
  [
    'AWS::IVS::Channel',
    {
      InsecureIngest: KEPT_14,
      MultitrackInputConfiguration: KEPT_14,
      RecordingConfigurationArn: KEPT_14,
      Authorized: KEPT,
      ContainerFormat: KEPT,
      LatencyMode: KEPT,
      Name: KEPT,
      Preset: KEPT,
      Tags: RESET,
      Type: KEPT,
    },
  ],
  ['AWS::IVS::EncoderConfiguration', { Tags: RESET }],
  [
    'AWS::IVSChat::Room',
    {
      LoggingConfigurationIdentifiers: KEPT_14,
      MessageReviewHandler: KEPT_14,
      MaximumMessageLength: roomRemoval('MaximumMessageLength'),
      MaximumMessageRatePerSecond: roomRemoval('MaximumMessageRatePerSecond'),
      Name: roomRemoval('Name'),
      // CloudFormation fails on an empty UpdateRoom, but Cloud Control clears tags directly. A
      // refusal would retain them on rollback.
      Tags: RESET,
    },
  ],
  [
    'AWS::KinesisVideo::SignalingChannel',
    {
      MessageTtlSeconds: {
        ...BATCH_6,
        verdict: 'refuse-cfn-fails',
        cause:
          'Kinesis Video rejects UpdateSignalingChannel without a message TTL ("No input specified")',
        nextStep: 'set MessageTtlSeconds to the desired lifetime in seconds',
      },
      Tags: RESET,
    },
  ],
  [
    'AWS::MediaConvert::JobTemplate',
    {
      AccelerationSettings: RESET,
      HopDestinations: RESET,
      Queue: RESET,
      Category: RESET,
      Description: RESET,
      Priority: RESET,
      StatusUpdateInterval: RESET,
      Tags: RESET,
    },
  ],
  ['AWS::MediaConvert::Preset', { Category: RESET, Description: RESET, Tags: RESET }],
  [
    'AWS::MediaLive::CloudWatchAlarmTemplate',
    {
      DatapointsToAlarm: NEEDS_DATAPOINTS,
      Description: { ...NEEDS_DATAPOINTS, onlyWhileUndeclared: ['DatapointsToAlarm'] },
      Tags: TAGS_RESET_9081,
    },
  ],
  ['AWS::MediaLive::CloudWatchAlarmTemplateGroup', { Description: KEPT, Tags: TAGS_RESET_9081 }],
  [
    'AWS::MediaLive::EventBridgeRuleTemplate',
    { Description: KEPT, EventTargets: RESET_9, Tags: TAGS_RESET_9081 },
  ],
  ['AWS::MediaLive::EventBridgeRuleTemplateGroup', { Description: KEPT, Tags: TAGS_RESET_9081 }],
  [
    'AWS::MediaLive::InputSecurityGroup',
    {
      WhitelistRules: refused12(
        'MediaLive requires at least one whitelist rule in an input security group',
        'keep at least one entry in WhitelistRules'
      ),
      Tags: RESET,
    },
  ],
  [
    'AWS::MediaPackageV2::Channel',
    {
      MultiviewConfiguration: refused16(
        'MediaPackage requires MultiviewConfiguration on a channel whose InputType is MULTIVIEW',
        'keep MultiviewConfiguration in the template'
      ),
      Description: RESET,
      InputSwitchConfiguration: RESET,
      OutputHeaderConfiguration: RESET,
      Tags: RESET,
    },
  ],
  ['AWS::MediaPackageV2::ChannelGroup', { Description: RESET, Tags: RESET }],
  [
    'AWS::MediaTailor::SourceLocation',
    {
      AccessConfiguration: refused12(
        'MediaTailor does not allow changing the access configuration of an existing source location',
        'keep AccessConfiguration or create a new source location'
      ),
      SegmentDeliveryConfigurations: RESET,
      Tags: RESET,
      DefaultSegmentDeliveryConfiguration: RESET_9,
    },
  ],
];
