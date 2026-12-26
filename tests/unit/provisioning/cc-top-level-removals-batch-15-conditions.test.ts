/**
 * go-to-k/cdkd#8040 batch 15: each refusal that a sibling property lifts, on both sides. The
 * siblings are written out here, not read from the ledger: a lost condition must fail a test.
 */
import { describe, expect, it } from 'vite-plus/test';
import { retainedReferences } from '../../../src/analyzer/implicit-delete-deps.js';
import { stampRemovalShownKeys } from '../../../src/deployment/deploy-engine/removal-shown-keys.js';
import { confirmableRemovals } from '../../../src/provisioning/cloud-control/late-apply-settle.js';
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

/** Refused while the sibling ends the update with one of the first values, not with the others. */
const REFUSED_BY_A_SIBLING_VALUE: ReadonlyArray<
  [string, string, string, readonly string[], readonly string[]]
> = [
  ['AWS::IoT::EncryptionConfiguration', 'KmsAccessRoleArn', 'EncryptionType', ['CUSTOMER_MANAGED_KMS_KEY'], ['AWS_OWNED_KMS_KEY']],
  ['AWS::IoT::EncryptionConfiguration', 'KmsKeyArn', 'EncryptionType', ['CUSTOMER_MANAGED_KMS_KEY'], ['AWS_OWNED_KMS_KEY']],
  ['AWS::IoT::ScheduledAudit', 'DayOfMonth', 'Frequency', ['MONTHLY'], ['DAILY', 'WEEKLY', 'BIWEEKLY']],
  ['AWS::IoT::ScheduledAudit', 'DayOfWeek', 'Frequency', ['WEEKLY', 'BIWEEKLY'], ['DAILY', 'MONTHLY']],
  ['AWS::SSM::DefaultHostManagementConfiguration', 'CustomerManagedRoleArn', 'PermissionModel', ['SELF_MANAGED'], ['SERVICE_MANAGED']],
  ['AWS::SecurityHub::FindingAggregator', 'Regions', 'RegionLinkingMode', ['ALL_REGIONS_EXCEPT_SPECIFIED', 'SPECIFIED_REGIONS'], ['ALL_REGIONS', 'NO_REGIONS']],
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
      expect(refused(type, property, {}, { [sibling]: [undefined, ['x']] }), `${sibling} added`).toBe(true);
      expect(refused(type, property, {}, { [sibling]: [['x'], undefined] }), `${sibling} removed too`).toBe(false);
    }
  });

  it.each(REFUSED_BY_A_SIBLING_VALUE)('%s %s: only while %s takes it', (type, property, sibling, needs, others) => {
    expect(refused(type, property)).toBe(false);
    for (const value of needs) {
      expect(refused(type, property, { [sibling]: value }), `${value} kept`).toBe(true);
      expect(refused(type, property, {}, { [sibling]: [others[0], value] }), `changed to ${value}`).toBe(true);
    }
    for (const value of others) {
      expect(refused(type, property, { [sibling]: value }), `${value} kept`).toBe(false);
      expect(refused(type, property, {}, { [sibling]: [needs[0], value] }), `changed to ${value}`).toBe(false);
    }
  });

  it.each([
    ['KmsKeyArn', 'KmsAccessRoleArn'],
    ['KmsAccessRoleArn', 'KmsKeyArn'],
  ])('an IoT customer managed key: %s may go while %s stays, never both', (property, other) => {
    const type = 'AWS::IoT::EncryptionConfiguration';
    const mode = { EncryptionType: 'CUSTOMER_MANAGED_KMS_KEY' };
    expect(refused(type, property, { ...mode, [other]: 'arn' })).toBe(false);
    expect(refused(type, property, mode, { [other]: ['arn', undefined] })).toBe(true);
    expect(refused(type, property, mode, { [other]: [undefined, 'arn'] })).toBe(false);
    // AWS keeps the removed one, so the deploy does not warn about it and destroy orders its target.
    const arn = 'arn:aws:iam::<ACCOUNT_ID>:role/r';
    const record = { physicalId: 'p', resourceType: type, properties: { ...mode, [other]: 'x' }, attributes: {}, dependencies: [] };
    const target: ResourceState = { ...record };
    stampRemovalShownKeys(target, { ...record, properties: { ...record.properties, [property]: arn } }, { [property]: arn }, undefined);
    expect(target.ccRemovalShownKeys).toBeUndefined();
    expect(confirmableRemovals(type, record.properties, new Set([property]))).toEqual([]);
    expect([...retainedReferences({ ...record, observedProperties: { [property]: arn } })]).toEqual([arn]);
  });
});
