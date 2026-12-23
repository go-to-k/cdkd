/**
 * go-to-k/cdkd#8040 batch 15: each refusal that a sibling property lifts, on both sides. The
 * siblings are written out here, not read from the ledger: a lost condition must fail a test.
 */
import { describe, expect, it } from 'vite-plus/test';
import { findCcTopLevelRemovalRefusals } from '../../../src/provisioning/cc-top-level-removals.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

type Props = Record<string, unknown>;

/** `kept` stays declared and unchanged; `changed` maps a key to [before, after]. */
function refused(
  resourceType: string,
  property: string,
  kept: Props = {},
  changed: Record<string, [unknown, unknown]> = {}
): boolean {
  const before = Object.fromEntries(
    Object.entries(changed).filter(([, [old]]) => old !== undefined).map(([k, [old]]) => [k, old])
  );
  const propertyChanges = [
    { path: property, oldValue: 'v', newValue: undefined, requiresReplacement: false },
    ...Object.entries(changed).map(([path, [oldValue, newValue]]) => ({
      path,
      oldValue,
      newValue,
      requiresReplacement: false,
    })),
  ];
  return findCcTopLevelRemovalRefusals({
    changes: new Map([
      ['R', { logicalId: 'R', resourceType, changeType: 'UPDATE', propertyChanges } as ResourceChange],
    ]),
    stateResources: {
      R: {
        resourceType,
        physicalId: 'p',
        provisionedBy: 'cc-api',
        properties: { [property]: 'v', ...kept, ...before },
      } as unknown as ResourceState,
    },
    routesToCloudControl: () => true,
  }).some((row) => row.property === property);
}

/** Refused with none of these; any one of them, kept or added in the same deploy, lifts it. */
const LIFTED_BY_A_DECLARED_SIBLING: ReadonlyArray<[string, string, readonly string[]]> = [
  ['AWS::EC2::Route', 'CarrierGatewayId', ['CoreNetworkArn', 'EgressOnlyInternetGatewayId', 'GatewayId', 'InstanceId', 'LocalGatewayId', 'NatGatewayId', 'NetworkInterfaceId', 'OdbNetworkArn', 'TransitGatewayId', 'VpcEndpointId', 'VpcPeeringConnectionId']],
  ['AWS::EC2::Route', 'CoreNetworkArn', ['CarrierGatewayId', 'EgressOnlyInternetGatewayId', 'GatewayId', 'InstanceId', 'LocalGatewayId', 'NatGatewayId', 'NetworkInterfaceId', 'OdbNetworkArn', 'TransitGatewayId', 'VpcEndpointId', 'VpcPeeringConnectionId']],
  ['AWS::MediaConnect::BridgeSource', 'FlowSource', ['NetworkSource']],
  ['AWS::MediaConnect::BridgeSource', 'NetworkSource', ['FlowSource']],
  ['AWS::NetworkFirewall::Firewall', 'VpcEndpoint', ['SubnetMappings', 'AvailabilityZoneMappings']],
  ['AWS::Route53RecoveryControl::SafetyRule', 'AssertionRule', ['GatingRule']],
  ['AWS::Route53RecoveryControl::SafetyRule', 'GatingRule', ['AssertionRule']],
];

/** Refused while this sibling stays; removing the sibling in the same deploy lifts it. */
const REFUSED_WHILE_A_SIBLING_STAYS: ReadonlyArray<[string, string, readonly string[]]> = [
  ['AWS::Config::ConformancePack', 'DeliveryS3Bucket', ['DeliveryS3KeyPrefix']],
  ['AWS::MGN::NetworkMigrationDefinition', 'VpcProvisioningStrategy', ['CidrMappings']],
  ['AWS::NetworkManager::ConnectAttachment', 'NatGatewaySupport', ['NatGatewayRules']],
  ['AWS::NetworkManager::DirectConnectGatewayAttachment', 'NatGatewaySupport', ['NatGatewayRules']],
  ['AWS::NetworkManager::SiteToSiteVpnAttachment', 'NatGatewaySupport', ['NatGatewayRules']],
  ['AWS::RDS::DBInstance', 'AutomaticBackupReplicationRegion', ['AutomaticBackupReplicationRetentionPeriod']],
  ['AWS::RDS::DBInstance', 'DomainAuthSecretArn', ['DomainDnsIps', 'DomainFqdn', 'DomainOu']],
  ['AWS::RDS::DBInstance', 'DomainDnsIps', ['DomainAuthSecretArn', 'DomainFqdn', 'DomainOu']],
  ['AWS::RDS::DBInstance', 'DomainFqdn', ['DomainAuthSecretArn', 'DomainDnsIps', 'DomainOu']],
  ['AWS::RDS::DBInstance', 'DomainOu', ['DomainAuthSecretArn', 'DomainDnsIps', 'DomainFqdn']],
];

/** Refused while this sibling does not change. */
const LIFTED_BY_A_CHANGED_SIBLING: ReadonlyArray<[string, string, string]> = [
  ['AWS::IoT::ScheduledAudit', 'DayOfMonth', 'Frequency'],
  ['AWS::IoT::ScheduledAudit', 'DayOfWeek', 'Frequency'],
  ['AWS::SSM::DefaultHostManagementConfiguration', 'CustomerManagedRoleArn', 'PermissionModel'],
  ['AWS::SecurityHub::FindingAggregator', 'Regions', 'RegionLinkingMode'],
];

describe('batch 15 refusals that a sibling lifts (go-to-k/cdkd#8040)', () => {
  it.each(LIFTED_BY_A_DECLARED_SIBLING)('%s %s: only as the last of its alternatives', (type, property, siblings) => {
    expect(refused(type, property)).toBe(true);
    for (const sibling of siblings) {
      expect(refused(type, property, { [sibling]: ['x'] }), `${sibling} kept`).toBe(false);
      expect(refused(type, property, {}, { [sibling]: [undefined, ['x']] }), `${sibling} added`).toBe(false);
      expect(refused(type, property, {}, { [sibling]: [['x'], undefined] }), `${sibling} removed too`).toBe(true);
    }
  });

  it.each(REFUSED_WHILE_A_SIBLING_STAYS)('%s %s: only while a sibling that needs it stays', (type, property, siblings) => {
    expect(refused(type, property)).toBe(false);
    for (const sibling of siblings) {
      expect(refused(type, property, { [sibling]: ['x'] }), `${sibling} kept`).toBe(true);
      expect(refused(type, property, {}, { [sibling]: [['x'], undefined] }), `${sibling} removed too`).toBe(false);
    }
  });

  it.each(LIFTED_BY_A_CHANGED_SIBLING)('%s %s: not when %s changes too', (type, property, sibling) => {
    expect(refused(type, property, { [sibling]: 'a' })).toBe(true);
    expect(refused(type, property, {}, { [sibling]: ['a', 'b'] })).toBe(false);
    expect(refused(type, property, {}, { [sibling]: ['a', undefined] })).toBe(false);
  });
});
