/**
 * NoDeleteInUse (CdkdRetainedReference.tla:107) -> each policy waits for every
 * live app naming it, including after the template removed the reference.
 * ExactApiEdges (:135) checks the retained API and child id together.
 * The model's Drop and DeletePolicy have no equivalent in the MBT harnesses.
 */
import fc from 'fast-check';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  computeImplicitDeleteEdges,
  projectCleanupTarget,
  retainedReferences,
} from '../../../src/analyzer/implicit-delete-deps.js';
import {
  RETAINED_ARN_PATHS,
  RETAINED_ID_LISTS,
  RETAINED_ID_MEMBERS,
  RETAINED_NAMES,
  RETAINED_OTHER_KEYS,
} from '../../../src/analyzer/implicit-delete-retained-tables.js';
import { CC_TOP_LEVEL_REMOVALS, keepsRemovedValue } from '../../../src/provisioning/cc-top-level-removals.js';
import { buildDeleteGraph } from '../../../src/cli/commands/destroy-runner/under-lock-steps.js';
import { runDeletesInDependencyOrder } from '../../../src/cli/commands/destroy-runner/delete-dag.js';
import { scheduleSupersededDeletes } from '../../../src/cli/commands/destroy-runner/superseded-schedule.js';
import { buildDeletionDependencies } from '../../../src/deployment/deploy-engine/dependencies.js';
import { holdRemovalsOfKeptRows } from '../../../src/deployment/deploy-engine/nested-cleanup.js';
import {
  cleanupDeleteOrder,
  removalNodeId,
} from '../../../src/deployment/deploy-engine/replacement/cleanup-order.js';
import { supersededDependentsFirst } from '../../../src/deployment/superseded-resources.js';
import type { ResourceState, StackState, SupersededResourceRecord } from '../../../src/types/state.js';

const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
// Build the oracle from the schema. REST Deployment and V2 Integration
// place the parent at opposite ends of the Cloud Control identifier.
function schemaId(type: string, parent: string, api: string, child: string) {
  const schema = new URL(`../../fixtures/cfn-schemas/${type.replaceAll('::', '-')}.json`, import.meta.url);
  const { primaryIdentifier } = JSON.parse(readFileSync(schema, 'utf8')) as { primaryIdentifier: string[] };
  return primaryIdentifier.map(field => field === parent ? api : child).join('|');
}
const apiPairs = [
  ['AWS::ApiGatewayV2::Route', 'ApiId', 'Target', 'integrations/', 'AWS::ApiGatewayV2::Integration'],
  ['AWS::ApiGateway::Stage', 'RestApiId', 'DeploymentId', '', 'AWS::ApiGateway::Deployment'],
] as const;
const appType = 'AWS::ResilienceHub::App';
const policyType = 'AWS::ResilienceHub::ResiliencyPolicy';
const prefix = 'arn:aws:resiliencehub:us-east-1:<ACCOUNT_ID>:';
const policyArn = `${prefix}resiliency-policy/00000000-0000-0000-0000-000000000001`;
const groupName = '/service/reader';
const groupArn = `arn:aws:logs:us-east-1:<ACCOUNT_ID>:log-group:${groupName}`;
const group: ResourceState = {
  resourceType: 'AWS::Logs::LogGroup', physicalId: groupName, properties: {},
  attributes: { Arn: `${groupArn}:*` },
};
const detector: ResourceState = {
  resourceType: 'AWS::Logs::LogAnomalyDetector', physicalId: 'detector', properties: {},
  observedProperties: { LogGroupArnList: [groupArn] },
};
const app: ResourceState = {
  resourceType: appType,
  physicalId: `${prefix}app/00000000-0000-0000-0000-000000000002`,
  properties: { Name: 'app' },
  observedProperties: { ResiliencyPolicyArn: policyArn },
};
const policy: ResourceState = { resourceType: policyType, physicalId: policyArn, properties: {} };
const old = (logicalId: string, state: ResourceState): SupersededResourceRecord => ({
  logicalId,
  supersededAt: 1,
  state,
});

function stack(resources: StackState['resources']): StackState {
  return { version: 18, stackName: 'Stack', resources, outputs: {}, lastModified: 0 };
}

