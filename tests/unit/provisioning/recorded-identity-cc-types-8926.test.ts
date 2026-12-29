/**
 * Types that hold data and that only Cloud Control handles: a create must record the value AWS
 * assigned, and a delete must compare it with the live one.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const send = vi.hoisted(() => vi.fn());
const describeType = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: describeType },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: (): unknown => child };
  return { getLogger: () => child };
});

// The provider makes its own Redshift client; unmocked, it would call AWS where a Region is set.
vi.mock('@aws-sdk/client-redshift', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-redshift')>()),
  RedshiftClient: class {
    send = async (): Promise<unknown> => ({ Clusters: [] });
  },
}));

// Fraud Detector's own API deletes an event type (go-to-k/cdkd#9003).
vi.mock('@aws-sdk/client-frauddetector', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-frauddetector')>()),
  FraudDetectorClient: class {
    // The delete reads the event type itself first, whatever the record holds.
    send = (command: { constructor: { name: string } }): unknown =>
      command.constructor.name === 'GetEventTypesCommand'
        ? Promise.resolve({ eventTypes: [{ name: 'xm_event', createdTime: 'now' }] })
        : send(command);
    destroy = (): void => {};
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { RecordedIdentityMismatchError } from '../../../src/provisioning/recorded-identity.js';
import { DELETE_IDENTITY_ATTRIBUTES, isSameIdentityValue } from '../../../src/deployment/recorded-identity-attributes.js';
import { isUnexposedRecordedIdentity } from '../../../src/deployment/unexposed-identity-attribute.js';
import { SDK_PHYSICAL_ID_CLASSES } from '../../../src/deployment/physical-id-classes.js';

const registry = <T>(name: string): Record<string, T> =>
    (JSON.parse(readFileSync(join(__dirname, `../../fixtures/cfn-registry-${name}.json`), 'utf8')) as { types: Record<string, T> }).types;

const arn = (rest: string): string => `arn:aws:${rest.replaceAll('ACCT', '123456789012')}`;
/** `mine` is a value in the format AWS returned it. */
const ROWS: Array<[type: string, key: string, id: string, mine: string | number, other: string | number]> = [
  ['AWS::AccessAnalyzer::ArchiveRule', 'CreatedAt', arn('access-analyzer:us-east-1:ACCT:analyzer/x-f-analyzer/archive-rule/x-f-rule'), '2026-12-23T07:39:14Z', '2026-12-23T07:39:36Z'],
  ['AWS::AmplifyGen3::App', 'CreatedAt', arn('amplifygen3:us-east-1:ACCT:app/x-e-app'), '2026-12-23T07:38:24.532Z', '2026-12-23T07:38:48.903Z'],
  ['AWS::AmplifyGen3::IntegrationConfiguration', 'CreatedAt', arn('amplifygen3:us-east-1:ACCT:integration-configuration/x-e-integ'), '2026-12-23T07:44:17.368Z', '2026-12-23T07:44:40.855Z'],
  ['AWS::AppStream::AppBlock', 'CreatedTime', arn('appstream:us-east-1:ACCT:app-block/x-e-ab'), '2026-12-23T07:40:37.720Z', '2026-12-23T07:40:54.291Z'],
  ['AWS::AppStream::AppBlockBuilder', 'CreatedTime', 'x-e-abb', '2026-12-23T07:57:49.300Z', '2026-12-23T07:58:16.175Z'],
  ['AWS::AppStream::Application', 'CreatedTime', arn('appstream:us-east-1:ACCT:application/x-e-appl'), '2026-12-23T07:45:53.285Z', '2026-12-23T07:46:17.300Z'],
  ['AWS::AppStream::Entitlement', 'CreatedTime', 'x-e-stack|x-e-ent', '2026-12-23T07:37:13.905Z', '2026-12-23T07:37:30.226Z'],
  ['AWS::ApplicationSignals::ServiceLevelObjective', 'CreatedTime', arn('application-signals:us-east-1:ACCT:slo/x-d-slo'), 1798011416, 1798011437],
  ['AWS::Athena::WorkGroup', 'CreationTime', 'wg', '1797970666', '1797970803'],
  ['AWS::Backup::BackupAccessPoint', 'CreationTime', arn('backup:us-east-1:ACCT:accesspoint/x-d-ap2'), '2026-12-23T08:14:22.194Z', '2026-12-23T08:56:13.368Z'],
  ['AWS::Backup::RestoreTestingPlan', 'RestoreTestingPlanArn', 'x-k_rtp', arn('backup:us-east-1:ACCT:restore-testing-plan:x-k_rtp-f3c85ac2-d4ae-4bef-a02c-04cd51be3dc9'), arn('backup:us-east-1:ACCT:restore-testing-plan:x-k_rtp-f87c6be3-da7d-44fa-a2b6-48645c174e60')],
  ['AWS::Backup::TieringConfiguration', 'CreationTime', 'xd_tc', '2026-12-23T07:36:14.282Z', '2026-12-23T07:36:34.482Z'],
  ['AWS::Batch::ConsumableResource', 'CreatedAt', arn('batch:us-east-1:ACCT:consumable-resource/x-d-cr'), 1798011268754, 1798011289583],
  ['AWS::BedrockAgentCore::ApiKeyCredentialProvider', 'CreatedTime', arn('bedrock-agentcore:us-east-1:ACCT:token-vault/default/apikeycredentialprovider/x-d-apikey'), '2026-12-23T07:35:53.303Z', '2026-12-23T07:36:16.899Z'],
  ['AWS::BedrockAgentCore::GatewayRateLimit', 'CreatedAt', 'x-d-gw-t9ua3h34di|x-d-rl', '2026-12-23T07:40:16.844489457Z', '2026-12-23T07:40:36.927446600Z'],
  ['AWS::BedrockAgentCore::HarnessEndpoint', 'CreatedAt', arn('bedrock-agentcore:us-east-1:ACCT:harness/xd_h-jUCqtfuU4q/harness-endpoint/xd_ep'), '2026-12-23T07:40:51.105794381Z', '2026-12-23T07:52:24.599635813Z'],
  ['AWS::BedrockAgentCore::OAuth2CredentialProvider', 'CreatedTime', arn('bedrock-agentcore:us-east-1:ACCT:token-vault/default/oauth2credentialprovider/x-d-oauth'), '2026-12-23T07:36:05.314Z', '2026-12-23T07:36:32.504Z'],
  ['AWS::BedrockAgentCore::PaymentCredentialProvider', 'CreatedTime', arn('bedrock-agentcore:us-east-1:ACCT:token-vault/default/paymentcredentialprovider/x-d-pay'), '2026-12-23T07:40:16.791Z', '2026-12-23T07:40:40.373Z'],
  ['AWS::BedrockAgentCore::WorkloadIdentity', 'CreatedTime', 'x-d-wi', 1798011268707, 1798011288925],
  ['AWS::CloudFront::KeyValueStore', 'Id', 'kvs', '934fc20a-9c3d-4b18-9be1-14e6a6894ab2', '484b89e9-7019-46db-af01-19a88608cbdf'],
  ['AWS::CloudWatch::MetricStream', 'CreationDate', 'x-d-ms', 'Wed Dec 23 07:36:09 UTC 2026', 'Wed Dec 23 07:36:29 UTC 2026'],
  ['AWS::CloudWatch::View', 'CreatedAt', 'view.x-d-v', '2026-12-23T07:37:16.727Z', '2026-12-23T07:37:47.118Z'],
  ['AWS::Config::ConfigurationAggregator', 'ConfigurationAggregatorArn', 'x-k-agg', arn('config:us-east-1:ACCT:config-aggregator/config-aggregator-amqrants'), arn('config:us-east-1:ACCT:config-aggregator/config-aggregator-bxqnsqf5')],
  ['AWS::Config::StoredQuery', 'QueryId', 'x-f-query', 'query-nut1mkw6qf63qcvf', 'query-pti2x61tqfuezl0v'],
  ['AWS::CustomerProfiles::CalculatedAttributeDefinition', 'CreatedAt', 'xc-domain|xc_calc', '2026-12-23T07:40:13.678Z', '2026-12-23T07:40:34.031Z'],
  ['AWS::CustomerProfiles::Domain', 'CreatedAt', 'dom', '2026-12-22T20:24:40.978Z', '2026-12-22T20:28:01.112Z'],
  ['AWS::CustomerProfiles::DomainObjectType', 'CreatedAt', 'xc-domain|xcDOT', '2026-12-23T08:11:03.517Z', '2026-12-23T08:11:24.024Z'],
  ['AWS::CustomerProfiles::EventStream', 'CreatedAt', 'xc-domain|xc-es', '2026-12-23T07:40:06.506Z', '2026-12-23T07:40:22.803Z'],
  ['AWS::CustomerProfiles::EventTrigger', 'CreatedAt', 'xc-domain|xc-trig', '2026-12-23T07:40:06.424Z', '2026-12-23T07:40:26.846Z'],
  ['AWS::CustomerProfiles::Integration', 'CreatedAt', 'xc-domain|arn:aws:appflow:us-east-1:123456789012:flow/xc-flow', '2026-12-23T08:15:54.845Z', '2026-12-23T08:16:18.072Z'],
  ['AWS::CustomerProfiles::IntentDefinition', 'CreatedAt', 'xc-domain|DEFAULT', '2026-12-29T12:25:26.811Z', '2026-12-29T12:25:59.579Z'],
  ['AWS::CustomerProfiles::ObjectType', 'CreatedAt', 'dom|ot', '2026-12-22T20:25:04.644Z', '2026-12-22T20:27:24.711Z'],
  ['AWS::CustomerProfiles::SegmentDefinition', 'CreatedAt', 'xc-domain|xc-seg', '2026-12-23T07:40:30.497Z', '2026-12-23T07:40:44.083Z'],
  ['AWS::DocDB::GlobalCluster', 'GlobalClusterResourceId', 'x-f-global', 'cluster-0e0c6dcc04ff88da', 'cluster-4d56917914f1552c'],
  ['AWS::EC2::KeyPair', 'KeyPairId', 'xg-kp', 'key-0ad3daaa97b257dda', 'key-0fde493892a386c17'],
  ['AWS::ECR::RepositoryCreationTemplate', 'CreatedAt', 'xg', '2026-12-23T07:32:14.459Z', '2026-12-23T07:32:35.036Z'],
  ['AWS::ECS::Daemon', 'CreatedAt', arn('ecs:us-east-1:ACCT:daemon/xg-cl/xg-daemon'), '2026-12-23T07:39:29.770Z', '2026-12-23T07:41:22.244Z'],
  ['AWS::ECS::ExpressGatewayService', 'CreatedAt', arn('ecs:us-east-1:ACCT:service/xg-cl/xg-express'), '2026-12-23T07:37:58.393Z', '2026-12-23T08:01:39.131Z'],
  ['AWS::EKS::AccessEntry', 'AccessEntryArn', arn('iam::ACCT:role/x-k-principal|x-k-cluster'), arn('eks:us-east-1:ACCT:access-entry/x-k-cluster/role/ACCT/x-k-principal/b6d15112-58c1-d71e-a81b-8d7210a74827'), arn('eks:us-east-1:ACCT:access-entry/x-k-cluster/role/ACCT/x-k-principal/50d15112-b84a-eba4-b293-fa3d80958fe3')],
  ['AWS::EKS::Addon', 'Arn', 'x-k-cluster|eks-pod-identity-agent', arn('eks:us-east-1:ACCT:addon/x-k-cluster/eks-pod-identity-agent/4cd15112-58cf-07d4-3910-d88c99c1cd9a'), arn('eks:us-east-1:ACCT:addon/x-k-cluster/eks-pod-identity-agent/62d15112-db9a-55d1-d45d-03ac814716c0')],
  ['AWS::EKS::Cluster', 'OpenIdConnectIssuerUrl', 'xg-cluster', 'https://oidc.eks.us-east-1.amazonaws.com/id/E7689F189B09CAFB123456789012F559', 'https://oidc.eks.us-east-1.amazonaws.com/id/257A263F9073BAF104B4F22743C4E291'],
  ['AWS::EKS::FargateProfile', 'Arn', 'x-k-cluster|x-k-fp', arn('eks:us-east-1:ACCT:fargateprofile/x-k-cluster/x-k-fp/2ed15112-58a3-729f-5c80-55a9ed9bc7ec'), arn('eks:us-east-1:ACCT:fargateprofile/x-k-cluster/x-k-fp/b0d15114-12e5-5655-83ac-483186febc98')],
  ['AWS::EKS::IdentityProviderConfig', 'IdentityProviderConfigArn', 'x-k-idp|x-k-cluster|oidc', arn('eks:us-east-1:ACCT:identityproviderconfig/x-k-cluster/oidc/x-k-idp/ded15115-de76-d2d3-f659-91f8ff63214d'), arn('eks:us-east-1:ACCT:identityproviderconfig/x-k-cluster/oidc/x-k-idp/bed1511b-1445-ae1b-e451-97fe90b6cd07')],
  ['AWS::ElastiCache::ServerlessCache', 'CreateTime', 'cache', '2026-12-23T03:36:44.403Z', '2026-12-23T04:03:36.283Z'],
  ['AWS::ElastiCache::ServerlessCacheSnapshot', 'CreateTime', arn('elasticache:us-east-1:ACCT:serverlesscachesnapshot:s'), '2026-12-23T03:49:45.520Z', '2026-12-23T03:57:37.921Z'],
  ['AWS::ElasticLoadBalancing::LoadBalancer', 'DNSName', 'lb', 'internal-lb-1862724927.us-east-1.elb.amazonaws.com', 'internal-lb-1643490348.us-east-1.elb.amazonaws.com'],
  ['AWS::EntityResolution::IdMappingWorkflow', 'CreatedAt', 'x-c-iw', '2026-12-23T08:15:08.006Z', '2026-12-23T08:15:28.699Z'],
  ['AWS::EntityResolution::IdNamespace', 'CreatedAt', 'x-c-ns', '2026-12-23T07:47:37.118Z', '2026-12-23T07:47:57.748Z'],
  ['AWS::EntityResolution::MatchingWorkflow', 'CreatedAt', 'x-c-mw', '2026-12-23T07:46:26.791Z', '2026-12-23T07:46:47.490Z'],
  ['AWS::EntityResolution::SchemaMapping', 'CreatedAt', 'x-c-schema', '2026-12-23T07:36:23.569Z', '2026-12-23T07:36:44.405Z'],
  ['AWS::Events::ApiDestination', 'Arn', 'x-k-apid', arn('events:us-east-1:ACCT:api-destination/x-k-apid/32dd6d7d-dfac-4a4e-9b03-808c032e1ca6'), arn('events:us-east-1:ACCT:api-destination/x-k-apid/1dafad54-eb8c-48ab-ab76-676874f2d566')],
  ['AWS::Events::Connection', 'Arn', 'x-k-conn', arn('events:us-east-1:ACCT:connection/x-k-conn/cc8cafa3-b269-42d4-9a14-0e0ebe03308b'), arn('events:us-east-1:ACCT:connection/x-k-conn/12c06832-5f7b-46ea-b499-42c6cb9a480e')],
  ['AWS::Events::Endpoint', 'EndpointId', 'xg-endpoint', 'cilbgpl9cw.veo', 'b6cxu7b75m.veo'],
  ['AWS::FraudDetector::EntityType', 'CreatedTime', arn('frauddetector:us-east-1:ACCT:entity-type/x-c-entity'), '2026-12-23T07:35:14.103Z', '2026-12-23T07:35:40.950Z'],
  ['AWS::FraudDetector::EventType', 'CreatedTime', arn('frauddetector:us-east-1:ACCT:event-type/xm_event'), '2026-12-23T08:20:02.063Z', '2026-12-23T08:20:38.918Z'],
  ['AWS::FraudDetector::Label', 'CreatedTime', arn('frauddetector:us-east-1:ACCT:label/x-c-label'), '2026-12-23T07:34:36.390Z', '2026-12-23T07:35:05.545Z'],
  ['AWS::FraudDetector::List', 'CreatedTime', arn('frauddetector:us-east-1:ACCT:list/x_c_list'), '2026-12-23T07:35:16.763498726Z', '2026-12-23T07:35:45.889776885Z'],
  ['AWS::FraudDetector::Outcome', 'CreatedTime', arn('frauddetector:us-east-1:ACCT:outcome/x-c-outcome'), '2026-12-23T07:34:36.284Z', '2026-12-23T07:35:02.915Z'],
  ['AWS::FraudDetector::Variable', 'CreatedTime', arn('frauddetector:us-east-1:ACCT:variable/x_c_var'), '2026-12-23T07:37:09.721Z', '2026-12-23T07:37:41.629Z'],
  ['AWS::GameLift::MatchmakingRuleSet', 'CreationTime', 'x-e-ruleset', '2026-12-23T07:34:49.718Z', '2026-12-23T07:35:09.490Z'],
  ['AWS::Glue::UsageProfile', 'CreatedOn', 'x-j-usage', '2026-12-23T08:57:39.095Z', '2026-12-23T08:58:03.650Z'],
  ['AWS::InternetMonitor::Monitor', 'CreatedAt', 'x-a-im', '2026-12-23T07:34:23Z', '2026-12-23T07:34:53Z'],
  ['AWS::IoT::BillingGroup', 'Id', 'x-a-bg', '3c4a2be5-0423-403b-8270-e92a2aad3168', '60789ab9-1911-4d61-bcc1-782f35f2c1c0'],
  ['AWS::IoT::Job', 'CreatedAt', arn('iot:us-east-1:ACCT:job/x-a-job'), '2026-12-23T07:34:26.075Z', '2026-12-23T07:35:50.066Z'],
  ['AWS::IoT::MitigationAction', 'MitigationActionId', 'x-a-ma', 'd9e022bef84841e785d573e9d6534e30', '90523a3ec83a41c398226c672f3d0fe8'],
  ['AWS::IoT::OTAUpdate', 'CreationDate', arn('iot:us-east-1:ACCT:otaupdate/x-a-ota2'), '2026-12-23T07:42:27.750Z', '2026-12-23T07:44:15.176Z'],
  ['AWS::IoT::Stream', 'CreatedAt', arn('iot:us-east-1:ACCT:stream/x-a-stream'), '2026-12-23T07:34:26.080Z', '2026-12-23T07:34:49.196Z'],
  ['AWS::IoT::Thing', 'Id', 'x-smoke', '99740d28-2b16-4ef9-abec-a6a5116c2264', '48161369-5658-4aba-9b9d-2684696981c7'],
  ['AWS::IoT::ThingGroup', 'Id', 'x-a-tg2', '540cc91d-b4ad-42d2-a9aa-a304c0401646', '3f156760-2731-4933-ae18-5485045b42c5'],
  ['AWS::IoT::ThingType', 'Id', 'x-a-tt', 'a5b5ea71-5208-4618-8fb4-8b198b3703f1', '83955145-ef57-4603-9173-528db4ca8fd1'],
  ['AWS::IoTTwinMaker::ComponentType', 'CreationDateTime', 'x-a-tmws|com.x.a3', '2026-12-23T07:43:53.855Z', '2026-12-23T07:44:14.145Z'],
  ['AWS::IoTTwinMaker::Entity', 'CreationDateTime', 'ws|en', '2026-12-22T20:20:04.476Z', '2026-12-22T20:23:10.001Z'],
  ['AWS::IoTTwinMaker::Scene', 'CreationDateTime', 'x-a-tmws|x-a-scene', '2026-12-23T07:34:54.476Z', '2026-12-23T07:35:14.586Z'],
  ['AWS::IoTTwinMaker::SyncJob', 'CreationDateTime', 'x-a-tmws|SITEWISE', '2026-12-23T07:42:04.552Z', '2026-12-23T07:48:45.958Z'],
  ['AWS::IoTTwinMaker::Workspace', 'CreationDateTime', 'ws', '2026-12-22T20:18:21.275Z', '2026-12-22T20:23:40.001Z'],
  ['AWS::KinesisAnalyticsV2::Snapshot', 'SnapshotCreationTimestamp', arn('kinesisanalytics:us-east-1:ACCT:application/a/snapshot/s'), '2026-12-22T20:43:17Z', '2026-12-22T20:45:50Z'],
  ['AWS::KinesisVideo::SignalingChannel', 'Arn', 'x-j-channel', arn('kinesisvideo:us-east-1:ACCT:channel/x-j-channel/1798016101744'), arn('kinesisvideo:us-east-1:ACCT:channel/x-j-channel/1798016134818')],
  ['AWS::KinesisVideo::Stream', 'Arn', 'x-j-stream', arn('kinesisvideo:us-east-1:ACCT:stream/x-j-stream/1798016101724'), arn('kinesisvideo:us-east-1:ACCT:stream/x-j-stream/1798016207402')],
  ['AWS::Lambda::WebFunction', 'CreatedAt', arn('lambda:us-east-1:ACCT:web-function/xg-webfn'), '2026-12-23T07:32:45.311629Z', '2026-12-23T07:33:12.079026Z'],
  ['AWS::Lightsail::Bucket', 'BucketArn', 'x-i-bkt', arn('lightsail:us-east-1:ACCT:Bucket/7a71d2d5-ac5e-46eb-9d3c-fca559bfeb01'), arn('lightsail:us-east-1:ACCT:Bucket/20400694-64ae-4a72-a826-93e49eb2ab44')],
  ['AWS::Lightsail::Certificate', 'CertificateArn', 'x-i-cert', arn('lightsail:us-east-1:ACCT:Certificate/9cddb3c6-d1e4-4a62-adcc-a17b66ebc4f9'), arn('lightsail:us-east-1:ACCT:Certificate/679a5c25-558e-46f6-91b1-85cfd5079396')],
  ['AWS::Lightsail::Container', 'ContainerArn', 'x-i-ctr', arn('lightsail:us-east-1:ACCT:ContainerService/2c96fb16-87a3-49a5-8426-4b40c9bbca5b'), arn('lightsail:us-east-1:ACCT:ContainerService/8bf35d26-8c57-4d11-b1a4-1e95ad3aa9e4')],
  ['AWS::Lightsail::Database', 'DatabaseArn', 'x-i-db', arn('lightsail:us-east-1:ACCT:RelationalDatabase/bef094ec-5eb1-4a2c-8e33-98bdf921141d'), arn('lightsail:us-east-1:ACCT:RelationalDatabase/f4a1ee8c-32a6-49b4-b9f0-0bc3268a9cfa')],
  ['AWS::Lightsail::DatabaseSnapshot', 'CreatedAt', 'snap', '2026-12-23T03:46:46.984Z', '2026-12-23T03:51:07.416Z'],
  ['AWS::Lightsail::Disk', 'DiskArn', 'x-i-disk', arn('lightsail:us-east-1:ACCT:Disk/c4fd98ca-1b0c-4fba-a384-9822165efdb3'), arn('lightsail:us-east-1:ACCT:Disk/355df779-a7e0-42a1-a981-b0ed4f60eb91')],
  ['AWS::Lightsail::DiskSnapshot', 'CreatedAt', 'snap', '2026-12-22T20:17:56.487Z', '2026-12-22T20:20:20.785Z'],
  ['AWS::Lightsail::Distribution', 'DistributionArn', 'x-i-dist', arn('lightsail:us-east-1:ACCT:Distribution/54b00be4-fdd9-4a7c-9f38-8e6f1b8ac478'), arn('lightsail:us-east-1:ACCT:Distribution/53f1a372-f1c2-4aa9-827f-58a6a2b2d8ec')],
  ['AWS::Lightsail::Domain', 'CreatedAt', 'x-a-probe.com', '2026-12-23T07:35:20.589Z', '2026-12-23T07:35:44.671Z'],
  ['AWS::Lightsail::Instance', 'InstanceArn', 'x-i-inst', arn('lightsail:us-east-1:ACCT:Instance/80dece95-a39f-4743-a138-ad37b27fd766'), arn('lightsail:us-east-1:ACCT:Instance/513b500c-afb4-42db-946d-fb85e7137b2d')],
  ['AWS::Lightsail::InstanceSnapshot', 'Arn', 'x-i-snap', arn('lightsail:us-east-1:ACCT:InstanceSnapshot/8327286e-1888-4550-af7a-b3b6b22c2cfc'), arn('lightsail:us-east-1:ACCT:InstanceSnapshot/beea8175-478e-442b-b6ca-d23ff8e00085')],
  ['AWS::Lightsail::KeyPair', 'CreatedAt', 'x-a-kp', '2026-12-23T07:35:52.082Z', '2026-12-23T07:36:18.282Z'],
  ['AWS::Lightsail::LoadBalancer', 'LoadBalancerArn', 'x-i-lb', arn('lightsail:us-east-1:ACCT:LoadBalancer/ea26e930-3e5e-48c7-bc9d-14aefef6c35e'), arn('lightsail:us-east-1:ACCT:LoadBalancer/85ccbc0a-8482-4437-8929-6445630a3746')],
  ['AWS::Lightsail::LoadBalancerTlsCertificate', 'LoadBalancerTlsCertificateArn', 'x-i-tls|x-i-plb', arn('lightsail:us-east-1:ACCT:LoadBalancerTlsCertificate/8381cfa8-5032-430d-ad3e-97e6b660bab5'), arn('lightsail:us-east-1:ACCT:LoadBalancerTlsCertificate/0f08cdc4-2b39-475c-85c8-2bb0f6598f75')],
  ['AWS::Lightsail::StaticIp', 'StaticIpArn', 'x-i-ip', arn('lightsail:us-east-1:ACCT:StaticIp/a660a706-5155-4a09-a268-7ffbf34f043c'), arn('lightsail:us-east-1:ACCT:StaticIp/3c658ae0-9d6a-43f0-80d2-eb260c5a4888')],
  ['AWS::Location::APIKey', 'CreateTime', 'x-a-key', '2026-12-23T07:35:52.124Z', '2026-12-23T07:36:12.477Z'],
  ['AWS::Location::GeofenceCollection', 'CreateTime', 'gc', '2026-12-22T20:17:46.876Z', '2026-12-22T20:19:34.813Z'],
  ['AWS::Location::Map', 'CreateTime', 'x-a-map', '2026-12-23T07:36:19.995Z', '2026-12-23T07:36:40.272Z'],
  ['AWS::Location::RouteCalculator', 'CreateTime', 'x-a-rc', '2026-12-23T07:36:30.159Z', '2026-12-23T07:36:50.314Z'],
  ['AWS::Location::Tracker', 'CreateTime', 'tr', '2026-12-22T20:19:50.312Z', '2026-12-22T20:22:01.500Z'],
  ['AWS::MediaPackage::Asset', 'CreatedAt', 'asset', '2026-12-23T05:14:50.496000+00:00', '2026-12-23T05:17:04.308000+00:00'],
  ['AWS::MediaPackage::Channel', 'Arn', 'x-k-ch', arn('mediapackage:us-east-1:ACCT:channels/e4150dce310049b3aefe028e6cce44f3'), arn('mediapackage:us-east-1:ACCT:channels/485b577cc0c042239f8d3db6319a4b44')],
  ['AWS::MediaPackage::OriginEndpoint', 'Arn', 'x-k-oe', arn('mediapackage:us-east-1:ACCT:origin_endpoints/375db33c96f64744bf61317114e73a29'), arn('mediapackage:us-east-1:ACCT:origin_endpoints/4bfc0b43abeb123456789012e5604a69')],
  ['AWS::MediaPackage::PackagingGroup', 'DomainName', 'x-k-pg', 'https://b8fc54a4365e0162614e4e24b45a93b7.egress.mediapackage-vod.us-east-1.amazonaws.com', 'https://acaa9ffd9ef78acfafb3eccbc3e6fe07.egress.mediapackage-vod.us-east-1.amazonaws.com'],
  ['AWS::MediaPackageV2::Channel', 'CreatedAt', arn('mediapackagev2:us-east-1:ACCT:channelGroup/x-e-pg/channel/x-e-ch'), '2026-12-23T07:37:03+00:00', '2026-12-23T07:37:24+00:00'],
  ['AWS::MediaPackageV2::ChannelGroup', 'CreatedAt', arn('mediapackagev2:us-east-1:ACCT:channelGroup/x-e-group'), '2026-12-23T07:34:48+00:00', '2026-12-23T07:35:09+00:00'],
  ['AWS::MediaPackageV2::OriginEndpoint', 'CreatedAt', arn('mediapackagev2:us-east-1:ACCT:channelGroup/x-e-pg/channel/x-e-pc/originEndpoint/x-e-oe'), '2026-12-23T07:37:03+00:00', '2026-12-23T07:37:24+00:00'],
  ['AWS::MediaTailor::PlaybackConfiguration', 'PlaybackEndpointPrefix', 'x-k-mt', 'https://3823ca4beff940d08e2ce1458851b4c8.mediatailor.us-east-1.amazonaws.com', 'https://460e38f4890649349ebdb5d07952983b.mediatailor.us-east-1.amazonaws.com'],
  ['AWS::MediaTailor::Program', 'CreationTime', arn('mediatailor:us-east-1:ACCT:program/x-e-mtlin/x-e-prog'), '2026-12-23T07:42:14.764Z', '2026-12-23T07:42:40.621Z'],
  ['AWS::NetworkFlowMonitor::Monitor', 'CreatedAt', arn('networkflowmonitor:us-east-1:ACCT:monitor/x-a-nfm2'), '2026-12-23T07:42:04.911Z', '2026-12-23T07:44:10.810Z'],
  ['AWS::NetworkFlowMonitor::PerformanceMonitor', 'CreatedAt', arn('networkflowmonitor:us-east-1:ACCT:performancemonitor/x-a-nfpm'), '2026-12-23T07:35:20.351Z', '2026-12-23T07:35:39.864Z'],
  ['AWS::NetworkMonitor::Monitor', 'CreatedAt', arn('networkmonitor:us-east-1:ACCT:monitor/x-a-nm'), '2026-12-23T07:35:15.244Z', '2026-12-23T07:35:39.106Z'],
  ['AWS::NovaAct::WorkflowDefinition', 'CreatedAt', arn('nova-act:us-east-1:ACCT:workflow-definition/x-d-wf'), '2026-12-23T07:36:51.986Z', '2026-12-23T07:37:07.275Z'],
  ['AWS::Omics::Configuration', 'Uuid', 'x-e-omics', '3cd150ea-884c-b3d3-07e7-85ef7f9c5639', '80d150ee-cfa4-a381-8383-4fd2bcbbb077'],
  ['AWS::OpenSearchServerless::Index', 'Uuid', 'ix|https://c.us-east-1.aoss.amazonaws.com', '-puaoaibn8tx6kscdgq1', 'zfx8okibn8tx6kscy2q5'],
  ['AWS::OpenSearchService::Application', 'Id', 'x-f-app', 'k01ofbwtfhg6586vrvg2', 'ms0cznrny4io8hlsgik3'],
  ['AWS::Personalize::Filter', 'CreationDateTime', arn('personalize:us-east-1:ACCT:filter/xc-filter'), '2026-12-23T07:49:13.116Z', '2026-12-23T07:57:43.328Z'],
  ['AWS::RDS::ClusterSnapshot', 'SnapshotCreateTime', arn('rds:us-east-1:ACCT:cluster-snapshot:s'), '2026-12-22T20:42:02.216Z', '2026-12-22T20:49:34.103Z'],
  ['AWS::RDS::DBShardGroup', 'DBShardGroupResourceId', 'sg', 'shardgroup-41276893640b47f6b67f1bef53485db0', 'shardgroup-45b89a923cbb45c3bad4452295f22d8b'],
  ['AWS::RDS::DBSnapshot', 'SnapshotCreateTime', arn('rds:us-east-1:ACCT:snapshot:s'), '2026-12-22T20:35:50.425Z', '2026-12-22T20:41:11.351Z'],
  ['AWS::RUM::AppMonitor', 'Id', 'rum', '64801845-0c7b-44db-893b-de0d08a445af', '484b89e9-7019-46db-af01-19a88608cbdf'],
  ['AWS::Redshift::Cluster', 'ClusterNamespaceArn', 'x-j-rs', arn('redshift:us-east-1:ACCT:namespace:073dc2c8-dc9e-41ee-a3c8-42fbcf688f29'), arn('redshift:us-east-1:ACCT:namespace:5b009054-aa17-4cfd-b8b2-765d402e72a3')],
  ['AWS::Redshift::EventSubscription', 'SubscriptionCreationTime', 'x-f-sub', '2026-12-23T07:35:33.286Z', '2026-12-23T07:35:57.493Z'],
  ['AWS::Redshift::Snapshot', 'SnapshotCreateTime', arn('redshift:us-east-1:ACCT:snapshot:c/s'), '2026-12-22T20:32:54.191Z', '2026-12-22T20:37:54.636Z'],
  ['AWS::Rekognition::Project', 'Arn', 'x-j-rek', arn('rekognition:us-east-1:ACCT:project/x-j-rek/1798016101713'), arn('rekognition:us-east-1:ACCT:project/x-j-rek/1798016118101')],
  ['AWS::S3::AccessPoint', 'Alias', 'x-j-ap', 'x-j-ap-6q48e4rubog4tm5as3dfmm7r3bsqwuse1a-s3alias', 'x-j-ap-ojrsemc6js3npmazy4yuss7rsjpu4use1a-s3alias'],
  ['AWS::S3::MultiRegionAccessPoint', 'Alias', 'x-f-mrap', 'mx9y5gbu1kbmc.mrap', 'mushfwy1o7kty.mrap'],
  ['AWS::S3Vectors::Index', 'CreationTime', arn('s3vectors:us-east-1:ACCT:bucket/b/index/i'), '2026-12-22T20:31:13Z', '2026-12-22T20:32:44Z'],
  ['AWS::SCN::DataIntegrationFlow', 'CreatedTime', arn('scn:us-east-1:ACCT:instance/0b46e9cd-f081-4380-a378-8fd5530a59d1/data-integration-flows/x-f-flow'), '2026-12-23T07:40:49.590Z', '2026-12-23T07:41:23.839Z'],
  ['AWS::SCN::Dataset', 'CreatedTime', arn('scn:us-east-1:ACCT:instance/05311b25-3218-410e-9dfc-6fa19824b80a/namespaces/default/datasets/ds'), '2026-12-23T05:19:46.335Z', '2026-12-23T05:22:26.333Z'],
  ['AWS::SCN::Namespace', 'CreatedTime', arn('scn:us-east-1:ACCT:instance/0b46e9cd-f081-4380-a378-8fd5530a59d1/namespaces/x_f_ns'), '2026-12-23T07:40:49.490Z', '2026-12-23T07:41:13.572Z'],
  ['AWS::SES::Tenant', 'Arn', 'x-k-tenant', arn('ses:us-east-1:ACCT:tenant/x-k-tenant/tn-c18fef6a600009c099cdbaaaad920'), arn('ses:us-east-1:ACCT:tenant/x-k-tenant/tn-c18ff9ff60000c3bd4619304d74ed')],
  ['AWS::SageMaker::AIWorkloadConfig', 'CreationTime', arn('sagemaker:us-east-1:ACCT:ai-workload-config/x-b-workload'), '2026-12-23T07:35:40.450Z', '2026-12-23T07:36:03.780Z'],
  ['AWS::SageMaker::Action', 'CreationTime', arn('sagemaker:us-east-1:ACCT:action/x-b-action'), '2026-12-23T07:34:13.170Z', '2026-12-23T07:34:46.951Z'],
  ['AWS::SageMaker::Algorithm', 'CreationTime', arn('sagemaker:us-east-1:ACCT:algorithm/x-b-algo'), '2026-12-23T07:38:11.348Z', '2026-12-23T07:39:27.989Z'],
  ['AWS::SageMaker::Artifact', 'CreationTime', arn('sagemaker:us-east-1:ACCT:artifact/b49504ce4514fc20d7ca8b1c0107e7f8'), '2026-12-23T07:34:11.003Z', '2026-12-23T07:34:40.633Z'],
  ['AWS::SageMaker::Context', 'CreationTime', arn('sagemaker:us-east-1:ACCT:context/x-b-context'), '2026-12-23T07:34:13.171Z', '2026-12-23T07:34:45.920Z'],
  ['AWS::SageMaker::Experiment', 'CreationTime', arn('sagemaker:us-east-1:ACCT:experiment/x-b-experiment'), '2026-12-23T07:34:53.552Z', '2026-12-23T07:35:36.468Z'],
  ['AWS::SageMaker::FeatureGroup', 'CreationTime', 'fg', '2026-12-22T20:17:47.002Z', '2026-12-22T20:37:49.300Z'],
  ['AWS::SageMaker::Hub', 'CreationTime', arn('sagemaker:us-east-1:ACCT:hub/x-b-hub'), '2026-12-23T07:34:59.828Z', '2026-12-23T07:35:29.754Z'],
  ['AWS::SageMaker::InferenceComponent', 'CreationTime', arn('sagemaker:us-east-1:ACCT:inference-component/x-b-ic'), '2026-12-23T07:42:31.765Z', '2026-12-23T07:53:40.398Z'],
  ['AWS::SageMaker::InferenceExperiment', 'CreationTime', 'x-b-exp', '2026-12-23T07:42:50.244Z', '2026-12-23T07:51:28.963Z'],
  ['AWS::SageMaker::InferenceRouter', 'CreationTime', arn('sagemaker:us-east-1:ACCT:inference-router/x-b-router'), '2026-12-23T07:58:57.063Z', '2026-12-23T07:59:48.732Z'],
  ['AWS::SageMaker::ModelCard', 'CreationTime', 'x-b-card', '2026-12-23T07:36:21.166Z', '2026-12-23T07:36:52.586Z'],
  ['AWS::SageMaker::ModelPackage', 'CreationTime', arn('sagemaker:us-east-1:ACCT:model-package/g/1'), '2026-12-22T20:32:38.620Z', '2026-12-22T20:35:20.010Z'],
  ['AWS::SageMaker::ModelPackageGroup', 'CreationTime', arn('sagemaker:us-east-1:ACCT:model-package-group/g'), '2026-12-22T20:31:06.789Z', '2026-12-22T20:35:01.020Z'],
  ['AWS::SageMaker::ProcessingJob', 'CreationTime', arn('sagemaker:us-east-1:ACCT:processing-job/x-b-job'), '2026-12-23T07:38:05.451Z', '2026-12-23T07:43:13.844Z'],
  ['AWS::SageMaker::TrialComponent', 'CreationTime', arn('sagemaker:us-east-1:ACCT:experiment-trial-component/x-b-tc'), '2026-12-23T07:35:10.236Z', '2026-12-23T07:35:52.850Z'],
  ['AWS::Scheduler::ScheduleGroup', 'CreationDate', 'x-smoke', '2026-12-23T07:29:56.400Z', '2026-12-23T07:30:28.613Z'],
  ['AWS::Synthetics::Canary', 'Id', 'x-a-can', 'f999847b-ba2d-4d09-9d97-57a7ceef02f4', '03079a13-7225-4f13-b4c9-0dfda7b175d1'],
  ['AWS::Synthetics::Group', 'Id', 'x-a-grp', 'lft55uiwt9', '3n0gu9yef6'],
  ['AWS::Transcribe::CallAnalyticsCategory', 'CreateTime', arn('transcribe:us-east-1:ACCT:analytics-category/x-c-cat'), '2026-12-23T07:36:25.853Z', '2026-12-23T07:36:49.177Z'],
  ['AWS::Translate::ParallelData', 'CreatedAt', arn('translate:us-east-1:ACCT:parallel-data/x-c-pd'), '2026-12-23T07:41:08.398Z', '2026-12-23T07:43:23.398Z'],
  ['AWS::Translate::Terminology', 'CreatedAt', arn('translate:us-east-1:ACCT:terminology/x-c-term/LATEST'), '2026-12-23T07:41:10.390Z', '2026-12-23T07:41:40.205Z'],
];

