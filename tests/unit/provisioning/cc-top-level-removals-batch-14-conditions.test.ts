/**
 * go-to-k/cdkd#8040 batch 14: each refusal that a sibling property lifts, on both sides. The
 * siblings are written out here, not read from the ledger: a lost condition must fail a test.
 */
import { describe, expect, it } from 'vite-plus/test';
import { ccRemovalsAwsKeeps } from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import { findCcTopLevelRemovalRefusals } from '../../../src/provisioning/cc-top-level-removals.js';
import { isStatefulRecreateTargetForReplace } from '../../../src/provisioning/stateful-types.js';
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
  ['AWS::Batch::JobQueue', 'ServiceEnvironmentOrder', ['ComputeEnvironmentOrder']],
  ['AWS::Comprehend::EntityRecognizerEndpoint', 'ModelArn', ['FlywheelArn']],
  ['AWS::CustomerProfiles::Integration', 'ObjectTypeName', ['ObjectTypeNames']],
  ['AWS::EC2::Route', 'VpcEndpointId', ['GatewayId', 'NatGatewayId', 'TransitGatewayId', 'VpcPeeringConnectionId', 'NetworkInterfaceId', 'InstanceId', 'EgressOnlyInternetGatewayId', 'CarrierGatewayId', 'LocalGatewayId', 'CoreNetworkArn', 'OdbNetworkArn']],
  ['AWS::ImageBuilder::ImagePipeline', 'ContainerRecipeArn', ['ImageRecipeArn']],
  ['AWS::ImageBuilder::ImagePipeline', 'ImageRecipeArn', ['ContainerRecipeArn']],
  ['AWS::MediaPackageV2::OriginEndpoint', 'DashManifests', ['HlsManifests', 'LowLatencyHlsManifests', 'MssManifests']],
  ['AWS::MediaPackageV2::OriginEndpoint', 'MssManifests', ['HlsManifests', 'LowLatencyHlsManifests', 'DashManifests']],
];

/** Refused while this sibling stays; removing the sibling in the same deploy lifts it. */
const REFUSED_WHILE_A_SIBLING_STAYS: ReadonlyArray<[string, string, readonly string[]]> = [
  ['AWS::Connect::SecurityProfile', 'AllowedAccessControlTags', ['TagRestrictedResources']],
  ['AWS::CustomerProfiles::ObjectType', 'Fields', ['Keys']],
  ['AWS::DynamoDB::GlobalTable', 'AttributeDefinitions', ['KeySchema', 'GlobalSecondaryIndexes', 'LocalSecondaryIndexes']],
  ['AWS::Neptune::EventSubscription', 'SourceIds', ['SourceType']],
  ['AWS::NetworkFirewall::Firewall', 'AvailabilityZoneMappings', ['TransitGatewayId']],
  ['AWS::NetworkFirewall::Firewall', 'SubnetMappings', ['VpcId']],
  ['AWS::PCS::ComputeNodeGroup', 'PurchaseOption', ['SpotOptions']],
  ['AWS::Route53::RecordSet', 'SetIdentifier', ['Weight', 'Region', 'Failover', 'GeoLocation', 'CidrRoutingConfig']],
];

/** Refused while this sibling does not change: AWS answers that there is nothing to update. */
const LIFTED_BY_A_CHANGED_SIBLING: ReadonlyArray<[string, string, string]> = [
  ['AWS::DAX::SubnetGroup', 'Description', 'SubnetIds'],
  ['AWS::EventSchemas::Schema', 'Description', 'Content'],
  ['AWS::FSx::DataRepositoryAssociation', 'ImportedFileChunkSize', 'S3'],
  ['AWS::FSx::DataRepositoryAssociation', 'S3', 'ImportedFileChunkSize'],
  ['AWS::OpenSearchServerless::SecurityConfig', 'Description', 'SamlOptions'],
  ['AWS::OpenSearchServerless::SecurityConfig', 'IamFederationOptions', 'Description'],
  ['AWS::OpenSearchServerless::SecurityConfig', 'SamlOptions', 'Description'],
  ['AWS::ApiGateway::DomainName', 'EndpointAccessMode', 'SecurityPolicy'],
  ['AWS::ApiGateway::RestApi', 'EndpointAccessMode', 'SecurityPolicy'],
];

