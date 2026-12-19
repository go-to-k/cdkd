/**
 * Top-level removals measured for go-to-k/cdkd#8040, batch 4. The same
 * synthesized template through cdkd and a CloudFormation change set in
 * us-east-1, one property removed at a time, verified via the service API.
 *
 * cfn-verdict: cc-top-level-removal-refusals-batch-4 (dated in scripts/cfn-verdicts.ts)
 */
import { requiredInBatch8 } from './cc-top-level-removals-batch-8.js';
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

const BATCH_4 = { measuredOn: '2026-12-13', evidence: '#8040' } as const;
const RESET: CcRemovalMeasurement = { ...BATCH_4, verdict: 'reset' };
const KEPT: CcRemovalMeasurement = { ...BATCH_4, verdict: 'kept-cfn-parity' };

function refused(cause: string, nextStep: string): CcRemovalMeasurement {
  return { ...BATCH_4, verdict: 'refuse-cfn-fails', cause, nextStep };
}

export const CC_TOP_LEVEL_REMOVALS_BATCH_4: ReadonlyArray<
  readonly [string, Readonly<Record<string, CcRemovalMeasurement>>]
> = [
  [
    'AWS::DMS::DataProvider',
    {
      DataProviderName: KEPT,
      Description: KEPT,
      Settings: refused(
        'the DMS data provider handler cannot read engine settings from a missing Settings block',
        'keep Settings with the configuration for the selected engine'
      ),
      Tags: refused(
        'the DMS data provider update failed when Tags was removed, including when ExactSettings was also removed',
        'keep Tags and specify the tags to retain'
      ),
      Virtual: KEPT,
    },
  ],
  ['AWS::EC2::DHCPOptions', { Tags: RESET }],
  [
    'AWS::EC2::InstanceEventWindow',
    {
      Name: KEPT,
      Tags: RESET,
      CronExpression: {
        ...refused(
          'EC2 requires exactly one of TimeRanges and CronExpression',
          'keep CronExpression or specify TimeRanges instead'
        ),
        onlyWhileUndeclared: ['TimeRanges'],
      },
      TimeRanges: {
        ...refused(
          'EC2 requires exactly one of TimeRanges and CronExpression',
          'keep TimeRanges or specify CronExpression instead'
        ),
        onlyWhileUndeclared: ['CronExpression'],
      },
    },
  ],
  [
    'AWS::EC2::NetworkInterface',
    {
      Description: RESET,
      // Removing true is a replacement. Only an in-place update reaches this refusal.
      EnablePrimaryIpv6: refused(
        'EC2 cannot disable primary IPv6 when the explicitly disabled flag is removed',
        'keep EnablePrimaryIpv6 set to false'
      ),
      GroupSet: refused(
        'removing GroupSet leaves EC2 with no security groups to apply ("No attributes specified")',
        'specify the security group IDs to use in GroupSet'
      ),
      // The read model spells a delegated prefix as both count and list.
      // Dropping one alone left the prefix assigned. The IPv6 address pair
      // is asymmetric: removing the count keeps the addresses even under
      // CloudFormation, whereas removing the list releases them.
      Ipv4PrefixCount: { ...RESET, removeReadBack: ['Ipv4Prefixes'] },
      Ipv4Prefixes: { ...RESET, removeReadBack: ['Ipv4PrefixCount'] },
      Ipv6AddressCount: KEPT,
      Ipv6Addresses: { ...RESET, removeReadBack: ['Ipv6AddressCount'] },
      Ipv6PrefixCount: { ...RESET, removeReadBack: ['Ipv6Prefixes'] },
      Ipv6Prefixes: { ...RESET, removeReadBack: ['Ipv6PrefixCount'] },
      // As with a change to the list, Cloud Control accepts a removal but
      // leaves the secondaries assigned. The #7099 EC2 reconciliation clears them.
      PrivateIpAddresses: RESET,
      SecondaryPrivateIpAddressCount: KEPT,
      SourceDestCheck: refused(
        'removing SourceDestCheck sends EC2 no value ("No attributes specified")',
        'set SourceDestCheck explicitly to true or false'
      ),
      Tags: RESET,
    },
  ],
  ['AWS::EC2::TrafficMirrorFilter', { NetworkServices: RESET, Tags: RESET }],
  [
    'AWS::EC2::TrafficMirrorFilterRule',
    {
      Description: RESET,
      DestinationPortRange: RESET,
      Protocol: RESET,
      SourcePortRange: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::IVS::PlaybackRestrictionPolicy',
    {
      AllowedCountries: KEPT,
      AllowedOrigins: KEPT,
      EnableStrictOriginEnforcement: KEPT,
      Name: KEPT,
      Tags: RESET,
    },
  ],
  ['AWS::IoT::BillingGroup', { BillingGroupProperties: KEPT, Tags: RESET }],
  ['AWS::IoT::Thing', { AttributePayload: KEPT }],
  // Both handlers cleared the attribute payload but kept the group description.
  ['AWS::IoT::ThingGroup', { Tags: RESET, ThingGroupProperties: RESET }],
  // Batch 7 added the asset properties, hierarchies and interface relationships.
  [
    'AWS::IoTSiteWise::Asset',
    {
      AssetModelId: requiredInBatch8('AssetModelId'),
      AssetName: requiredInBatch8('AssetName'),
      AssetDescription: RESET,
      AssetExternalId: KEPT,
      AssetHierarchies: RESET,
      AssetProperties: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::IoTSiteWise::AssetModel',
    {
      AssetModelName: requiredInBatch8('AssetModelName'),
      AssetModelDescription: KEPT,
      AssetModelExternalId: refused(
        'IoT SiteWise cannot set an existing asset model external ID to null',
        'keep AssetModelExternalId in the template'
      ),
      AssetModelHierarchies: RESET,
      EnforcedAssetModelInterfaceRelationships: RESET,
      Tags: RESET,
    },
  ],
  [
    'AWS::Location::GeofenceCollection',
    {
      // CloudFormation failed with and without a simultaneous Tags removal.
      Description: refused(
        'Location requires a Description in the collection update, even when tags also change',
        'keep Description or set it to a new value'
      ),
      Tags: RESET,
    },
  ],
  ['AWS::Location::Map', { Description: KEPT, Tags: RESET }],
  ['AWS::Location::PlaceIndex', { DataSourceConfiguration: KEPT, Description: KEPT, Tags: RESET }],
  ['AWS::Location::RouteCalculator', { Description: KEPT, Tags: RESET }],
  [
    'AWS::Location::Tracker',
    { Description: KEPT, EventBridgeEnabled: KEPT, PositionFiltering: KEPT, Tags: RESET },
  ],
];
