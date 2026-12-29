import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { CLOUD_CONTROL_SLOTS } from '../../../scripts/parent-slot-classification.js';
import {
  deletesFirstOnCollision,
  replacesDeleteFirst,
} from '../../../src/deployment/delete-first-replacement-types.js';

const strategies = (
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, '../../fixtures/cfn-registry-replacement-strategies.json'),
      'utf8'
    )
  ) as { types: Record<string, string | null> }
).types;

const topLevel = (
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, '../../fixtures/cfn-registry-top-level-properties.json'),
      'utf8'
    )
  ) as { types: Record<string, string[][]> }
).types;
const readOnly = (
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, '../../fixtures/cfn-registry-read-only-paths.json'),
      'utf8'
    )
  ) as { types: Record<string, string[][]> }
).types;

/** Every property a template can set, with a value. */
const full = (type: string): Record<string, unknown> => {
  const assigned = new Set((readOnly[type] ?? []).filter((p) => p.length === 1).map((p) => p[0]));
  return Object.fromEntries(
    (topLevel[type] ?? [])
      .map(([key]) => key!)
      .filter((key) => !assigned.has(key))
      .map((key) => [
        key,
        key === 'LFTags'
          ? [{ CatalogId: '1', TagKey: 'a', TagValues: ['x'] }]
          : key === 'Cidr'
            ? '10.0.0.0/28'
            : { Name: `${key}-a`, IssuerUrl: `${key}-a` },
      ])
  );
};
const unchanged = (type: string) => ({ recorded: full(type), desired: full(type) });
const changing = (type: string, next: Record<string, unknown>) => ({
  recorded: full(type),
  desired: { ...full(type), ...next },
});