describe('batch 14 refusals that a sibling lifts (go-to-k/cdkd#8040)', () => {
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
    expect(refused(type, property, { [sibling]: { a: 1 } })).toBe(true);
    expect(refused(type, property, {}, { [sibling]: [{ a: 1 }, { a: 2 }] })).toBe(false);
    expect(refused(type, property, {}, { [sibling]: [{ a: 1 }, undefined] })).toBe(false);
  });

  it.each(['AWS::ApiGateway::DomainName', 'AWS::ApiGateway::RestApi'])('%s EndpointAccessMode: not without a SecurityPolicy', (type) => {
    expect(refused(type, 'EndpointAccessMode')).toBe(false);
  });

  it('a template supplies the fields of a customer profile object type', () => {
    expect(refused('AWS::CustomerProfiles::ObjectType', 'Fields', { Keys: ['k'], TemplateId: 't' })).toBe(false);
  });

  it('a Neptune event subscription: only the whole removal, and not when a new name replaces it', () => {
    const find = (sourceIds: unknown, renamed: boolean): number =>
      findCcTopLevelRemovalRefusals({
        changes: new Map([
          ['R', {
            logicalId: 'R',
            resourceType: 'AWS::Neptune::EventSubscription',
            changeType: 'UPDATE',
            propertyChanges: [
              { path: 'SourceIds', oldValue: ['a', 'b'], newValue: sourceIds, requiresReplacement: false },
              ...(renamed ? [{ path: 'SubscriptionName', oldValue: 's', newValue: 't', requiresReplacement: true }] : []),
            ],
          } as ResourceChange],
        ]),
        stateResources: {
          R: {
            resourceType: 'AWS::Neptune::EventSubscription',
            physicalId: 's',
            provisionedBy: 'cc-api',
            properties: { SubscriptionName: 's', SourceType: 'db-cluster', SourceIds: ['a', 'b'] },
          } as unknown as ResourceState,
        },
        routesToCloudControl: () => true,
      }).length;
    expect(find(undefined, false)).toBe(1);
    expect(find(undefined, true)).toBe(0);
    // cdkd replaces it only with the flag the refusal names.
    expect(isStatefulRecreateTargetForReplace('AWS::Neptune::EventSubscription', {}, undefined)).toBeTruthy();
    // Not measured, so AWS decides.
    expect(refused('AWS::Neptune::EventSubscription', 'SourceIds', {}, { SourceType: ['db-cluster', 'db-instance'] })).toBe(false);
    expect(find([], false)).toBe(0);
    expect(find(['a'], false)).toBe(0);
  });

  it('a rollback keeps the SourceIds of a Neptune event subscription only while SourceType stays the same', () => {
    const kept = (restored: Props): string[] =>
      ccRemovalsAwsKeeps('AWS::Neptune::EventSubscription', restored, { SourceType: 'db-cluster', SourceIds: ['a'] });
    expect(kept({ SourceType: 'db-cluster' })).toEqual(['SourceIds']);
    expect(kept({ SourceType: 'db-instance' })).toEqual([]);
    expect(kept({})).toEqual([]);
  });

  it('leaves what was measured on one shape only to AWS', () => {
    // An IAM Identity Center or federation config, and a record that turns multivalue off.
    expect(refused('AWS::OpenSearchServerless::SecurityConfig', 'Description', { IamFederationOptions: { a: 1 } })).toBe(false);
    expect(refused('AWS::Route53::RecordSet', 'SetIdentifier', { MultiValueAnswer: false })).toBe(false);
    // DynamoDB disables the stream of a table with one Region.
    expect(refused('AWS::DynamoDB::GlobalTable', 'StreamSpecification', { Replicas: [{ Region: 'us-east-1' }] })).toBe(false);
  });
});