const names = (): string[] => send.mock.calls.map(([command]) => (command as object).constructor.name);

/** `GetResource` answers the models in turn; the last one stays. */
function live(...models: Array<Record<string, unknown> | Error>): void {
  let at = 0;
  send.mockImplementation(async (command: object) => {
    switch (command.constructor.name) {
      case 'GetResourceCommand': {
        const model = models[Math.min(at++, models.length - 1)]!;
        if (model instanceof Error) throw model;
        return { ResourceDescription: { Properties: JSON.stringify(model) } };
      }
      case 'GetResourceRequestStatusCommand':
        return { ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: identifier } };
      default:
        return { ProgressEvent: { RequestToken: 'tok', OperationStatus: 'IN_PROGRESS' } };
    }
  });
}
let identifier = '';

async function settled<T>(work: Promise<T>): Promise<T | Error> {
  let done = false;
  const result = work
    .catch((error: unknown) => error as Error)
    .finally(() => {
      done = true;
    });
  while (!done) await vi.advanceTimersByTimeAsync(1000);
  return result;
}

beforeEach(() => {
  send.mockReset();
  vi.useFakeTimers({ toFake: ['setTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe.each(ROWS)('%s compares %s', (type, key, id, mine, other) => {
  const deletes = type === 'AWS::FraudDetector::EventType' ? 'DeleteEventTypeCommand' : 'DeleteResourceCommand';
  const destroy = (recordedAttributes: Record<string, unknown>): Promise<unknown> =>
    settled(
      new CloudControlProvider().delete('Res', id, type, {}, { expectedRegion: 'us-east-1', recordedAttributes })
    );

  it('a create records the value with the one read it makes already, and a delete takes it back', async () => {
    identifier = id;
    // The status event of each create carries no model.
    live({ Arn: 'an-arn', [key]: mine, NotAnAttribute: 'x' });
    const readOnlyProperties = registry<string[][]>('read-only-paths')[type]!.map((path) => `/properties/${path.join('/properties/')}`);
    describeType.mockResolvedValue({ Schema: JSON.stringify({ typeName: type, properties: {}, readOnlyProperties }) });
    const made = await settled(new CloudControlProvider().create('Res', type, {}));
    expect((made as { attributes?: Record<string, unknown> }).attributes?.[key]).toBe(mine);
    expect((made as { attributes: Record<string, unknown> }).attributes['NotAnAttribute']).toBe('***');
    expect(names().filter((name) => name === 'GetResourceCommand')).toHaveLength(1);

    send.mockClear();
    expect(await destroy((made as { attributes: Record<string, unknown> }).attributes)).toBeUndefined();
    expect(names().slice(0, 2)).toEqual(['GetResourceCommand', deletes]);
  });

  it('a name the value holds is one the physical id shows too', () => {
    // `scrub --mask-unpositioned` leaves the value in the clear, so it must hold no other input.
    for (const word of String(mine).match(/\bx-[a-z0-9-]*[a-z]/g) ?? []) {
      const name = /^x-[a-z]+-[a-z]+/.exec(word)?.[0] ?? word;
      expect(id).toContain(name);
    }
  });

  it('a same-named successor is not deleted', async () => {
    live({ [key]: other });
    const error = await destroy({ [key]: mine });
    expect(error).toBeInstanceOf(RecordedIdentityMismatchError);
    expect((error as Error).message).toContain(`its ${key} differs from the recorded one`);
    expect(names()).toEqual(['GetResourceCommand', 'GetResourceCommand']);
  });

  it('a record without the value is deleted by name, with no read', async () => {
    live(new Error('GetResource must not be sent'));
    expect(await destroy({ AnotherAttribute: 'a' })).toBeUndefined();
    expect(names()).toContain(deletes);
    expect(names()).not.toContain('GetResourceCommand');
  });
});

describe('a time with six fraction digits and an offset', () => {
  it.each([
    ['2026-12-23T05:14:50.496000+00:00', true],
    ['2026-12-23T05:14:50.496Z', true],
    ['2026-12-23T05:14:50Z', true],
    ['2026-12-23T05:14:50.498000+00:00', false],
    ['2026-12-23T05:17:04.308000+00:00', false],
    ['2026-12-23T05:14:50.496000+01:00', false],
  ])('%s is the recorded instant: %s', (live, same) => {
    expect(isSameIdentityValue('2026-12-23T05:14:50.496000+00:00', live)).toBe(same);
  });
});

/** Data types without a row, with why. */
const NO_ROW: Record<string, string> = Object.fromEntries(
  (
    [
      ['its ARN holds an id AWS assigned, so the delete is exact', ['AWS::CloudTrail::EventDataStore', 'AWS::Connect::DataTable', 'AWS::DocDBElastic::ClusterSnapshot', 'AWS::Kinesis::Channel', 'AWS::Kinesis::Queue', 'AWS::NeptuneGraph::GraphSnapshot', 'AWS::Omics::RunCache', 'AWS::SageMaker::MlflowApp']],
      ['its documented ARN holds an id AWS assigned (not measured)', ['AWS::CleanRoomsML::TrainingDataset', 'AWS::ElasticLoadBalancingV2::TrustStore', 'AWS::Rekognition::Dataset', 'AWS::ResourceExplorer2::Index', 'AWS::WorkSpacesWeb::TrustStore']],
      ['not measured: needs a parent resource that is costly or slow to make', ['AWS::StorageGateway::Tape']],
      ['not measured: AWS takes no new customers for it', ['AWS::IoTAnalytics::Channel', 'AWS::IoTAnalytics::Dataset', 'AWS::IoTAnalytics::Datastore', 'AWS::Omics::AnnotationStore', 'AWS::Omics::VariantStore']],
      ['not measured: needs a paid subscription', ['AWS::QuickSight::DataSet', 'AWS::QuickSight::KnowledgeBase', 'AWS::QuickSight::Space']],
      ['its endpoint, ARN and Id come back the same after a re-create, and the model has no creation time', ['AWS::OpenSearchService::Domain']],
      ['its CacheClusterCreateTime is the cache cluster\'s, and the model has no time of its own', ['AWS::ElastiCache::Snapshot']],
      ['its model has no top-level id or creation time of its own', ['AWS::Cassandra::Table', 'AWS::DataBrew::Dataset', 'AWS::Forecast::Dataset', 'AWS::MemoryDB::Snapshot', 'AWS::OpenSearchServerless::CollectionIndex', 'AWS::Personalize::Dataset', 'AWS::RedshiftServerless::Snapshot', 'AWS::Rekognition::Collection', 'AWS::Timestream::Database', 'AWS::Timestream::Table']],
      ['holds no data: a place index is a setting for searches of the map data AWS keeps', ['AWS::Location::PlaceIndex']],
    ] as Array<[string, string[]]>
  ).flatMap(([reason, types]) => types.map((type) => [type, reason]))
);

describe('the data types only Cloud Control handles', () => {
  const readOnly = registry<string[][]>('read-only-paths');
  const identifiers = registry<string[]>('primary-identifiers');
  const sdk = new Set(SDK_PHYSICAL_ID_CLASSES.map(([type]) => type));
  const ccRows = Object.keys(DELETE_IDENTITY_ATTRIBUTES).filter((type) => !sdk.has(type));

  it('every row has a case above', () => {
    expect(Object.fromEntries(ccRows.map((type) => [type, DELETE_IDENTITY_ATTRIBUTES[type]]))).toEqual(
      Object.fromEntries(ROWS.map(([type, key]) => [type, key]))
    );
  });

  it('every row names a top-level value the schema says AWS sets', () => {
    const wrong = ccRows.filter(
      (type) => !readOnly[type]?.some((path) => path.length === 1 && path[0] === DELETE_IDENTITY_ATTRIBUTES[type])
    );
    expect(wrong).toEqual([]);
    // So `Fn::GetAtt` of it keeps resolving.
    expect(ccRows.filter((type) => isUnexposedRecordedIdentity(type, DELETE_IDENTITY_ATTRIBUTES[type]!))).toEqual([]);
  });

  // By name only: a workgroup, a domain or a model package holds data too, and no name says so.
  it('a type named like a store of data has a row or a written reason, and never both', () => {
    const undecided: string[] = [];
    for (const [type, paths] of Object.entries(identifiers)) {
      if (sdk.has(type)) continue;
      const own = type.split('::')[2]!;
      if (!/(?:Snapshot|Backup|Tape|Table|Database|Data[sS]et|Data[sS]tore|Store|Index|Collection|Cache)$/.test(own)) continue;
      const assigned = (readOnly[type] ?? []).filter((path) => path.length === 1).map((path) => path[0]!);
      const parts = paths.map((path) => path.split('/').pop()!);
      const isArn = /arn$/i.test(parts.at(-1)!);
      if (parts.some((part) => assigned.includes(part) && !/arn$/i.test(part))) continue;
      // An id of its own beside the ARN is what the ARN ends in.
      if (isArn && assigned.some((name) => name === 'Id' || name === `${own}Id` || (name.endsWith('Id') && own.endsWith(name.slice(0, -2))))) continue;
      if (!Object.hasOwn(NO_ROW, type) && !ccRows.includes(type)) undecided.push(type);
    }
    expect(undecided).toEqual([]);
    expect(Object.keys(NO_ROW).filter((type) => ccRows.includes(type) || sdk.has(type))).toEqual([]);
    expect(Object.keys(NO_ROW).filter((type) => !Object.hasOwn(identifiers, type))).toEqual([]);
  });
});