describe('delete-first replacement types (go-to-k/cdkd#9704)', () => {
  const stated = Object.keys(strategies).filter((t) => strategies[t] === 'delete_then_create');
  // The create takes the slot over.
  const TAKES_OVER = [
    'AWS::EC2::SubnetNetworkAclAssociation',
    'AWS::EC2::VPCDHCPOptionsAssociation',
  ];
  // AWS assigns the whole identifier and no name is known to be unique, so a collision would not
  // say whose copy it met: cdkd refuses. A new type here needs a slot or this verdict.
  const NO_KNOWN_SLOT = [
    'AWS::AmplifyGen3::DomainAssociation',
    'AWS::ApplicationSignals::InstrumentationConfig',
    'AWS::CloudWatch::Space',
    'AWS::Config::Connector',
    'AWS::Connect::Rule',
    'AWS::DRS::LaunchConfigurationTemplate',
    'AWS::DirectConnect::Connection',
    'AWS::DirectConnect::Lag',
    'AWS::DirectConnect::PrivateVirtualInterface',
    'AWS::DirectConnect::PublicVirtualInterface',
    'AWS::DirectConnect::TransitVirtualInterface',
    'AWS::EC2::IpamInternetRegistryAssociation',
    'AWS::EC2::LocalGatewayRouteTable',
    'AWS::EC2::LocalGatewayVirtualInterface',
    'AWS::EC2::LocalGatewayVirtualInterfaceGroup',
    'AWS::EC2::TransitGatewayConnectPeer',
    'AWS::EC2::VPNConcentrator',
    'AWS::EC2::VPNConnection',
    'AWS::EKS::CertificateAuthority',
    'AWS::IVS::StreamKey',
    'AWS::MGN::LaunchConfigurationTemplate',
    'AWS::MGN::ReplicationConfigurationTemplate',
    'AWS::ODB::AutonomousDatabase',
    'AWS::ODB::CloudAutonomousVmCluster',
    'AWS::ODB::CloudExadataInfrastructure',
    'AWS::ODB::CloudVmCluster',
    'AWS::ODB::OdbNetwork',
    'AWS::ODB::OdbPeeringConnection',
    'AWS::ObservabilityAdmin::DatasetIntegration',
    'AWS::SecurityHub::HubV2',
    'AWS::SecurityLake::DataLake',
    'AWS::SecurityLake::Subscriber',
    'AWS::StorageGateway::NFSFileShare',
    'AWS::StorageGateway::SMBFileShare',
    'AWS::UXC::AccountCustomization',
    'AWS::Wisdom::AssistantAssociation',
    'AWS::Wisdom::ContentAssociation',
  ];

  it('deletes first on a collision for every type that states the strategy and has a known slot', () => {
    expect(stated.length).toBeGreaterThan(80);
    const acts = stated.filter(
      (t) =>
        deletesFirstOnCollision(t, t, unchanged(t)) || replacesDeleteFirst(t, t, unchanged(t))
    );
    expect(stated.filter((t) => !acts.includes(t) && !TAKES_OVER.includes(t))).toEqual(
      NO_KNOWN_SLOT
    );
    const others = Object.keys(strategies).filter((t) => strategies[t] !== 'delete_then_create');
    expect(others.filter((t) => deletesFirstOnCollision(t, t, unchanged(t)))).toEqual([]);
  });

  it('never when nothing names the slot, or across a Type change', () => {
    const empty = { recorded: {}, desired: {} };
    // These allow one per account and Region, so the copy met is the old one.
    expect(stated.filter((t) => deletesFirstOnCollision(t, t, empty))).toEqual([
      'AWS::AppFabric::AppBundle',
      'AWS::Glue::IdentityCenterConfiguration',
      'AWS::IoT::CertificateProvider',
      'AWS::NetworkFlowMonitor::Scope',
      'AWS::SageMaker::Workforce',
    ]);
    const type = 'AWS::EC2::SubnetCidrReservation';
    expect(deletesFirstOnCollision('AWS::EC2::VPC', type, unchanged(type))).toBe(false);
  });

  it.each([
    ['AWS::EC2::TransitGatewayRoute', { DestinationCidrBlock: 'b' }, { TransitGatewayAttachmentId: 'b' }],
    ['AWS::LakeFormation::DataCellsFilter', { Name: 'b' }, { ColumnNames: ['b'] }],
    ['AWS::LakeFormation::PrincipalPermissions', { Principal: 'b' }, { Permissions: ['b'] }],
    ['AWS::LakeFormation::Tag', { CatalogId: 'b' }, { TagValues: ['b'] }],
    ['AWS::Transcribe::Vocabulary', { VocabularyName: 'b' }, { LanguageCode: 'b' }],
    ['AWS::Backup::RestoreTestingSelection', { RestoreTestingSelectionName: 'b' }, { ProtectedResourceType: 'b' }],
    ['AWS::Route53::QueryLoggingConfig', { HostedZoneId: 'b' }, { CloudWatchLogsLogGroupArn: 'b' }],
    ['AWS::CloudFront::FieldLevelEncryptionProfile', { FieldLevelEncryptionProfileConfig: { Name: 'b' } }, {}],
    [
      'AWS::CleanRooms::PrivacyBudgetTemplate',
      { Parameters: { ResourceArn: 'b' } },
      { AutoRefresh: 'b' },
    ],
    [
      'AWS::MediaConnect::FlowMediaStream',
      { MediaStreamName: 'b', MediaStreamId: 'b' },
      { MediaStreamName: 'b' },
    ],
    ['AWS::QuickSight::Account', { AccountName: 'b' }, { Edition: 'b' }],
    ['AWS::Shield::Protection', { ResourceArn: 'b' }, { Name: 'b' }],
    ['AWS::EC2::SubnetCidrReservation', { Cidr: '10.0.0.16/28' }, { Cidr: '10.0.0.0/27' }],
    ['AWS::EC2::SubnetCidrReservation', { SubnetId: 'b' }, { ReservationType: 'b' }],
  ])('%s: a copy asking for another slot met another resource', (type, moved, kept) => {
    expect(deletesFirstOnCollision(type, type, changing(type, moved))).toBe(false);
    expect(deletesFirstOnCollision(type, type, changing(type, kept))).toBe(true);
  });

  it.each([
    [
      'AWS::EC2::NetworkInterfaceAttachment',
      { NetworkInterfaceId: 'b', DeviceIndex: 'b' },
      { NetworkInterfaceId: 'b' },
    ],
    [
      'AWS::EC2::TransitGatewayRouteTableAssociation',
      { TransitGatewayAttachmentId: 'b' },
      { TransitGatewayRouteTableId: 'b' },
    ],
    ['AWS::Route53Profiles::ProfileAssociation', { ProfileId: 'b', Priority: 2 }, { ProfileId: 'b' }],
    [
      'AWS::Route53Profiles::ProfileAssociation',
      { ResourceId: 'b' },
      { ProfileId: 'b', Priority: undefined },
    ],
    ['AWS::Logs::AccountPolicy', { PolicyType: 'b' }, { PolicyName: 'b' }],
    ['AWS::EKS::IdentityProviderConfig', { ClusterName: 'b' }, { IdentityProviderConfigName: 'b', Oidc: 'b' }],
    [
      'AWS::LicenseManagerUserSubscriptions::LicenseServerEndpoint',
      { IdentityProviderArn: 'b' },
      { LicenseServerSettings: 'b' },
    ],
  ])('%s goes delete-first only for the slot the old copy holds', (type, moved, kept) => {
    expect(replacesDeleteFirst(type, type, changing(type, moved))).toBe(false);
    expect(replacesDeleteFirst(type, type, changing(type, kept))).toBe(true);
  });

  it('an LF-tag association meets its own copy only under the keys it holds', () => {
    const type = 'AWS::LakeFormation::TagAssociation';
    const tags = (...keys: string[]) =>
      changing(type, { LFTags: keys.map((TagKey) => ({ CatalogId: '1', TagKey, TagValues: ['y'] })) });
    expect(deletesFirstOnCollision(type, type, tags('a'))).toBe(true);
    expect(deletesFirstOnCollision(type, type, tags('b'))).toBe(false);
    expect(deletesFirstOnCollision(type, type, tags('a', 'b'))).toBe(false);
  });

  it('a default AWS reads back for an unset member is no difference', () => {
    const type = 'AWS::LakeFormation::PrincipalPermissions';
    const { Catalog: _unset, ...set } = full(type);
    const bags = { recorded: set, observed: { ...set, Catalog: '1' }, desired: set };
    expect(deletesFirstOnCollision(type, type, bags)).toBe(true);
    expect(
      deletesFirstOnCollision(type, type, { ...bags, desired: { ...set, Catalog: '2' } })
    ).toBe(false);
  });

  it('a plan with a value not known yet says the old copy may go', () => {
    const type = 'AWS::Route53::QueryLoggingConfig';
    const bags = changing(type, { HostedZoneId: { Ref: 'Zone' } });
    expect(deletesFirstOnCollision(type, type, { ...bags, planned: true })).toBe(true);
    expect(deletesFirstOnCollision(type, type, bags)).toBe(false);
  });

  // A cluster holds two CAs, so its create-first can succeed.
  const COEXISTS = ['AWS::EKS::CertificateAuthority'];
  it('a type measured to refuse a second copy goes delete-first without trying', () => {
    const refusing = Object.entries(CLOUD_CONTROL_SLOTS)
      .filter(([type, [verdict]]) => verdict === 'refuses' && stated.includes(type))
      .map(([type]) => type);
    expect(refusing.length).toBeGreaterThan(5);
    expect(refusing.filter((t) => !replacesDeleteFirst(t, t, unchanged(t)))).toEqual(COEXISTS);
  });
});