describe('delete a retained reference before its target (#8260)', () => {
  it('both deletes wait for the app after the template dropped its policy', () => {
    // The recorded state after the update. The old dependency and property
    // are gone. Cloud Control still reads back the association.
    const state = stack({ App: app, Policy: policy });
    // Pin the edge itself. A level index could give the same order by chance.
    const { dagBuilder, graph, blockingGraph } = buildDeleteGraph(state, logger as never);
    for (const g of [graph, blockingGraph]) {
      expect(dagBuilder.getDirectDependencies(g, 'App')).toContain('Policy');
    }
    const removal = buildDeletionDependencies(new Set(['Policy', 'App']), state, logger);
    expect(removal.get('Policy')).toEqual(new Set(['App']));
    const nodes = Object.entries(state.resources).map(([logicalId, record]) => ({
      id: removalNodeId(logicalId),
      kind: 'removal' as const,
      logicalId,
      resourceType: record.resourceType,
      dependencies: record.dependencies ?? [],
    }));
    expect(cleanupDeleteOrder(nodes, removal).get(removalNodeId('Policy'))).toEqual(
      new Set([removalNodeId('App')])
    );
    expect(state.resources['App']?.dependencies).toBeUndefined();
  });

  it('orders measured ARN fields and lists, ignoring reset, refused and unrelated keys', () => {
    let scalar = 0;
    let list = 0;
    let reset = 0;
    const other = `${policyArn}0`;
    for (const [resourceType, rows] of CC_TOP_LEVEL_REMOVALS) {
      for (const [key, row] of Object.entries(rows)) {
        const plural = /arn(?:s|list)$/i.test(key);
        const isArn = plural || key.toLowerCase().endsWith('arn');
        const kept = keepsRemovedValue(row);
        if (!isArn && !kept) continue;
        if (isArn && kept) {
          if (plural) list++;
          else scalar++;
        }
        if (isArn && row.verdict === 'reset') reset++;
        const logGroups = key === 'LogGroupArnList';
        const observed = logGroups ? [groupArn, `${groupArn}0:*`] : plural ? [other, policyArn, policyArn] : policyArn;
        const records = {
          Holder: { resourceType, properties: {}, observedProperties: { [key]: observed } },
          Target: logGroups ? group : policy,
          Other: logGroups
            ? { ...group, physicalId: groupName + '0', attributes: { Arn: groupArn + '0' } }
            : { ...policy, physicalId: other },
        };
        const edges = computeImplicitDeleteEdges(records).map((edge) => edge.after);
        const targets = plural ? ['Target', 'Other'] : ['Target'];
        expect(edges, `${resourceType}.${key}`).toEqual(isArn && kept ? targets : []);
      }
    }
    expect(scalar).toBeGreaterThanOrEqual(14);
    expect(list).toBeGreaterThanOrEqual(2);
    expect(reset).toBeGreaterThan(0);
  });

  it('classifies every measured kept Id(s), SecurityGroups or Target and orders only the matching physical resource and type', () => {
    const network = 'global-network-0123456789abcdef0';
    const site = 'site-0123456789abcdef0';
    const kms = '00000000-0000-0000-0000-000000000001';
    const cases = new Map<string, [string, string, string] | undefined>([
      ['AWS::ApiGatewayV2::Route.Target', ['AWS::ApiGatewayV2::Integration', 'integrations/abc1234', 'abcdefghij|abc1234']],
      ['AWS::ApiGateway::Stage.DeploymentId', ['AWS::ApiGateway::Deployment', 'abc1234', 'abc1234|abcdefghij']],
      // User and account metadata and a build image, not physical ids of stack resources.
      ['AWS::ApiGateway::ApiKey.CustomerId', undefined],
      ['AWS::IoTSiteWise::Asset.AssetExternalId', undefined],
      ['AWS::CodeBuild::Fleet.ImageId', undefined],
      ['AWS::WellArchitected::Workload.AccountIds', undefined],
      ['AWS::Cognito::UserPool.WebAuthnRelyingPartyID', undefined],
      ['AWS::EC2::VPNConnection.TransitGatewayId', ['AWS::EC2::TransitGateway', 'tgw-abcd1234', 'tgw-abcd1234']],
      ['AWS::EC2::VPNConnection.VpnGatewayId', ['AWS::EC2::VPNGateway', 'vgw-abcd1234', 'vgw-abcd1234']],
      ['AWS::NetworkManager::Device.SiteId', ['AWS::NetworkManager::Site', site, `${network}|${site}`]],
      ['AWS::KinesisVideo::Stream.KmsKeyId', ['AWS::KMS::Key', kms, kms]],
      ['AWS::Logs::LogAnomalyDetector.KmsKeyId', ['AWS::KMS::Key', kms, kms]],
      ['AWS::DocDB::DBCluster.VpcSecurityGroupIds', ['AWS::EC2::SecurityGroup', 'sg-abcd1234', 'sg-abcd1234']],
      // #8040 batch 12: a caller-supplied SRT stream identifier, not a resource reference.
      ['AWS::MediaConnect::FlowOutput.StreamId', undefined],
      // #8040 batch 13: caller-supplied SRT and Zixi identifiers, then a domain's subnets.
      ['AWS::MediaConnect::FlowSource.StreamId', undefined],
      ['AWS::MediaConnect::FlowOutput.RemoteId', undefined],
      ['AWS::SageMaker::Domain.SubnetIds', ['AWS::EC2::Subnet', 'subnet-abcd1234', 'subnet-abcd1234']],
      // #8040 batch 10.
      ['AWS::ApiGatewayV2::Stage.DeploymentId', ['AWS::ApiGatewayV2::Deployment', 'abc1234', 'abcdefghij|abc1234']],
      ['AWS::ApiGatewayV2::Stage.ClientCertificateId', ['AWS::ApiGateway::ClientCertificate', 'cert12', 'cert12']],
      ['AWS::ApiGateway::Stage.ClientCertificateId', ['AWS::ApiGateway::ClientCertificate', 'cert12', 'cert12']],
      ['AWS::ApiGatewayV2::Integration.ConnectionId', ['AWS::ApiGatewayV2::VpcLink', 'link12', 'link12']],
      ['AWS::EC2::TransitGateway.AssociationDefaultRouteTableId', ['AWS::EC2::TransitGatewayRouteTable', 'tgw-rtb-abcd1234', 'tgw-rtb-abcd1234']],
      ['AWS::EC2::TransitGateway.PropagationDefaultRouteTableId', ['AWS::EC2::TransitGatewayRouteTable', 'tgw-rtb-abcd1234', 'tgw-rtb-abcd1234']],
      ['AWS::SecretsManager::Secret.KmsKeyId', ['AWS::KMS::Key', kms, kms]],
      // #8040 batch 11.
      ['AWS::EC2::Instance.HostId', ['AWS::EC2::Host', 'h-0abcd1234', 'h-0abcd1234']],
      ['AWS::ElastiCache::CacheCluster.VpcSecurityGroupIds', ['AWS::EC2::SecurityGroup', 'sg-abcd1234', 'sg-abcd1234']],
      ['AWS::MemoryDB::Cluster.SecurityGroupIds', ['AWS::EC2::SecurityGroup', 'sg-abcd1234', 'sg-abcd1234']],
      ['AWS::RDS::DBCluster.PerformanceInsightsKmsKeyId', ['AWS::KMS::Key', kms, kms]],
      ['AWS::RDS::DBInstance.PerformanceInsightsKMSKeyId', ['AWS::KMS::Key', kms, kms]],
      ['AWS::RDS::DBProxy.VpcSecurityGroupIds', ['AWS::EC2::SecurityGroup', 'sg-abcd1234', 'sg-abcd1234']],
      ['AWS::RDS::DBProxyEndpoint.VpcSecurityGroupIds', ['AWS::EC2::SecurityGroup', 'sg-abcd1234', 'sg-abcd1234']],
      ['AWS::RedshiftServerless::Namespace.KmsKeyId', ['AWS::KMS::Key', kms, kms]],
      ['AWS::Transfer::Profile.CertificateIds', ['AWS::Transfer::Certificate', 'cert-0abcd1234', 'cert-0abcd1234']],
      // A member node of the replication group itself, not another stack resource.
      ['AWS::ElastiCache::ReplicationGroup.SnapshottingClusterId', undefined],
      // Names a cluster, parameter group, snapshot or security group by SourceType.
      ['AWS::Redshift::EventSubscription.SourceIds', undefined],
      // #8040 batch 14.
      ['AWS::AmazonMQ::Broker.SecurityGroups', ['AWS::EC2::SecurityGroup', 'sg-abcd1234', 'sg-abcd1234']],
      ['AWS::ElastiCache::ServerlessCache.SecurityGroupIds', ['AWS::EC2::SecurityGroup', 'sg-abcd1234', 'sg-abcd1234']],
      ['AWS::DMS::ReplicationInstance.VpcSecurityGroupIds', ['AWS::EC2::SecurityGroup', 'sg-abcd1234', 'sg-abcd1234']],
      ['AWS::DocDB::DBCluster.MasterUserSecretKmsKeyId', ['AWS::KMS::Key', kms, kms]],
      ['AWS::EC2::ClientVpnEndpoint.SecurityGroupIds', ['AWS::EC2::SecurityGroup', 'sg-abcd1234', 'sg-abcd1234']],
      ['AWS::EC2::ClientVpnEndpoint.VpcId', ['AWS::EC2::VPC', 'vpc-abcd1234', 'vpc-abcd1234']],
      ['AWS::NetworkFirewall::Firewall.TransitGatewayId', ['AWS::EC2::TransitGateway', 'tgw-abcd1234', 'tgw-abcd1234']],
      ['AWS::Redshift::Cluster.KmsKeyId', ['AWS::KMS::Key', kms, kms]],
      ['AWS::Redshift::Cluster.VpcSecurityGroupIds', ['AWS::EC2::SecurityGroup', 'sg-abcd1234', 'sg-abcd1234']],
      ['AWS::Route53Resolver::ResolverRule.ResolverEndpointId', ['AWS::Route53Resolver::ResolverEndpoint', 'rslvr-out-abcd1234', 'rslvr-out-abcd1234']],
      ['AWS::SecurityAgent::AgentSpace.TargetDomainIds', ['AWS::SecurityAgent::TargetDomain', 'td-0abcd123-0123-5678-9abc-0123456789ab', 'td-0abcd123-0123-5678-9abc-0123456789ab']],
      // A foundation model, zone names and a policy name, then a group id read with the holder's instance (next test).
      ['AWS::OpenSearchMemory::Space.ExtractionModelId', undefined],
      ['AWS::AutoScaling::AutoScalingGroup.AvailabilityZoneIds', undefined],
      ['AWS::FSx::SnapmirrorRelationship.PolicyId', undefined],
      ['AWS::Connect::SecurityProfile.AllowedAccessControlHierarchyGroupId', undefined],
      // #8040 batch 16; the first is a user of an external directory.
      ['AWS::Connect::User.DirectoryUserId', undefined],
      ['AWS::DAX::Cluster.SecurityGroupIds', ['AWS::EC2::SecurityGroup', 'sg-abcd1234', 'sg-abcd1234']],
      ['AWS::DocDBElastic::Cluster.SubnetIds', ['AWS::EC2::Subnet', 'subnet-abcd1234', 'subnet-abcd1234']],
      ['AWS::DocDBElastic::Cluster.VpcSecurityGroupIds', ['AWS::EC2::SecurityGroup', 'sg-abcd1234', 'sg-abcd1234']],
      ['AWS::SecurityAgent::Application.DefaultKmsKeyId', ['AWS::KMS::Key', kms, kms]],
    ]);
    for (const [resourceType, rows] of CC_TOP_LEVEL_REMOVALS) {
      for (const [key, row] of Object.entries(rows)) {
        if (!keepsRemovedValue(row) || !/ids?$|^Target$|^SecurityGroups$/i.test(key)) continue;
        const name = `${resourceType}.${key}`;
        const entry = cases.get(name);
        expect(cases.delete(name), name).toBe(true);
        const [type, value, physicalId] = entry ?? ['AWS::EC2::VPNGateway', 'vgw-abcd1234', 'vgw-abcd1234'];
        const holder = {
          resourceType,
          physicalId: 'holder',
          properties: { GlobalNetworkId: network, RestApiId: 'abcdefghij', ApiId: 'abcdefghij' },
          observedProperties: { [key]: value },
        };
        const target = { resourceType: type, physicalId, properties: {} };
        const state = stack({
          Holder: holder,
          Target: target,
          WrongType: { ...target, resourceType: 'AWS::SSM::Parameter' },
          WrongId: { ...target, physicalId: physicalId + '0' },
          OtherNetwork: { ...target, physicalId: `${network}0|${site}` },
        });
        expect(computeImplicitDeleteEdges(state.resources), name).toEqual(
          entry ? [{ before: 'Holder', after: 'Target' }] : []
        );
        const order = buildDeleteGraph(state, logger as never);
        const { slots } = scheduleSupersededDeletes(
          { ...state, supersededResources: [old('Old', holder)] }, order, new Set()
        );
        expect(slots[entry ? 1 : order.executionLevels.length]?.[0]?.logicalId, name).toBe('Old');
        const invalid = { ...holder, observedProperties: { [key]: 'invalid/id' } };
        expect(retainedReferences(invalid), name).toEqual(new Set());
      }
    }
    expect([...cases.keys()]).toEqual([]);
  });

  it('orders a stage before the documentation version it keeps, of the same API only (#10009)', () => {
    const version = { resourceType: 'AWS::ApiGateway::DocumentationVersion', properties: {} };
    const state = stack({
      Holder: {
        resourceType: 'AWS::ApiGateway::Stage',
        physicalId: 'live',
        properties: { RestApiId: 'abcdefghij' },
        observedProperties: { DocumentationVersion: 'v 1.0/beta' },
      },
      Target: { ...version, physicalId: 'v 1.0/beta|abcdefghij' },
      OtherApi: { ...version, physicalId: 'v 1.0/beta|zzzzzzzzzz' },
      OtherVersion: { ...version, physicalId: 'v2|abcdefghij' },
    });
    expect(computeImplicitDeleteEdges(state.resources)).toEqual([{ before: 'Holder', after: 'Target' }]);
  });

  it('orders a kept integration ConnectionId before a REST API VPC link too, for a WebSocket API (#8040)', () => {
    for (const type of ['AWS::ApiGateway::VpcLink', 'AWS::ApiGatewayV2::VpcLink']) {
      const target = { resourceType: type, physicalId: 'link12', properties: {} };
      const state = stack({
        Holder: {
          resourceType: 'AWS::ApiGatewayV2::Integration',
          physicalId: 'holder',
          properties: { ApiId: 'abcdefghij' },
          observedProperties: { ConnectionId: 'link12' },
        },
        Target: target,
        WrongType: { ...target, resourceType: 'AWS::SSM::Parameter' },
        WrongId: { ...target, physicalId: 'link120' },
      });
      expect(computeImplicitDeleteEdges(state.resources), type).toEqual([{ before: 'Holder', after: 'Target' }]);
    }
  });

  const connect = 'arn:aws:connect:us-east-1:<ACCOUNT_ID>:instance/00000000-0000-0000-0000-00000000000a';
  const groupId = '00000000-0000-0000-0000-00000000000b';
  const arnOf = (service: string, name: string) => `arn:aws:${service}:us-east-1:<ACCOUNT_ID>:${name}`;
  it.each<[string, string, unknown, string, string, string?]>([
    ['AWS::Connect::SecurityProfile', 'AllowedAccessControlHierarchyGroupId', groupId,
      'AWS::Connect::UserHierarchyGroup', `${connect}/agent-group/${groupId}`, `${connect}/security-profile/${groupId}`],
    ['AWS::ElasticLoadBalancingV2::Listener', 'MutualAuthentication', { Mode: 'verify', TrustStoreArn: arnOf('elasticloadbalancing', 'truststore/t/1') },
      'AWS::ElasticLoadBalancingV2::TrustStore', arnOf('elasticloadbalancing', 'truststore/t/1')],
    ...['AWS::Elasticsearch::Domain', 'AWS::OpenSearchService::Domain'].map((domain): [string, string, unknown, string, string] => [
      domain, 'DomainEndpointOptions', { CustomEndpointEnabled: true, CustomEndpointCertificateArn: arnOf('acm', 'certificate/c1') },
      'AWS::CertificateManager::Certificate', arnOf('acm', 'certificate/c1'),
    ]),
    ['AWS::IVSChat::Room', 'LoggingConfigurationIdentifiers', [arnOf('ivschat', 'logging-configuration/a1')],
      'AWS::IVSChat::LoggingConfiguration', arnOf('ivschat', 'logging-configuration/a1')],
    ['AWS::MediaConnect::FlowSource', 'GatewayBridgeSource', { BridgeArn: arnOf('mediaconnect', 'bridge:1:b') },
      'AWS::MediaConnect::Bridge', arnOf('mediaconnect', 'bridge:1:b')],
    ['AWS::WorkSpaces::Workspace', 'VolumeEncryptionKey', arnOf('kms', 'key/00000000-0000-0000-0000-000000000001'), 'AWS::KMS::Key', arnOf('kms', 'key/00000000-0000-0000-0000-000000000001')],
    ['AWS::WorkSpaces::Workspace', 'VolumeEncryptionKey', '00000000-0000-0000-0000-000000000001', 'AWS::KMS::Key', '00000000-0000-0000-0000-000000000001'],
    ['AWS::WorkSpaces::Workspace', 'VolumeEncryptionKey', arnOf('kms', 'key/mrk-00000000000000000000000000000000'), 'AWS::KMS::ReplicaKey', arnOf('kms', 'key/mrk-00000000000000000000000000000000')],
    ['AWS::WorkSpaces::Directory', 'WorkspaceCreationProperties', { CustomSecurityGroupId: 'sg-0a1b', EnableInternetAccess: true },
      'AWS::EC2::SecurityGroup', 'sg-0a1b'],
    ['AWS::AppStream::Fleet', 'DomainJoinInfo', { DirectoryName: 'corp.example.com', OrganizationalUnitDistinguishedName: 'OU=a' },
      'AWS::AppStream::DirectoryConfig', 'corp.example.com'],
    ['AWS::MSK::Cluster', 'ConfigurationInfo', { Arn: arnOf('kafka', 'configuration/c/1'), Revision: 1 },
      'AWS::MSK::Configuration', arnOf('kafka', 'configuration/c/1')],
    ['AWS::NetworkSecurityManager::Deployment', 'AssociatedPolicyList', [{ PolicyArn: arnOf('network-security-manager', 'policy:p') }],
      'AWS::NetworkSecurityManager::Policy', arnOf('network-security-manager', 'policy:p')],
    ['AWS::NetworkSecurityManager::Deployment', 'AssociatedScopeList', [{ ScopeArn: arnOf('network-security-manager', 'scope:s') }],
      'AWS::NetworkSecurityManager::Scope', arnOf('network-security-manager', 'scope:s')],
    ['AWS::NetworkSecurityManager::Policy', 'AssociatedTemplateAndRuleList', [{ RuleArn: arnOf('network-security-manager', 'rule:r') }],
      'AWS::NetworkSecurityManager::Rule', arnOf('network-security-manager', 'rule:r')],
    ['AWS::NetworkSecurityManager::Policy', 'AssociatedTemplateAndRuleList', [{ TemplateArn: arnOf('network-security-manager', 'template:t') }],
      'AWS::NetworkSecurityManager::Template', arnOf('network-security-manager', 'template:t')],
    ['AWS::NetworkSecurityManager::Template', 'AssociatedRuleList', [{ RuleArn: arnOf('network-security-manager', 'rule:r') }],
      'AWS::NetworkSecurityManager::Rule', arnOf('network-security-manager', 'rule:r')],
    ['AWS::CodeConnections::Host', 'VpcConfiguration', { VpcId: 'vpc-0a1b' }, 'AWS::EC2::VPC', 'vpc-0a1b'],
    ['AWS::CodeConnections::Host', 'VpcConfiguration', { SubnetIds: ['subnet-0a1b'] }, 'AWS::EC2::Subnet', 'subnet-0a1b'],
    ['AWS::CodeConnections::Host', 'VpcConfiguration', { SecurityGroupIds: ['sg-0a1b'] }, 'AWS::EC2::SecurityGroup', 'sg-0a1b'],
    ...[...RETAINED_NAMES].flatMap(([holder, keys]) =>
      [...keys].map(([key, [type]]): [string, string, unknown, string, string] => {
        const value = key === 'Domain' ? 'd-0a1b' : 'group-1';
        return [holder, key, value, type, key === 'SnapshotCopyGrantName' ? arnOf('redshift', 'snapshotcopygrant:group-1') : value];
      })
    ),
    ['AWS::SageMaker::Domain', 'DomainSettings', { SecurityGroupIds: ['sg-0a1b'] }, 'AWS::EC2::SecurityGroup', 'sg-0a1b'],
    ['AWS::Redshift::Cluster', 'SnapshotCopyGrantName', 'Group-1', 'AWS::Redshift::SnapshotCopyGrant', arnOf('redshift', 'snapshotcopygrant:group-1')],
    ['AWS::SageMaker::UserProfile', 'UserSettings', { SecurityGroups: ['sg-0a1b'] }, 'AWS::EC2::SecurityGroup', 'sg-0a1b'],
    ['AWS::SageMaker::Domain', 'DefaultSpaceSettings', { SecurityGroups: ['sg-0a1b'] }, 'AWS::EC2::SecurityGroup', 'sg-0a1b'],
    ['AWS::Lambda::EventSourceMapping', 'SourceAccessConfigurations', [{ Type: 'VPC_SUBNET', URI: 'subnet:subnet-0a1b' }], 'AWS::EC2::Subnet', 'subnet-0a1b'],
    ['AWS::Lambda::EventSourceMapping', 'SourceAccessConfigurations', [{ Type: 'VPC_SECURITY_GROUP', URI: 'security_group:sg-0a1b' }], 'AWS::EC2::SecurityGroup', 'sg-0a1b'],
    ['AWS::AutoScaling::AutoScalingGroup', 'VPCZoneIdentifier', ['subnet-0a1b'], 'AWS::EC2::Subnet', 'subnet-0a1b'],
    ['AWS::DMS::InstanceProfile', 'VpcSecurityGroups', ['sg-0a1b'], 'AWS::EC2::SecurityGroup', 'sg-0a1b'],
    ['AWS::AppConfig::ConfigurationProfile', 'KmsKeyIdentifier', arnOf('kms', 'key/00000000-0000-0000-0000-000000000001'), 'AWS::KMS::Key', arnOf('kms', 'key/00000000-0000-0000-0000-000000000001')],
    ['AWS::CustomerProfiles::Domain', 'DefaultEncryptionKey', arnOf('kms', 'key/00000000-0000-0000-0000-000000000001'), 'AWS::KMS::Key', arnOf('kms', 'key/00000000-0000-0000-0000-000000000001')],
    ['AWS::DSQL::Cluster', 'KmsEncryptionKey', arnOf('kms', 'key/00000000-0000-0000-0000-000000000001'), 'AWS::KMS::Key', arnOf('kms', 'key/00000000-0000-0000-0000-000000000001')],
    ['AWS::GroundStation::MissionProfile', 'StreamsKmsKey', { KmsKeyArn: arnOf('kms', 'key/k1') }, 'AWS::KMS::Key', arnOf('kms', 'key/k1')],
    ['AWS::GroundStation::MissionProfile', 'StreamsKmsKey', { KmsAliasArn: arnOf('kms', 'alias/a1') }, 'AWS::KMS::Alias', arnOf('kms', 'alias/a1')],
    ['AWS::AppStream::Fleet', 'VpcConfig', { SubnetIds: ['subnet-0a1b'] }, 'AWS::EC2::Subnet', 'subnet-0a1b'],
    ['AWS::AppStream::Fleet', 'VpcConfig', { SecurityGroupIds: ['sg-0a1b'] }, 'AWS::EC2::SecurityGroup', 'sg-0a1b'],
    ['AWS::CodeBuild::Project', 'VpcConfig', { VpcId: 'vpc-0a1b' }, 'AWS::EC2::VPC', 'vpc-0a1b'],
    ['AWS::CodeBuild::Project', 'VpcConfig', { Subnets: ['subnet-0a1b'] }, 'AWS::EC2::Subnet', 'subnet-0a1b'],
    ['AWS::CodeBuild::Project', 'VpcConfig', { SecurityGroupIds: ['sg-0a1b'] }, 'AWS::EC2::SecurityGroup', 'sg-0a1b'],
    ['AWS::ECS::Service', 'NetworkConfiguration', { AwsvpcConfiguration: { Subnets: ['subnet-0a1b'] } }, 'AWS::EC2::Subnet', 'subnet-0a1b'],
    ['AWS::ECS::Service', 'NetworkConfiguration', { AwsvpcConfiguration: { SecurityGroups: ['sg-0a1b'] } }, 'AWS::EC2::SecurityGroup', 'sg-0a1b'],
    ['AWS::EMRServerless::Application', 'NetworkConfiguration', { SubnetIds: ['subnet-0a1b'] }, 'AWS::EC2::Subnet', 'subnet-0a1b'],
    ['AWS::EMRServerless::Application', 'NetworkConfiguration', { SecurityGroupIds: ['sg-0a1b'] }, 'AWS::EC2::SecurityGroup', 'sg-0a1b'],
    ['AWS::DAX::Cluster', 'SecurityGroupIds', ['sg-0a1b'], 'AWS::EC2::SecurityGroup', 'sg-0a1b'],
    ['AWS::DocDBElastic::Cluster', 'SubnetIds', ['subnet-0a1b'], 'AWS::EC2::Subnet', 'subnet-0a1b'],
    ['AWS::DocDBElastic::Cluster', 'VpcSecurityGroupIds', ['sg-0a1b'], 'AWS::EC2::SecurityGroup', 'sg-0a1b'],
    ['AWS::EMRServerless::Application', 'IdentityCenterConfiguration', { IdentityCenterInstanceArn: arnOf('sso', 'instance/ssoins-1') },
      'AWS::SSO::Instance', arnOf('sso', 'instance/ssoins-1')],
    ['AWS::Redshift::RedshiftIdcApplication', 'AuthorizedTokenIssuerList', [{ TrustedTokenIssuerArn: arnOf('sso', 'trustedTokenIssuer/ssoins-1/tti-1') }], 'AWS::SSO::TrustedTokenIssuer', arnOf('sso', 'trustedTokenIssuer/ssoins-1/tti-1')],
    ['AWS::ResilienceHubV2::Service', 'AssociatedSystems', [{ SystemArn: arnOf('resiliencehub', 'system/s:1') }],
      'AWS::ResilienceHubV2::System', arnOf('resiliencehub', 'system/s:1')],
    ['AWS::ResilienceHubV2::Service', 'DevOpsAgentConfiguration', { AgentSpaceArn: arnOf('aidevops', 'agentspace/a') },
      'AWS::DevOpsAgent::AgentSpace', arnOf('aidevops', 'agentspace/a')],
    ['AWS::SecurityAgent::Application', 'DefaultKmsKeyId', arnOf('kms', 'key/00000000-0000-0000-0000-000000000001'), 'AWS::KMS::Key', arnOf('kms', 'key/00000000-0000-0000-0000-000000000001')],
    ['AWS::SecurityLake::DataLake', 'EncryptionConfiguration', { KmsKeyId: '00000000-0000-0000-0000-000000000001' }, 'AWS::KMS::Key', '00000000-0000-0000-0000-000000000001'],
    ['AWS::SecurityLake::DataLake', 'ReplicationConfiguration', { Regions: ['us-west-2'], RoleArn: arnOf('iam', 'role/r') }, 'AWS::IAM::Role', arnOf('iam', 'role/r')],
    ['AWS::Redshift::Cluster', 'ElasticIp', '192.0.2.10', 'AWS::EC2::EIP', '192.0.2.10|eipalloc-0abc'],
    ['AWS::Transfer::Connector', 'EgressConfig',
      { VpcLattice: { ResourceConfigurationArn: arnOf('vpc-lattice', 'resourceconfiguration/rcfg-1'), PortNumber: 22 } },
      'AWS::VpcLattice::ResourceConfiguration', arnOf('vpc-lattice', 'resourceconfiguration/rcfg-1')],
  ])('orders %s before the target of its kept %s (#8040)', (resourceType, key, value, type, physicalId, holderId = 'holder') => {
    expect(keepsRemovedValue(CC_TOP_LEVEL_REMOVALS.get(resourceType)![key]!)).toBe(true);
    const holder = { resourceType, physicalId: holderId, properties: {}, observedProperties: { [key]: value } };
    const target = { resourceType: type, physicalId, properties: {} };
    const wrongId = physicalId.replace(/^([^|]*)/, '$10');
    const lookup = { resourceType: 'Custom::Lookup', physicalId: 'lookup', properties: {}, attributes: { Arn: physicalId } };
    expect(computeImplicitDeleteEdges(stack({
      Holder: holder,
      Target: target,
      WrongId: { ...target, physicalId: wrongId },
      WrongType: { ...target, resourceType: 'AWS::SSM::Parameter' },
      SameArn: lookup,
    }).resources)).toEqual([{ before: 'Holder', after: 'Target' }]);
    expect(retainedReferences({ ...holder, properties: { [key]: value } })).toEqual(new Set());
    for (const invalid of ['invalid/id', 7, null, { Other: 'x' }, { VpcId: 'invalid/id', SubnetIds: ['x'] }]) {
      expect(retainedReferences({ ...holder, observedProperties: { [key]: invalid } })).toEqual(new Set());
    }
  });

  it('classifies every measured kept name, group, key or network setting that could name another resource (go-to-k/cdkd#9325)', () => {
    // An account or service setting, a value outside the stack, or a target AWS deletes while it is named.
    const notReferences = new Set([
      'AWS::ApiGatewayV2::ApiMapping.ApiMappingKey',
      'AWS::ApiGatewayV2::Deployment.StageName',
      'AWS::ApiGatewayV2::Route.OperationName',
      'AWS::APIPortal::Portal.RumAppMonitorName',
      'AWS::Amplify::Branch.PullRequestEnvironmentName',
      'AWS::AppStream::Fleet.ImageName',
      'AWS::Chatbot::CustomAction.AliasName',
      'AWS::CloudFormation::StackSet.ExecutionRoleName',
      'AWS::Cognito::IdentityPool.DeveloperProviderName',
      'AWS::Cognito::UserPoolIdentityProvider.IdpIdentifiers',
      'AWS::DMS::Endpoint.DatabaseName',
      'AWS::DMS::Endpoint.ServerName',
      'AWS::DMS::InstanceProfile.NetworkType',
      'AWS::DMS::ReplicationInstance.NetworkType',
      'AWS::DRS::ReplicationConfigurationTemplate.AssociateDefaultSecurityGroup',
      'AWS::DataSync::LocationFSxWindows.Domain',
      'AWS::DataSync::LocationObjectStorage.AccessKey',
      'AWS::DataSync::LocationSMB.Domain',
      'AWS::DocDB::DBCluster.NetworkType',
      'AWS::DocDB::DBInstance.CACertificateIdentifier',
      'AWS::EC2::VerifiedAccessInstance.CidrEndpointsCustomSubDomain',
      'AWS::EKS::Cluster.KubernetesNetworkConfig',
      'AWS::EMR::Studio.IdpRelayStateParameterName',
      'AWS::ElastiCache::ReplicationGroup.ReplicasPerNodeGroup',
      'AWS::FSx::ClusterPeer.PeerClusterName',
      'AWS::FSx::SnapmirrorPolicy.NetworkCompressionEnabled',
      'AWS::GameLift::ContainerFleet.MetricGroups',
      'AWS::GameLift::Fleet.MetricGroups',
      'AWS::Glue::Crawler.DatabaseName',
      'AWS::Grafana::Workspace.OrganizationRoleName',
      'AWS::Grafana::Workspace.StackSetName',
      'AWS::InternetMonitor::Monitor.MaxCityNetworksToMonitor',
      'AWS::IoT::Authorizer.TokenKeyName',
      'AWS::KinesisVideo::Stream.DeviceName',
      'AWS::Lightsail::Database.CaCertificateIdentifier',
      'AWS::Lightsail::Instance.KeyPairName',
      'AWS::Lightsail::Instance.Networking',
      'AWS::Lightsail::LoadBalancer.TlsPolicyName',
      'AWS::Neptune::DBCluster.NetworkType',
      'AWS::RDS::DBCluster.NetworkType',
      'AWS::RDS::DBCluster.ReplicationSourceIdentifier',
      'AWS::RDS::DBInstance.CACertificateIdentifier',
      'AWS::RDS::DBInstance.DBClusterSnapshotIdentifier',
      'AWS::RDS::DBInstance.DomainIAMRoleName',
      'AWS::RDS::DBInstance.NetworkType',
      'AWS::RUM::AppMonitor.Domain',
      'AWS::Redshift::Cluster.EnhancedVpcRouting',
      'AWS::RedshiftServerless::Namespace.DbName',
      'AWS::RedshiftServerless::Workgroup.EnhancedVpcRouting',
      'AWS::RedshiftServerless::Workgroup.TrackName',
      'AWS::RolesAnywhere::Profile.AcceptRoleSessionName',
      'AWS::Route53::HostedZone.VPCs',
      'AWS::Route53GlobalResolver::FirewallRule.BlockOverrideDomain',
      'AWS::Route53RecoveryControl::Cluster.NetworkType',
      'AWS::SSM::Association.AutomationTargetParameterName',
      'AWS::SSM::Document.VersionName',
      'AWS::SageMaker::Domain.AppNetworkAccessType',
      'AWS::Timestream::InfluxDBCluster.DbParameterGroupIdentifier',
      'AWS::Transfer::Connector.SecurityPolicyName',
      'AWS::Transfer::Server.SecurityPolicyName',
      'AWS::VpcLattice::AccessLogSubscription.ServiceNetworkLogType',
      'AWS::VpcLattice::ResourceConfiguration.AllowAssociationToSharableServiceNetwork',
    ]);
    const tables = [RETAINED_ARN_PATHS, RETAINED_ID_LISTS, RETAINED_ID_MEMBERS, RETAINED_NAMES];
    const unclassified: string[] = [];
    let read = 0;
    for (const [type, rows] of CC_TOP_LEVEL_REMOVALS) {
      for (const [key, row] of Object.entries(rows)) {
        if (!keepsRemovedValue(row) || /(?:arn(?:s|list)?|ids?)$/i.test(key)) continue;
        if (!/(?:Names?|Groups?|Identifiers?|Key|Cluster|Domain|Queue|Topic|Bucket)$|Vpc|VPC|Network/.test(key)) continue;
        if (tables.some((table) => table.get(type)?.has(key)) || RETAINED_OTHER_KEYS.get(type) === key) {
          read++;
          continue;
        }
        // The resource's own name: `Name`, `DisplayName`, or the end of its type plus Name / Identifier.
        const stem = /^(.*?)(?:Display)?(?:Name|Identifier)$/.exec(key)?.[1];
        if (stem === '' ? type !== 'AWS::SSM::Association' : stem !== undefined && type.endsWith(stem)) continue;
        if (!notReferences.delete(`${type}.${key}`)) unclassified.push(`${type}.${key}`);
      }
    }
    expect(unclassified).toEqual([]);
    expect([...notReferences]).toEqual([]);
    expect(read).toBeGreaterThanOrEqual(25);
  });

  it('orders a flow source before the interface it names, only on the same flow (go-to-k/cdkd#9325)', () => {
    const flow = arnOf('mediaconnect', 'flow:1:f');
    const target = { resourceType: 'AWS::MediaConnect::FlowVpcInterface', physicalId: `${flow}|if-1`, properties: {} };
    expect(computeImplicitDeleteEdges(stack({
      Holder: {
        resourceType: 'AWS::MediaConnect::FlowSource', physicalId: 'source', properties: { FlowArn: flow },
        observedProperties: { VpcInterfaceName: 'if-1' },
      },
      Target: target,
      OtherFlow: { ...target, physicalId: `${flow}2|if-1` },
    }).resources)).toEqual([{ before: 'Holder', after: 'Target' }]);
  });

  it('matches a name the service stores in lower case, and only that one, in either case (go-to-k/cdkd#9325)', () => {
    const keepsCase = new Set([
      'AWS::CodeDeploy::DeploymentConfig', 'AWS::DataBrew::Dataset', 'AWS::DataBrew::Project', 'AWS::SSM::Document',
    ]);
    for (const [holder, keys] of RETAINED_NAMES) {
      for (const [key, [type]] of keys) {
        if (key === 'Domain' || key === 'SnapshotCopyGrantName') continue;
        const edges = computeImplicitDeleteEdges(stack({
          Holder: { resourceType: holder, physicalId: 'holder', properties: {}, observedProperties: { [key]: 'mygroup' } },
          Target: { resourceType: type, physicalId: 'MyGroup', properties: {} },
        }).resources);
        expect(edges.length, `${holder}.${key}`).toBe(keepsCase.has(type) ? 0 : 1);
      }
    }
  });

  it('matches a hierarchy group only in the Connect instance of the security profile (#8040)', () => {
    const other = connect.replace(/a$/, 'c');
    expect(computeImplicitDeleteEdges(stack({
      Holder: {
        resourceType: 'AWS::Connect::SecurityProfile', physicalId: `${other}/security-profile/${groupId}`, properties: {},
        observedProperties: { AllowedAccessControlHierarchyGroupId: groupId },
      },
      Target: { resourceType: 'AWS::Connect::UserHierarchyGroup', physicalId: `${connect}/agent-group/${groupId}`, properties: {} },
    }).resources)).toEqual([]);
  });

  it('matches an Elastic IP recorded by allocation id and a DMS subnet group in either case (#8040)', () => {
    const edges = (resourceType: string, key: string, value: string, target: Partial<ResourceState>) =>
      computeImplicitDeleteEdges(stack({
        Holder: { resourceType, physicalId: 'holder', properties: {}, observedProperties: { [key]: value } },
        Target: { resourceType: '', physicalId: '', properties: {}, ...target },
      }).resources).length;
    const eip = (PublicIp: string) => ({ resourceType: 'AWS::EC2::EIP', physicalId: 'eipalloc-0abc', attributes: { PublicIp } });
    expect(edges('AWS::Redshift::Cluster', 'ElasticIp', '192.0.2.10', eip('192.0.2.10'))).toBe(1);
    expect(edges('AWS::Redshift::Cluster', 'ElasticIp', '192.0.2.10', eip('192.0.2.11'))).toBe(0);
    // The cleanup of a deploy keeps the address without the attributes.
    const { attributes: _dropped, ...bare } = { ...eip('192.0.2.10'), ...projectCleanupTarget({ ...eip('192.0.2.10'), properties: {} }) };
    expect(edges('AWS::Redshift::Cluster', 'ElasticIp', '192.0.2.10', bare)).toBe(1);
    const group = { resourceType: 'AWS::DMS::ReplicationSubnetGroup', physicalId: 'MyGroup' };
    expect(edges('AWS::DMS::InstanceProfile', 'SubnetGroupIdentifier', 'mygroup', group)).toBe(1);
    expect(edges('AWS::DMS::InstanceProfile', 'SubnetGroupIdentifier', 'MyGroup', group)).toBe(1);
    expect(edges('AWS::DMS::InstanceProfile', 'SubnetGroupIdentifier', 'other', group)).toBe(0);
  });

  it('reads every kept DocDB security group of a list, and none while the template declares them (#8543)', () => {
    const cluster = (properties: Record<string, unknown>) => ({
      resourceType: 'AWS::DocDB::DBCluster', physicalId: 'c', properties,
      observedProperties: { VpcSecurityGroupIds: ['sg-0a1b', 'sg-0c2d', 'not-a-group'] },
    });
    expect([...retainedReferences(cluster({}))].length).toBe(2);
    expect(retainedReferences(cluster({ VpcSecurityGroupIds: ['sg-0a1b'] }))).toEqual(new Set());
  });

  it.each(apiPairs)('orders %s by the observed child and parent API (#8328)', (type, parent, key, prefix, childType) => {
    const api = 'abcdefghij';
    const id = 'abc1234';
    const holder = {
      resourceType: type, physicalId: 'holder', properties: { [parent]: api },
      observedProperties: { [parent]: api, [key]: prefix + id },
    };
    const target = { resourceType: childType, physicalId: id, properties: { [parent]: api } };
    const state = stack({ Holder: holder, Target: target });
    const { dagBuilder, graph, blockingGraph } = buildDeleteGraph(state, logger as never);
    for (const g of [graph, blockingGraph]) {
      expect(dagBuilder.getDirectDependencies(g, 'Holder')).toEqual(['Target']);
    }
    expect(buildDeletionDependencies(new Set(['Holder', 'Target']), state, logger).get('Target')).toEqual(new Set(['Holder']));
    for (const value of [null, undefined]) {
      expect(retainedReferences({ ...holder, properties: { [parent]: api, [key]: value } })).toEqual(retainedReferences(holder));
    }
    for (const value of ['invalid/id', prefix + id + '/more', '', '***', [prefix + id]]) {
      expect(retainedReferences({ ...holder, observedProperties: { [key]: value } })).toEqual(new Set());
    }
    expect(retainedReferences({ ...holder, properties: { [parent]: api, [key]: prefix + 'other' } })).toEqual(new Set());
    expect(retainedReferences({ ...holder, properties: {}, observedProperties: { [key]: prefix + id } })).toEqual(new Set());
    expect(retainedReferences({ ...holder, properties: { [parent]: 'otherapi01' } })).toEqual(new Set());
  });

  it('ExactApiEdges: recover only the matching API and physical copy through cleanup (#8328)', () => {
    const token = fc.stringMatching(/^[a-z0-9]{7}$/);
    fc.assert(fc.property(fc.constantFrom(...apiPairs), token, token, fc.boolean(), fc.boolean(),
      ([type, parent, key, prefix, childType], part, id, composite, observedOnly) => {
        const api = 'api' + part;
        const holder = {
          resourceType: type, physicalId: api + '|holder', properties: {},
          observedProperties: { [parent]: api, [key]: prefix + id },
        };
        const child = (owner: string, localId: string) => ({
          resourceType: childType, physicalId: composite ? schemaId(childType, parent, owner, localId) : localId,
          properties: composite || observedOnly ? {} : { [parent]: owner },
          observedProperties: observedOnly && !composite ? { [parent]: owner } : {},
        });
        const resources = {
          Holder: holder, Match: child(api, id), OtherApi: child('alt' + part, id), OtherId: child(api, id + 'x'),
        };
        expect(computeImplicitDeleteEdges(resources)).toEqual([{ before: 'Holder', after: 'Match' }]);
        const nodes = Object.entries(resources).map(([logicalId, record]) => ({
          id: logicalId, logicalId, kind: 'deferred' as const, resourceType: record.resourceType,
          physicalId: record.physicalId, dependencies: [], retainedRefs: retainedReferences(record),
          ...projectCleanupTarget(record),
        }));
        const cleanup = cleanupDeleteOrder(nodes);
        expect(cleanup.get('Match')).toEqual(new Set(['Holder']));
        for (const name of ['OtherApi', 'OtherId']) expect(cleanup.get(name)?.size ?? 0).toBe(0);
      }), { seed: 8328, numRuns: 100 });
  });

  it('matches key, replica and alias ARNs against their own stored ARN or their exact bare id', () => {
    const mrk = 'mrk-' + '0'.repeat(32);
    for (const [type, physicalId, attr] of [
      ['AWS::KMS::Key', mrk, 'Arn'],
      ['AWS::KMS::ReplicaKey', mrk, 'Arn'],
      ['AWS::KMS::Alias', 'alias/example', 'AliasArn'],
    ] as const) {
      const arn = `arn:aws:kms:us-east-1:<ACCOUNT_ID>:${physicalId.startsWith('alias/') ? physicalId : 'key/' + physicalId}`;
      const holder = { resourceType: 'AWS::KinesisVideo::Stream', observedProperties: { KmsKeyId: arn } };
      const target = { resourceType: type, physicalId, attributes: { [attr]: arn } };
      expect(computeImplicitDeleteEdges({
        Holder: holder,
        Target: target,
        NoArn: { resourceType: type, physicalId },
        OtherRegion: { ...target, attributes: { [attr]: arn.replace('east', 'west') } },
        OtherAccount: { ...target, attributes: { [attr]: arn.replace('<ACCOUNT_ID>', '<OTHER>') } },
        WrongType: { ...target, resourceType: 'AWS::SSM::Parameter', attributes: { Arn: arn } },
        WrongCopy: { ...target, physicalId: physicalId + '0' },
      })).toEqual([{ before: 'Holder', after: 'Target' }]);
      expect(computeImplicitDeleteEdges({
        Holder: { ...holder, observedProperties: { KmsKeyId: physicalId } },
        Target: { resourceType: type, physicalId },
      })).toEqual([{ before: 'Holder', after: 'Target' }]);
    }
  });

  it('matches the exact log group, including import and the two ARN spellings, never a stream or another type', () => {
    for (const arn of [groupArn, groupArn + ':*']) {
      const holder = { ...detector, observedProperties: { LogGroupArnList: [arn] } };
      const state = stack({
        Detector: holder,
        Group: group,
        Imported: { ...group, attributes: { LogGroupIdentity: `${groupArn}@1000` } },
        WrongType: { ...group, resourceType: 'AWS::SSM::Parameter', attributes: { Arn: arn } },
        WrongGroup: { ...group, physicalId: groupName + '0' },
        WrongRegion: { ...group, attributes: { Arn: groupArn.replace('east', 'west') } },
        WrongAccount: { ...group, attributes: { Arn: groupArn.replace('<ACCOUNT_ID>', '<OTHER>') } },
        Unknown: { ...group, attributes: {} },
      });
      expect(computeImplicitDeleteEdges(state.resources)).toEqual([
        { before: 'Detector', after: 'Group' }, { before: 'Detector', after: 'Imported' },
      ]);
      expect(buildDeletionDependencies(new Set(['Detector', 'Group']), state, logger).get('Group'))
        .toEqual(new Set(['Detector']));
    }
    const stream = { ...detector, observedProperties: { LogGroupArnList: [groupArn + ':log-stream:reader'] } };
    expect(computeImplicitDeleteEdges({ Detector: stream, Group: group })).toEqual([]);
  });

  it('compares an own ARN only, never an ARN in a sibling attribute, or injected cleanup data', () => {
    const arn = 'arn:aws:iam::<ACCOUNT_ID>:role/service';
    const holder = { resourceType: 'AWS::CloudWatch::Integration', observedProperties: { RoleArn: arn } };
    const role = { resourceType: 'AWS::IAM::Role', physicalId: 'service' };
    const spoof = { ...role, retainedTargetArn: arn };
    expect(computeImplicitDeleteEdges({
      Holder: holder,
      Role: { ...role, attributes: { Arn: arn } },
      Other: { ...role, attributes: { ServiceRoleArn: arn } },
      Spoof: spoof,
    })).toEqual([{ before: 'Holder', after: 'Role' }]);
  });

  it('ignores stale readbacks, non-references and records outside the removal set', () => {
    for (const observed of [undefined, policyArn + '0', '***', { Ref: 'Policy' }, [null, 4]]) {
      const holder = { ...app, observedProperties: { ResiliencyPolicyArn: observed } };
      expect(computeImplicitDeleteEdges({ App: holder, Policy: policy })).toEqual([]);
    }
    const changed = { ...app, properties: { ResiliencyPolicyArn: policyArn + '0' } };
    expect(computeImplicitDeleteEdges({ App: changed, Policy: policy })).toEqual([]);
    const otherType = { ...app, resourceType: 'Custom::App' };
    expect(computeImplicitDeleteEdges({ App: otherType, Policy: policy })).toEqual([]);
    // The projection belongs only to cleanup nodes. A stored bag cannot
    // supply or override it, even if it has a key of the same name.
    const extra = { ...app, observedProperties: {}, retainedRefs: [policyArn] };
    expect(computeImplicitDeleteEdges({ App: extra, Policy: policy })).toEqual([]);
    const stale = { ...app, retainedRefs: [] };
    expect(computeImplicitDeleteEdges({ App: stale, Policy: policy })).toEqual([
      { before: 'App', after: 'Policy' },
    ]);
    const mask = { ...app, observedProperties: { ResiliencyPolicyArn: '***' } };
    expect(retainedReferences(mask)).toEqual(new Set());
    expect(computeImplicitDeleteEdges({ App: mask, Policy: { ...policy, physicalId: '***' } })).toEqual([]);
    const state = stack({ App: app, Policy: policy });
    for (const id of ['App', 'Policy']) {
      const order = buildDeletionDependencies(new Set([id]), state, logger);
      expect(order).toEqual(new Map([[id, new Set()]]));
    }
  });

  it.each([null, undefined])('recovers the retained ARN after removing it with %s', (value) => {
    const holder = { ...app, properties: { ResiliencyPolicyArn: value } };
    expect(retainedReferences(holder)).toEqual(new Set([policyArn]));
  });

  it('NoDeleteInUse: each target waits for exactly its declared and retained users', () => {
    const seed = Number(process.env['CDKD_PBT_SEED'] ?? 8260);
    const numRuns = Number(process.env['CDKD_PBT_RUNS'] ?? 200);
    const association = fc.record({
      first: fc.boolean(),
      declared: fc.boolean(),
      removed: fc.constantFrom({}, { ResiliencyPolicyArn: null }, { ResiliencyPolicyArn: undefined }),
      deleting: fc.boolean(),
    });
    let shared = 0;
    fc.assert(
      fc.property(fc.array(association, { minLength: 2, maxLength: 8 }), (associations) => {
        const resources: StackState['resources'] = {
          First: policy,
          Second: { ...policy, physicalId: policyArn + '0' },
        };
        const ids = new Set(['First', 'Second']);
        const users = { First: new Set<string>(), Second: new Set<string>() };
        associations.forEach(({ first, declared, deleting, removed }, index) => {
          const id = `App${index}`;
          const target = first ? 'First' : 'Second';
          const reference = { ResiliencyPolicyArn: resources[target]!.physicalId };
          resources[id] = {
            ...app,
            physicalId: `${prefix}app/${index}`,
            observedProperties: reference,
            properties: declared ? reference : removed,
            ...(declared && { dependencies: [target] }),
          };
          if (deleting) {
            ids.add(id);
            users[target].add(id);
          }
        });
        if (associations.filter((a) => a.first && !a.declared && a.deleting).length >= 2) shared++;
        const state = stack(resources);
        const { dagBuilder, graph } = buildDeleteGraph(state, logger as never);
        associations.forEach(({ first }, index) => {
          const target = first ? 'First' : 'Second';
          expect(dagBuilder.getDirectDependencies(graph, `App${index}`)).toEqual([target]);
        });
        const removal = buildDeletionDependencies(ids, state, logger);
        expect(removal.get('First')).toEqual(users.First);
        expect(removal.get('Second')).toEqual(users.Second);
        // The replacement pass receives only the projected ARNs. It must
        // recover the same order without carrying the old snapshot.
        const deferred = [...ids].map((id) => {
          const record = resources[id]!;
          return {
            id,
            logicalId: id,
            kind: 'deferred' as const,
            resourceType: record.resourceType,
            properties: record.properties,
            physicalId: record.physicalId,
            dependencies: record.dependencies ?? [],
            retainedRefs: retainedReferences(record),
          };
        });
        const cleanup = cleanupDeleteOrder(deferred);
        expect(cleanup.get('First')).toEqual(users.First);
        expect(cleanup.get('Second')).toEqual(users.Second);
      }),
      { seed, numRuns, timeout: 1000 }
    );
    if (seed === 8260 && numRuns === 200) expect(shared).toBeGreaterThan(0);
  }, 30_000);

  it('pins the TLC witness: two apps dropped the same policy, both must finish first', () => {
    const state = stack({
      App1: app, App2: { ...app, physicalId: app.physicalId + '0' },
      Policy1: policy, Policy2: { ...policy, physicalId: policyArn + '0' },
    });
    const removal = buildDeletionDependencies(new Set(Object.keys(state.resources)), state, logger);
    expect(removal.get('Policy1')).toEqual(new Set(['App1', 'App2']));
    expect(removal.get('Policy2')).toEqual(new Set());
  });

  it('uses physical copies when scheduling old entries and yields to the recorded order', () => {
    const holder = old('App', app);
    const target = old('Policy', policy);
    const other = old('Policy', { ...policy, physicalId: policyArn + '0' });
    const rows = [target, other, holder];
    expect(supersededDependentsFirst(rows)).toEqual([other, holder, target]);
    const reversed = old('Policy', { ...policy, dependencies: ['App'] });
    expect(supersededDependentsFirst([holder, reversed])).toEqual([reversed, holder]);
    const plan = (resources: StackState['resources'], supersededResources: SupersededResourceRecord[]) => {
      const state = { ...stack(resources), supersededResources };
      return scheduleSupersededDeletes(state, buildDeleteGraph(state, logger as never), new Set()).slots;
    };
    expect(plan({ Policy: policy }, [holder])).toEqual([[holder], []]);
    const beforeBase = old('Policy', { ...policy, dependencies: ['Base'] });
    const base = { resourceType: 'AWS::SSM::Parameter', physicalId: 'base', properties: {} };
    expect(plan({ Base: base, App: app }, [beforeBase])).toEqual([[], [beforeBase], []]);
    expect(plan({ Base: base }, [beforeBase, holder])).toEqual([[holder, beforeBase], []]);
    // The current app holds only the current policy. The old policy can
    // precede the app, even though its replacement must follow that app.
    const beforeApp = old('Policy', { ...other.state, dependencies: ['App'] });
    expect(plan({ App: app, Policy: policy }, [beforeApp])).toEqual([[beforeApp], [], []]);
  });

  it('NoDeleteInUse: current and superseded copies interleave across real destroy levels', async () => {
    const seed = Number(process.env['CDKD_PBT_SEED'] ?? 8260);
    const numRuns = Number(process.env['CDKD_PBT_RUNS'] ?? 200);
    await fc.assert(
      fc.asyncProperty(fc.record({
        pair: fc.constantFrom(
          ...apiPairs.map(([type, parent, key, prefix, childType]) => ({
            holder: {
              resourceType: type, physicalId: 'holder', properties: { [parent]: 'abcdefghij' },
              observedProperties: { [key]: prefix + 'abc1234' },
            },
            target: { resourceType: childType, physicalId: 'abc1234', properties: { [parent]: 'abcdefghij' } },
          })),
          { holder: app, target: policy },
          { holder: detector, target: group },
          {
            holder: {
              resourceType: 'AWS::EC2::VPNConnection', physicalId: 'vpn-abc12345', properties: {},
              observedProperties: { VpnGatewayId: 'vgw-abc12345' },
            },
            target: { resourceType: 'AWS::EC2::VPNGateway', physicalId: 'vgw-abc12345', properties: {} },
          },
          {
            holder: {
              resourceType: 'AWS::NetworkManager::Device', physicalId: 'device-abc12345', properties: {},
              observedProperties: { SiteId: 'site-1234abcd', GlobalNetworkId: 'global-network-1234abcd' },
            },
            target: { resourceType: 'AWS::NetworkManager::Site', physicalId: 'global-network-1234abcd|site-1234abcd', properties: {} },
          }
        ),
        oldHolder: fc.boolean(),
        oldTarget: fc.boolean(),
        depth: fc.integer({ min: 0, max: 4 }),
        reverse: fc.boolean(),
      }), async ({ pair: { holder, target }, oldHolder, oldTarget, depth, reverse }) => {
        const base = { resourceType: 'AWS::SSM::Parameter', properties: {} };
        const resources: StackState['resources'] = {
          Holder: oldHolder ? { ...base, resourceType: holder.resourceType, physicalId: 'new-app' } : holder,
          Target: oldTarget ? { ...base, resourceType: target.resourceType, physicalId: target.physicalId + '0' } : { ...target, dependencies: ['Base'] },
          Base: { ...base, physicalId: 'base', dependencies: depth ? ['Extra1'] : [] },
          User: { ...base, physicalId: 'user', dependencies: ['Holder'] },
        };
        for (let i = 1; i <= depth; i++) {
          resources[`Extra${i}`] = { ...base, physicalId: `extra-${i}`, dependencies: i === depth ? [] : [`Extra${i + 1}`] };
        }
        const rows: SupersededResourceRecord[] = [];
        if (oldHolder) rows.push(old('Holder', holder));
        if (oldTarget) rows.push(old('Target', { ...target, dependencies: ['Base'] }));
        const state = { ...stack(resources), supersededResources: reverse ? rows.reverse() : rows };
        const graph = buildDeleteGraph(state, logger as never);
        const { executionLevels, slots } = scheduleSupersededDeletes(state, graph, new Set());
        const order: string[] = [];
        await runDeletesInDependencyOrder({
          ...graph,
          executionLevels,
          supersededSlots: slots,
          interrupted: () => false,
          deleteResource: async (id) => { order.push(resources[id]!.physicalId); },
          deleteSupersededRow: async (entry) => { order.push(entry.state.physicalId); },
        });
        for (const row of slots[executionLevels.length] ?? []) order.push(row.state.physicalId);
        const path = ['user', holder.physicalId, target.physicalId, 'base'];
        expect(order.filter((id) => path.includes(id))).toEqual(path);
        expect(order).toHaveLength(Object.keys(resources).length + rows.length);
      }),
      { seed, numRuns, timeout: 3000 }
    );
  }, 30_000);

  it.each([[true, ['Room', 'Logging']], [false, ['Logging', 'Room']]])(
    'deletes a logging configuration after the room that keeps it, and at once without the readback: %s (#8040)',
    async (readback, expected) => {
      // The cc-kept-removal-omission shape: only the room's delete waits for the network.
      const logging = arnOf('ivschat', 'logging-configuration/a1');
      const state = stack({
        Logging: { resourceType: 'AWS::IVSChat::LoggingConfiguration', physicalId: logging, properties: {} },
        Room: {
          resourceType: 'AWS::IVSChat::Room', physicalId: arnOf('ivschat', 'room/r1'), properties: { MaximumMessageLength: 321 },
          ...(readback && { observedProperties: { LoggingConfigurationIdentifiers: [logging] } }),
        },
        Network: { resourceType: 'AWS::NetworkManager::GlobalNetwork', physicalId: 'n1', properties: {}, dependencies: ['Room'] },
      });
      const order: string[] = [];
      await runDeletesInDependencyOrder({
        ...buildDeleteGraph(state, logger as never),
        supersededSlots: [],
        interrupted: () => false,
        deleteResource: async (id) => { order.push(id); },
        deleteSupersededRow: async () => {},
      });
      expect(order).toHaveLength(3);
      expect(order.filter((id) => id !== 'Network')).toEqual(expected);
    }
  );

  it('a kept old app holds its policy alone', () => {
    const held = new Map<string, string>();
    const removals = [policyArn, policyArn + '0'].map((physicalId, i) => ({
      logicalId: `Policy${i}`,
      physicalId,
      resourceType: policyType,
      dependencies: [],
      remove: async () => {},
    }));
    holdRemovalsOfKeptRows([old('App', app)], { held, removals, order: new Map(), unsent: () => {} });
    expect(held).toEqual(new Map([['Policy0', 'App']]));
  });

  it('an old app edge yields to an opposite removal path through a kept record', () => {
    const base = { resourceType: 'AWS::SSM::Parameter', properties: {} };
    const state = stack({
      Policy: { ...policy, dependencies: ['Kept'] },
      Kept: { ...base, physicalId: 'k', dependencies: ['User'] },
      User: { ...base, physicalId: 'u', dependencies: ['App'] },
    });
    const ids = new Set(['User', 'Policy']);
    const order = buildDeletionDependencies(ids, state, logger);
    const nodes = [...ids].map((logicalId) => ({
      ...state.resources[logicalId]!,
      logicalId,
      id: removalNodeId(logicalId),
      dependencies: state.resources[logicalId]!.dependencies!,
      kind: 'removal' as const,
    }));
    const holder = {
      resourceType: appType,
      id: 'old',
      logicalId: 'App',
      kind: 'deferred' as const,
      dependencies: [],
      retainedRefs: retainedReferences(app),
    };
    const waits = cleanupDeleteOrder([...nodes, holder], order);
    expect(waits.get('old')).toEqual(new Set([removalNodeId('User')]));
    expect(waits.get(removalNodeId('User'))).toEqual(new Set([removalNodeId('Policy')]));
    expect(waits.get(removalNodeId('Policy'))).toEqual(new Set());
  });
});
