import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { escapeCell } from './markdown-table.ts';
import { SDK_PHYSICAL_ID_CLASSES } from '../src/deployment/physical-id-classes.ts';

const __filename = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(__filename), '..');
const REF_VALUES_FILE = resolve(repoRoot, 'src/deployment/intrinsic-resolver/ref-values.ts');
const TYPE_REFS_FILE = resolve(repoRoot, 'src/deployment/intrinsic-resolver/ref-values/type-refs.ts');
const PROVIDER_COVERAGE_FILE = resolve(repoRoot, 'docs/_generated/provider-coverage.json');
export const IDENTIFIERS_FILE = resolve(repoRoot, 'tests/fixtures/cfn-primary-identifiers.json');
export const CREATE_VERBS_FILE = resolve(repoRoot, 'tests/fixtures/cfn-create-handler-verbs.json');
export const DELETE_ACTIONS_FILE = resolve(repoRoot, 'tests/fixtures/cfn-delete-handler-actions.json');
export const CREATE_ACTIONS_FILE = resolve(repoRoot, 'tests/fixtures/cfn-create-handler-actions.json');
export const UPDATE_ACTIONS_FILE = resolve(repoRoot, 'tests/fixtures/cfn-update-handler-actions.json');
const OUT_JSON = resolve(repoRoot, 'docs/_generated/ref-segment-coverage.json');
const OUT_MD = resolve(repoRoot, 'docs/_generated/ref-segment-coverage.md');
const PUBLIC_SCHEMA_ZIP_URL =
  'https://schema.cloudformation.us-east-1.amazonaws.com/CloudformationSchema.zip';

/**
 * SDK-built `|`-joined ids for types with a ONE-field primaryIdentifier; multi-field types need no
 * entry.
 */
export const SDK_COMPOUND_ID_TYPES: readonly string[] = [
  'AWS::AppSync::DataSource',
  'AWS::AppSync::Resolver',
  'AWS::EC2::NetworkAclEntry',
  'AWS::EC2::SecurityGroupIngress',
  'AWS::Route53::RecordSetGroup',
  'AWS::S3Tables::Table',
];

export type DispositionKind =
  | 'compound'
  | 'no-ref'
  | 'not-a-segment'
  | 'physical-id'
  | 'cfn-generated'
  | 'unverified';

export const SDK_DERIVED_ID_CLASSES: readonly string[] = ['composite', 'generated', 'no-create-only'];

export function sdkDerivedIdTypes(
  rows: ReadonlyArray<readonly [string, string, string]> = SDK_PHYSICAL_ID_CLASSES
): string[] {
  return rows.filter(([, cls]) => SDK_DERIVED_ID_CLASSES.includes(cls)).map(([type]) => type);
}

export interface Disposition {
  readonly kind: DispositionKind;
  readonly source: string;
}

const PROBE = 'measured, CloudFormation stack cdkd-probe-6612 (us-east-1, 2026-11-19)';
const PROBE_6628 = 'measured, CloudFormation stacks cdkd-probe-6628-* (us-east-1, 2026-11-20)';
const docs = (quote: string): string => `docs Return values: Ref returns ${quote}`;
const NO_RETURN_VALUES = 'docs: the page has no Return values section';
const NO_REF_ENTRY = 'docs: Return values documents Fn::GetAtt only, no Ref';
const EMPTY_REF = 'docs: Return values has a Ref heading with no text';

const d = (kind: DispositionKind, source: string): Disposition => ({ kind, source });
const compound = (source: string): Disposition => d('compound', source);
const noRef = (source: string): Disposition => d('no-ref', source);
const notASegment = (source: string): Disposition => d('not-a-segment', source);
const unverified = (source: string): Disposition => d('unverified', source);
const physicalId = (source: string): Disposition => d('physical-id', source);
const cfnGenerated = (source: string): Disposition => d('cfn-generated', source);
const PROBE_7286 =
  'measured, cdkd and CloudFormation stacks CdkdBughuntr230121477Ref / RefCfn (us-east-1, 2026-11-29): both Refs';

/**
 * Verify before mapping: docs claiming one segment for a Cloud Control type have measured as the
 * joined id; else keep `unverified`.
 */
export const REF_SEGMENT_DISPOSITIONS: ReadonlyMap<string, Disposition> = new Map<
  string,
  Disposition
>([
  ['AWS::ApiGateway::Method', compound('measured, issue #6243')],
  ['AWS::AppStream::ApplicationEntitlementAssociation', compound(docs('`StackName|EntitlementName|ApplicationIdentifier`'))],
  ['AWS::AppStream::ApplicationFleetAssociation', compound(docs('`FleetName|ApplicationArn`'))],
  ['AWS::AppStream::Entitlement', compound(docs('`StackName|Name`'))],
  ['AWS::ApplicationAutoScaling::ScalableTarget', compound(`${PROBE}: \`<ResourceId>|<ScalableDimension>|<ServiceNamespace>\``)],
  ['AWS::Athena::PreparedStatement', compound(`${PROBE}: \`<StatementName>|<WorkGroup>\` (the docs say the statement name)`)],
  ['AWS::EC2::SubnetCidrReservation', compound(`${PROBE}: \`<SubnetId>|<SubnetCidrReservationId>\``)],
  ['AWS::EC2::VPCDHCPOptionsAssociation', compound(`${PROBE}: \`<DhcpOptionsId>|<VpcId>\``)],
  ['AWS::Events::EventBusPolicy', compound(`${PROBE}: \`<EventBusName>|<StatementId>\` (the docs show a generated id)`)],
  ['AWS::IAM::GroupPolicy', compound(`${PROBE}: \`<PolicyName>|<GroupName>\``)],
  ['AWS::IAM::RolePolicy', compound(`${PROBE}: \`<PolicyName>|<RoleName>\``)],
  ['AWS::IAM::UserPolicy', compound(`${PROBE}: \`<PolicyName>|<UserName>\``)],
  ['AWS::OpenSearchServerless::AccessPolicy', compound(`${PROBE}: \`<Type>|<Name>\` (the docs say the policy name)`)],
  ['AWS::OpenSearchServerless::SecurityPolicy', compound(`${PROBE}: \`<Type>|<Name>\` (the docs say the policy name)`)],
  ['AWS::ServiceCatalog::PortfolioPrincipalAssociation', compound(`${PROBE}: \`<PortfolioId>|<PrincipalARN>\``)],
  ['AWS::ServiceCatalog::TagOptionAssociation', compound(`${PROBE}: \`<TagOptionId>|<ResourceId>\``)],
  ['AWS::VerifiedPermissions::IdentitySource', compound(`${PROBE}: \`<IdentitySourceId>|<PolicyStoreId>\` (the docs say the identity source id)`)],
  ['AWS::VerifiedPermissions::Policy', compound(`${PROBE}: \`<PolicyId>|<PolicyStoreId>\` (the docs say the policy id)`)],
  ['AWS::Bedrock::AgentAlias', compound(docs('`AGENT12345|ALIAS12345`'))],
  ['AWS::Bedrock::DataSource', compound(docs('`KB12345678|DS12345678`'))],
  ['AWS::Bedrock::FlowAlias', compound(docs('`<flowArn>|<aliasArn>`'))],
  ['AWS::Bedrock::FlowVersion', compound(docs('`<flowArn>|<version>`'))],
  ['AWS::Bedrock::GuardrailVersion', compound(docs('`guardrail-id|guardrail-version`'))],
  ['AWS::BedrockAgentCore::GatewayTarget', compound(docs('`my-gateway-a1b2c3d4e5|a1B2c3D4e5`'))],
  ['AWS::Cassandra::Table', compound(docs('`myKeyspace|myTable`'))],
  ['AWS::Cassandra::Type', compound(docs('`myKeyspace|myType`'))],
  ['AWS::CleanRooms::ConfiguredTableAssociation', compound(docs('`<associationId>|<membershipId>`'))],
  ['AWS::Cognito::IdentityPoolPrincipalTag', compound(docs('`<identityPoolId>|graph.facebook.com`'))],
  ['AWS::Cognito::ManagedLoginBranding', compound(`${PROBE}: \`<UserPoolId>|<ManagedLoginBrandingId>\` (the docs say the style id)`)],
  ['AWS::Connect::DataLakeAssociation', compound(docs('`InstanceId|DataSetId|TargetAccountId`'))],
  ['AWS::ControlTower::EnabledControl', compound(docs('`target|control`'))],
  ['AWS::CustomerProfiles::Integration', compound(docs('"the DomainName and the Uri of the integration"'))],
  ['AWS::CustomerProfiles::ObjectType', compound(docs('"the DomainName and the ObjectTypeName of the object type"'))],
  ['AWS::DataZone::Connection', compound(docs('`DomainId|ConnectionId`'))],
  ['AWS::DataZone::DataSource', compound(docs('`DomainId|DataSourceId`'))],
  ['AWS::DataZone::DomainUnit', compound(docs('`DomainId|DomainUnitId`'))],
  ['AWS::DataZone::Environment', compound(docs('`DomainId|EnvironmentId`'))],
  ['AWS::DataZone::EnvironmentBlueprintConfiguration', compound(docs('`DomainId|EnvironmentBlueprintId`'))],
  ['AWS::DataZone::EnvironmentProfile', compound(docs('`DomainId|EnvironmentProfileId`'))],
  ['AWS::DataZone::FormType', compound(docs('`DomainIdentifier|FormTypeIdentifier`'))],
  ['AWS::DataZone::GroupProfile', compound(docs('`DomainId|GroupProfileId`'))],
  ['AWS::DataZone::Owner', compound(docs('`DomainId|EntityType|EntityId|OwnerType|OwnerId`'))],
  ['AWS::DataZone::Project', compound(docs('`DomainId|ProjectId`'))],
  ['AWS::DataZone::ProjectMembership', compound(docs('`DomainId|MemberId|MemberType|ProjectId`'))],
  ['AWS::DataZone::ProjectProfile', compound(docs('a pipe-separated domain id and identifier (text copied from DomainUnit)'))],
  ['AWS::DataZone::SubscriptionTarget', compound(docs('`DomainId|EnvironmentId|SubscriptionTargetId`'))],
  ['AWS::DataZone::UserProfile', compound(docs('`DomainId|UserProfileId`'))],
  ['AWS::Detective::MemberInvitation', compound(docs('"the ARN of the behavior graph and the member account identifier, separated by a pipe"'))],
  ['AWS::DevOpsAgent::Asset', compound(docs('`as-1234567890abcdef0|asset-0987654321fedcba0`'))],
  ['AWS::EC2::IPAMAllocation', compound(docs('"the pool ID, allocation ID, and CIDR joined with |"'))],
  ['AWS::EC2::IPAMPoolCidr', compound(docs('`ipam-pool-01123456|ipam-pool-cidr-0123456`'))],
  ['AWS::EC2::NetworkPerformanceMetricSubscription', compound(docs('`source|destination|metric|statistic`'))],
  ['AWS::EC2::Route', compound('measured, issue #6243')],
  ['AWS::EC2::RouteServerAssociation', compound(docs('"the route server ID and VPC ID separated by the pipe symbol"'))],
  ['AWS::EC2::RouteServerPropagation', compound(docs('"the route server ID and route table ID separated by the pipe symbol"'))],
  ['AWS::EC2::SecurityGroupVpcAssociation', compound(docs('`sg-id|vpc-id`'))],
  ['AWS::EC2::TransitGatewayMulticastDomainAssociation', compound(`${PROBE}: \`<DomainId>|<AttachmentId>|<SubnetId>\` (the docs say the domain id)`)],
  ['AWS::EC2::TransitGatewayMulticastGroupMember', compound(`${PROBE}: \`<DomainId>|<GroupIpAddress>|<NetworkInterfaceId>\``)],
  ['AWS::EC2::TransitGatewayMulticastGroupSource', compound(`${PROBE}: \`<DomainId>|<GroupIpAddress>|<NetworkInterfaceId>\``)],
  ['AWS::EC2::TransitGatewayRoute', compound(`${PROBE}: \`<RouteTableId>|<DestinationCidrBlock>\``)],
  ['AWS::EC2::TransitGatewayRouteTableAssociation', compound(`${PROBE}: \`<RouteTableId>|<AttachmentId>\``)],
  ['AWS::EKS::Addon', compound(docs('`cluster-name|vpc-cni`'))],
  ['AWS::IdentityStore::Group', compound(docs('`GroupID|IdentityStoreId`'))],
  ['AWS::IdentityStore::GroupMembership', compound(docs('`GroupMembershipID|IdentityStoreId`'))],
  ['AWS::IoT::SoftwarePackageVersion', compound(docs('`package-name|version-name`'))],
  ['AWS::IoTTwinMaker::ComponentType', compound(docs('"the workspace Id and the ComponentType Id"'))],
  ['AWS::IoTTwinMaker::Entity', compound(docs('"the workspace Id and the entity Id"'))],
  ['AWS::IoTTwinMaker::Scene', compound(docs('"the workspace ID and the scene ID"'))],
  ['AWS::IoTTwinMaker::SyncJob', compound(docs('"the workspace Id and the entity Id"'))],
  ['AWS::Kendra::DataSource', compound(docs('`<data source ID>|<index ID>`'))],
  ['AWS::Kendra::Faq', compound(docs('`<faq-id>|<index-id>`'))],
  ['AWS::LakeFormation::DataCellsFilter', compound(docs('`123456789012|ExampleDbName|ExampleTableName|ExampleFilter`'))],
  ['AWS::LakeFormation::PrincipalPermissions', compound(docs('`<principal>|<resource>`'))],
  ['AWS::LakeFormation::TagAssociation', compound(docs('"a combination of the ResourceIdentifier and TagsIdentifier seperated with a pipe"'))],
  ['AWS::Lambda::EventInvokeConfig', compound('measured, issue #6243')],
  ['AWS::MediaConnect::BridgeOutput', compound(docs('`<bridgeArn>|<name>`'))],
  ['AWS::MediaConnect::BridgeSource', compound(docs('`<bridgeArn>|<name>`'))],
  ['AWS::MediaConnect::FlowVpcInterface', compound(docs('`<flowArn>|<name>`'))],
  ['AWS::NetworkManager::CustomerGatewayAssociation', compound(docs('`global-network-…|<customerGatewayArn>`'))],
  ['AWS::NetworkManager::Device', compound(docs('`global-network-…|device-…`'))],
  ['AWS::NetworkManager::Link', compound(docs('`global-network-…|link-…`'))],
  ['AWS::NetworkManager::LinkAssociation', compound(docs('`global-network-…|device-…|link-…`'))],
  ['AWS::NetworkManager::Site', compound(docs('`global-network-…|site-…`'))],
  ['AWS::NetworkManager::TransitGatewayRegistration', compound(docs('`global-network-…|<transitGatewayArn>`'))],
  ['AWS::OpenSearchServerless::Index', compound(docs('`index name|endpoint`'))],
  ['AWS::OpenSearchServerless::LifecyclePolicy', compound(`${PROBE}: \`<Type>|<Name>\``)],
  ['AWS::QBusiness::DataAccessor', compound(docs('`ApplicationId|DataAccessorId`'))],
  ['AWS::QBusiness::DataSource', compound(docs('`ApplicationId|DataSourceId|IndexId`'))],
  ['AWS::QBusiness::Index', compound(docs('`ApplicationId|IndexId`'))],
  ['AWS::QBusiness::Permission', compound(docs('`ApplicationId|StatementId`'))],
  ['AWS::QBusiness::Plugin', compound(docs('`ApplicationId|PluginId`'))],
  ['AWS::QBusiness::Retriever', compound(docs('`ApplicationId|RetrieverId`'))],
  ['AWS::QBusiness::WebExperience', compound(docs('`ApplicationId|WebExperienceId`'))],
  ['AWS::RAM::PermissionAssociation', compound(docs('`resource-share-arn|permission-arn`'))],
  ['AWS::RAM::PrincipalAssociation', compound(docs('`resource-share-arn|principal`'))],
  ['AWS::RAM::ResourceAssociation', compound(docs('`resource-share-arn|resource-arn`'))],
  ['AWS::RAM::SourceAssociation', compound(docs('`resource-share-arn|source-id`'))],
  ['AWS::RefactorSpaces::Application', compound(docs('`<EnvironmentId>|<ApplicationId>`'))],
  ['AWS::RefactorSpaces::Route', compound(docs('`<EnvironmentId>|<ApplicationId>|<RouteId>`'))],
  ['AWS::RefactorSpaces::Service', compound(docs('`<EnvironmentId>|<ApplicationId>|<ServiceId>`'))],
  ['AWS::Route53::KeySigningKey', compound(docs('`Z00001111A1ABCaaABC11|KSK1`'))],
  ['AWS::Route53::RecordSetProtection', compound(docs('"the HostedZoneId, RecordName, and RecordType values, separated by a pipe"'))],
  ['AWS::SMSVOICE::SenderId', compound(docs('`IsoCountryCode|SenderId`'))],
  ['AWS::SSO::ApplicationAssignment', compound(docs('"a generated ID, combined by all fields with the delimiter |"'))],
  ['AWS::SSO::Assignment', compound(docs('"a generated ID, combined by all fields with the delimiter |"'))],
  ['AWS::SageMaker::App', compound(docs('"the app type, app name, Domain ID, and user profile name"'))],
  ['AWS::SageMaker::Space', compound(docs('"the ID of the domain that the space is associated with and the name of the space"'))],
  ['AWS::SageMaker::UserProfile', compound(docs('"the Domain ID and the user profile name"'))],
  ['AWS::SecurityAgent::Pentest', compound(docs('`pt-…|<agentSpaceId>`'))],
  ['AWS::Signer::ProfilePermission', compound(docs('`StatementId|ProfileName`'))],
  ['AWS::Timestream::Table', compound(docs('`DATABASE_NAME|TABLE_NAME`'))],
  ['AWS::VerifiedPermissions::PolicyTemplate', compound(docs('`POLICYSTOREabcde111111|POLICYTEMPLAT…`'))],
  ['AWS::WAFv2::IPSet', compound(docs('`name|id|scope`'))],
  ['AWS::WAFv2::RegexPatternSet', compound(docs('`name|id|scope`'))],
  ['AWS::WAFv2::RuleGroup', compound(docs('`name|id|scope`'))],

  ['AWS::ARCZonalShift::AutoshiftObserverNotificationStatus', compound(PROBE_6628)],
  ['AWS::AppConfig::ExperimentDefinition', compound(PROBE_6628)],
  ['AWS::AppConfig::ExperimentRun', compound(PROBE_6628)],
  ['AWS::ApplicationSignals::InstrumentationConfig', compound(PROBE_6628)],
  ['AWS::Backup::RestoreTestingSelection', compound(PROBE_6628)],
  ['AWS::Bedrock::AutomatedReasoningPolicyVersion', compound(PROBE_6628)],
  ['AWS::BedrockAgentCore::GatewayRateLimit', compound(PROBE_6628)],
  ['AWS::BedrockAgentCore::GatewayRule', compound(PROBE_6628)],
  ['AWS::CleanRooms::AnalysisTemplate', compound(PROBE_6628)],
  ['AWS::CleanRooms::IdNamespaceAssociation', compound(PROBE_6628)],
  ['AWS::CleanRooms::PrivacyBudgetTemplate', compound(PROBE_6628)],
  ['AWS::CloudWatch::AccessProfile', compound(PROBE_6628)],
  ['AWS::CloudWatch::OmniDashboard', compound(PROBE_6628)],
  ['AWS::Cognito::CIMDPolicy', compound('measured, CloudFormation stack cdkd-probe-6851 (us-east-1, 2026-11-23): `<UserPoolId>|<CIMDPolicyId>`')],
  ['AWS::Cognito::Terms', compound(PROBE_6628)],
  ['AWS::Cognito::UserPoolClientSessionConfigurationAttachment', compound(PROBE_6628)],
  ['AWS::Cognito::UserPoolReplica', compound(PROBE_6628)],
  ['AWS::Connect::ApprovedOrigin', compound(PROBE_6628)],
  ['AWS::Connect::DataTable', compound(PROBE_6628)],
  ['AWS::Connect::DataTableAttribute', compound(PROBE_6628)],
  ['AWS::Connect::DataTableRecord', compound(PROBE_6628)],
  ['AWS::Connect::InstanceStorageConfig', compound(PROBE_6628)],
  ['AWS::Connect::IntegrationAssociation', compound(PROBE_6628)],
  ['AWS::Connect::PredefinedAttribute', compound(PROBE_6628)],
  ['AWS::Connect::SecurityKey', compound(PROBE_6628)],
  ['AWS::Connect::UseCase', compound(PROBE_6628)],
  ['AWS::CustomerProfiles::CalculatedAttributeDefinition', compound(PROBE_6628)],
  ['AWS::CustomerProfiles::EventStream', compound(PROBE_6628)],
  ['AWS::CustomerProfiles::EventTrigger', compound(PROBE_6628)],
  ['AWS::CustomerProfiles::SegmentDefinition', compound(PROBE_6628)],
  ['AWS::DataZone::PolicyGrant', compound(PROBE_6628)],
  ['AWS::Deadline::Limit', compound(PROBE_6628)],
  ['AWS::Deadline::QueueEnvironment', compound(PROBE_6628)],
  ['AWS::Deadline::QueueFleetAssociation', compound(PROBE_6628)],
  ['AWS::Deadline::QueueLimitAssociation', compound(PROBE_6628)],
  ['AWS::Deadline::StorageProfile', compound(PROBE_6628)],
  ['AWS::DevOpsAgent::Association', compound(PROBE_6628)],
  ['AWS::DevOpsAgent::Trigger', compound(PROBE_6628)],
  ['AWS::EC2::EnclaveCertificateIamRoleAssociation', compound(PROBE_6628)],
  ['AWS::EC2::TransitGatewayMeteringPolicyEntry', compound(PROBE_6628)],
  ['AWS::EC2::TransitGatewayPolicyTableAssociation', compound(PROBE_6628)],
  ['AWS::EC2::TransitGatewayPolicyTableEntry', compound(PROBE_6628)],
  ['AWS::EC2::VPNConnectionRoute', compound(PROBE_6628)],
  ['AWS::ECS::GatewayClusterAssociations', compound(PROBE_6628)],
  ['AWS::ECS::PrimaryTaskSet', compound(PROBE_6628)],
  ['AWS::ECS::TaskSet', compound(PROBE_6628)],
  ['AWS::EKS::AccessEntry', compound(PROBE_6628)],
  ['AWS::EKS::CertificateAuthority', compound(PROBE_6628)],
  ['AWS::EKS::FargateProfile', compound(PROBE_6628)],
  ['AWS::EKS::IdentityProviderConfig', compound(PROBE_6628)],
  ['AWS::ElasticLoadBalancingV2::TrustStoreRevocation', compound(PROBE_6628)],
  ['AWS::FIS::TargetAccountConfiguration', compound(PROBE_6628)],
  ['AWS::Glue::IntegrationResourceProperty', compound(PROBE_6628)],
  ['AWS::Glue::Partition', compound(PROBE_6628)],
  ['AWS::Glue::SchemaVersionMetadata', compound(PROBE_6628)],
  ['AWS::Glue::TableOptimizer', compound(PROBE_6628)],
  ['AWS::GroundStation::MissionProfile', compound(PROBE_6628)],
  ['AWS::GuardDuty::CustomDetectionRuleAssociation', compound(PROBE_6628)],
  ['AWS::GuardDuty::ThreatEntitySet', compound(PROBE_6628)],
  ['AWS::GuardDuty::TrustedEntitySet', compound(PROBE_6628)],
  ['AWS::Lightsail::LoadBalancerTlsCertificate', compound(PROBE_6628)],
  ['AWS::Location::TrackerConsumer', compound(PROBE_6628)],
  ['AWS::MediaLive::ChannelPlacementGroup', compound(PROBE_6628)],
  ['AWS::MediaPackageV2::ChannelPolicy', compound(PROBE_6628)],
  ['AWS::MediaPackageV2::OriginEndpointPolicy', compound(PROBE_6628)],
  ['AWS::MediaTailor::LiveSource', compound(PROBE_6628)],
  ['AWS::MediaTailor::VodSource', compound(PROBE_6628)],
  ['AWS::Notifications::ChannelAssociation', compound(PROBE_6628)],
  ['AWS::Notifications::ManagedNotificationAccountContactAssociation', compound(PROBE_6628)],
  ['AWS::Notifications::ManagedNotificationAdditionalChannelAssociation', compound(PROBE_6628)],
  ['AWS::OpenSearchServerless::CollectionIndex', compound(PROBE_6628)],
  ['AWS::ResilienceHubV2::ServiceFunction', compound(PROBE_6628)],
  ['AWS::ResilienceHubV2::UserJourney', compound(PROBE_6628)],
  ['AWS::SES::EmailIdentityCertificate', compound(PROBE_6628)],
  ['AWS::ServiceCatalog::PortfolioProductAssociation', compound(PROBE_6628)],
  ['AWS::ServiceCatalog::PortfolioShare', compound(PROBE_6628)],
  ['AWS::ServiceCatalog::ServiceActionAssociation', compound(PROBE_6628)],
  ['AWS::Transfer::Agreement', compound(PROBE_6628)],
  ['AWS::WAFv2::WebACLAssociation', compound(PROBE_6628)],
  ['AWS::Wisdom::AIAgent', compound(PROBE_6628)],
  ['AWS::Wisdom::AIAgentVersion', compound(PROBE_6628)],
  ['AWS::Wisdom::AIGuardrail', compound(PROBE_6628)],
  ['AWS::Wisdom::AIGuardrailVersion', compound(PROBE_6628)],
  ['AWS::Wisdom::AIPrompt', compound(PROBE_6628)],
  ['AWS::Wisdom::AIPromptVersion', compound(PROBE_6628)],
  ['AWS::Wisdom::AssistantAssociation', compound(PROBE_6628)],
  ['AWS::ACMPCA::Certificate', noRef(docs('nothing usable: "This reference should not be used in CloudFormation templates"'))],
  ['AWS::ACMPCA::Permission', noRef(NO_RETURN_VALUES)],
  ['AWS::AmplifyUIBuilder::Component', noRef(NO_REF_ENTRY)],
  ['AWS::AmplifyUIBuilder::Form', noRef(NO_REF_ENTRY)],
  ['AWS::AmplifyUIBuilder::Theme', noRef(NO_REF_ENTRY)],
  ['AWS::ApiGateway::BasePathMapping', noRef(NO_RETURN_VALUES)],
  ['AWS::ApiGateway::DocumentationVersion', noRef(NO_RETURN_VALUES)],
  ['AWS::AppStream::StackFleetAssociation', noRef(NO_RETURN_VALUES)],
  ['AWS::AppStream::StackUserAssociation', noRef(NO_RETURN_VALUES)],
  ['AWS::AppStream::User', noRef(NO_RETURN_VALUES)],
  ['AWS::Budgets::BudgetsAction', noRef(NO_REF_ENTRY)],
  ['AWS::Chime::Channel', noRef(NO_RETURN_VALUES)],
  ['AWS::EC2::SecurityGroupIngress', noRef('docs: no Ref (2026-08-12 audit, issue #1667)')],
  ['AWS::EC2::VolumeAttachment', noRef(NO_RETURN_VALUES)],
  ['AWS::EMR::StudioSessionMapping', noRef(NO_RETURN_VALUES)],
  ['AWS::EntityResolution::PolicyStatement', noRef(NO_RETURN_VALUES)],
  ['AWS::IoT::PolicyPrincipalAttachment', noRef(NO_RETURN_VALUES)],
  ['AWS::IoT::ThingPrincipalAttachment', noRef(NO_RETURN_VALUES)],
  ['AWS::LakeFormation::DataLakeSettings', noRef(NO_REF_ENTRY)],
  ['AWS::Lambda::Permission', noRef(NO_RETURN_VALUES)],
  ['AWS::Lex::BotAlias', noRef(NO_REF_ENTRY)],
  ['AWS::Lex::BotVersion', noRef(NO_REF_ENTRY)],
  ['AWS::LicenseManagerUserSubscriptions::LicenseServerEndpoint', noRef(NO_RETURN_VALUES)],
  ['AWS::Logs::AccountPolicy', noRef(NO_REF_ENTRY)],
  ['AWS::Logs::MetricFilter', noRef(NO_RETURN_VALUES)],
  ['AWS::NetworkMonitor::Probe', noRef(NO_RETURN_VALUES)],
  ['AWS::PCAConnectorAD::ServicePrincipalName', noRef(NO_RETURN_VALUES)],
  ['AWS::PCAConnectorAD::TemplateGroupAccessControlEntry', noRef(NO_RETURN_VALUES)],
  ['AWS::Panorama::PackageVersion', noRef(NO_RETURN_VALUES)],
  ['AWS::QLDB::Stream', noRef(NO_RETURN_VALUES)],
  ['AWS::QuickSight::Analysis', noRef(NO_REF_ENTRY)],
  ['AWS::QuickSight::Dashboard', noRef(NO_REF_ENTRY)],
  ['AWS::QuickSight::DataSet', noRef(NO_REF_ENTRY)],
  ['AWS::QuickSight::DataSource', noRef(NO_REF_ENTRY)],
  ['AWS::QuickSight::Template', noRef(NO_REF_ENTRY)],
  ['AWS::QuickSight::Theme', noRef(NO_REF_ENTRY)],
  ['AWS::QuickSight::VPCConnection', noRef(NO_REF_ENTRY)],
  ['AWS::Redshift::EndpointAuthorization', noRef(NO_REF_ENTRY)],
  ['AWS::SES::ConfigurationSetEventDestination', noRef(NO_REF_ENTRY)],
  ['AWS::SupportApp::SlackChannelConfiguration', noRef(NO_RETURN_VALUES)],
  ['AWS::WorkspacesInstances::VolumeAssociation', noRef(NO_RETURN_VALUES)],

  ['AWS::AutoScalingPlans::ScalingPlan', notASegment(docs('the scaling plan ARN'))],
  ['AWS::CodePipeline::CustomActionType', notASegment(docs('a generated name such as `custo-MyCus-A1BCDEFGHIJ2`'))],
  ['AWS::Cognito::UserPoolRiskConfigurationAttachment', notASegment(docs('`UserPoolRiskConfigurationAttachment-<UserPoolId>-<ClientId>`'))],
  ['AWS::Cognito::UserPoolUICustomizationAttachment', notASegment(docs('`UserPoolUICustomizationAttachment-<UserPoolId>-<ClientId>`'))],
  ['AWS::Cognito::UserPoolUserToGroupAttachment', notASegment(docs('a generated id such as `UserToGroupAttachment-YejJvzrEXAMPLE`'))],
  ['AWS::Config::AggregationAuthorization', notASegment(docs('the aggregation authorization ARN'))],
  ['AWS::EC2::NetworkAclEntry', notASegment(`${PROBE_6628}: a generated id such as \`cdkd-p-AclEn-Ige4PmWgSxQE\``)],

  ['AWS::AccountAccess::Entitlement', unverified(docs('"the unique identifier of the entitlement"; not measured (needs IAM Identity Center)'))],
  ['AWS::BackupExternal::ApplianceNode', unverified('docs: no page published yet (2026-12-11); not measured (needs an AWS Backup external appliance and a launched EC2 cluster node)')],
  ['AWS::CleanRooms::IdMappingTable', unverified(docs('"the resource name"'))],
  ['AWS::CleanRooms::IntermediateTable', unverified(EMPTY_REF)],
  ['AWS::CloudWatch::Alert', unverified(docs('"a unique identifier for this resource"; the #6628 probe was refused (the access-profile trust grant)'))],
  ['AWS::CodeStarConnections::SyncConfiguration', unverified(docs('the ARN (no segment holds it); not measured (needs an AVAILABLE connection, an OAuth handshake)'))],
  ['AWS::ConnectCampaignsV2::InstanceIntegration', unverified('docs: no page published yet (2026-12-08); not measured (needs an Amazon Connect instance onboarded to Outbound Campaigns)')],
  ['AWS::CustomerProfiles::DomainObjectType', unverified(`${EMPTY_REF}; the #6628 probe was refused: every field Target tried was invalid`)],
  ['AWS::CustomerProfiles::Recommender', unverified(`${EMPTY_REF}; not measured (needs ingested interaction and catalog data)`)],
  ['AWS::DataZone::EnvironmentActions', unverified(docs('a two-part `DomainId|EnvironmentActionId` for a three-part identifier'))],
  ['AWS::EC2::LocalGatewayRoute', unverified(docs('`lgw-rtb-…|10.0.0.0/24`, the REVERSE of the identifier order; needs an Outpost'))],
  ['AWS::Glue::Integration', unverified(EMPTY_REF)],
  ['AWS::MediaLive::Multiplexprogram', unverified(`${EMPTY_REF}; the #6628 probe failed: AlreadyExists on a fresh multiplex`)],
  ['AWS::NetworkManager::ContextStoreAssociation', unverified(`${EMPTY_REF}; the #6628 probe failed in CloudFormation's own handler (NotFound right after create)`)],
  ['AWS::NetworkManager::CoreNetworkPrefixListAssociation', unverified(`${EMPTY_REF}; not measured (needs a core network)`)],
  ['AWS::Notifications::OrganizationalUnitAssociation', unverified(`${EMPTY_REF}; not measured (needs AWS Organizations)`)],
  ['AWS::OpenSearchService::ReplicationPeer', unverified('docs: no page published yet (2026-11-23); not measured (needs two OpenSearch domains)')],
  ['AWS::QuickSight::ActionConnector', unverified(EMPTY_REF)],
  ['AWS::QuickSight::Agent', unverified(EMPTY_REF)],
  ['AWS::QuickSight::CustomPermissions', unverified(EMPTY_REF)],
  ['AWS::QuickSight::DLPSetting', unverified(EMPTY_REF)],
  ['AWS::QuickSight::Folder', unverified(EMPTY_REF)],
  ['AWS::QuickSight::KnowledgeBase', unverified(EMPTY_REF)],
  ['AWS::QuickSight::LimitsProfile', unverified(EMPTY_REF)],
  ['AWS::QuickSight::RefreshSchedule', unverified(EMPTY_REF)],
  ['AWS::QuickSight::Space', unverified(EMPTY_REF)],
  ['AWS::QuickSight::Topic', unverified(EMPTY_REF)],
  ['AWS::QuickSight::TopicV2', unverified(EMPTY_REF)],
  ['AWS::RDS::CustomDBEngineVersion', unverified(docs('"the resource name, such as mystack-abc1d2efg3h4"'))],
  ['AWS::SSM::ResourcePolicy', unverified(`${EMPTY_REF}; the #6628 probe failed: GeneralServiceException on every target`)],
  ['AWS::SSO::PermissionSet', unverified(docs('`permission-arn|sso-instance-arn`, the REVERSE of the identifier order; needs an Identity Center instance'))],
  ['AWS::SecurityLake::AwsLogSource', unverified(docs('the source name such as `VPC_FLOW`; not measured (needs a data lake)'))],
  ['AWS::ServiceCatalogAppRegistry::AttributeGroupAssociation', unverified(docs('"the application Id"; the probe was refused: closed to new customers'))],
  ['AWS::ServiceCatalogAppRegistry::ResourceAssociation', unverified(docs('"the application Id"; closed to new customers'))],
]);

/** A service-spec `cfnRefIdentifier` claim can be wrong: verify it before mapping. */
export const REF_IDENTIFIER_DISPOSITIONS: ReadonlyMap<string, Disposition> = new Map<
  string,
  Disposition
>([
  ['AWS::ElastiCache::User', physicalId(`${PROBE_7286} were the user id (the spec says UserName)`)],
  ['AWS::EventSchemas::RegistryPolicy', physicalId(`${PROBE_7286} were the registry name`)],
  ['AWS::IoT::Policy', physicalId(`${PROBE_7286} were the policy name`)],
  ['AWS::SecretsManager::ResourcePolicy', physicalId(`${PROBE_7286} were the secret ARN`)],
  ['AWS::CodePipeline::Webhook', physicalId('measured, CdkdBughuntr230121477RefB / RefBCfn (us-east-1, 2026-11-29): CloudFormation\'s Ref is the webhook name, and a Cloud Control webhook\'s Id IS its name (an unnamed one is named by the generated Id; a named probe returned Id = Name), so the physical id is the name')],
  ['AWS::SecretsManager::SecretTargetAttachment', physicalId('measured, CdkdBughuntr230121477RefB / RefBCfn (us-east-1, 2026-11-29): both Refs were the secret ARN')],
  ['AWS::SageMaker::Device', unverified('SageMaker Edge Manager is discontinued: ListDeviceFleets and CreateDeviceFleet answered ThrottlingException on every call (probed 2026-11-29)')],
]);

const PROBE_8625 = 'measured, CloudFormation stacks Cdkd8625* (us-east-1, 2026-12-18)';

export const REF_SDK_DERIVED_DISPOSITIONS: ReadonlyMap<string, Disposition> = new Map<
  string,
  Disposition
>([
  ['AWS::ApiGateway::Account', cfnGenerated(docs('"the ID of the resource, such as `mysta-accou-01234b567890example`"; cdkd keeps `ApiGatewayAccount`'))],
  ['AWS::CloudFormation::WaitCondition', cfnGenerated(`${PROBE_8625}: \`arn:aws:cloudformation:<region>:<account>:stack/<stack>/<stackId>/<uuid>/<HandleLogicalId>\`; cdkd keeps \`cdkd-wait-condition-<logicalId>-<uuid>\``)],
  ['AWS::CloudFormation::WaitConditionHandle', physicalId(`${PROBE_8625}: the pre-signed signal URL; cdkd's is its own pre-signed URL for the same role (#6694)`)],
  ['AWS::EC2::VPNGatewayRoutePropagation', cfnGenerated(`${PROBE_8625}: a generated id such as \`Cdkd862-Prop-O4qVCrQREIAT\`; cdkd keeps \`<logicalId>-<random>\``)],
  ['AWS::ElasticLoadBalancingV2::ListenerCertificate', cfnGenerated(`${PROBE_8625}: a generated id such as \`Cdkd8-Liste-WGZJR2DN7VHQ\`; cdkd keeps \`<logicalId>-<random>\``)],
  ['AWS::IAM::Policy', cfnGenerated(`${PROBE_8625}: a generated id such as \`Cdkd862-Pol-VjlO9Maq72GE\`, not the PolicyName; cdkd keeps the PolicyName`)],
  ['AWS::IAM::UserToGroupAddition', cfnGenerated(`${PROBE_8625}: a generated id such as \`Cdkd8-Addi-3BB4TEEF1AVR\`; cdkd keeps the logical id`)],
  ['AWS::Lambda::Url', physicalId(`${PROBE_8625}: the function ARN, qualified for an alias URL (\`...:function:<name>:live\`), the FunctionArn cdkd records`)],
  ['AWS::Lambda::WebFunctionEndpoint', physicalId(docs('"the Amazon Resource Name (ARN) of the endpoint", the EndpointArn cdkd records'))],
  ['AWS::SQS::QueuePolicy', cfnGenerated(`${PROBE_8625}: a generated id such as \`Cdkd8625P2-QPol-OnO1ZY07VubD\`, for one queue and for three; cdkd keeps the first queue URL`)],
]);

export interface IdentifierSnapshot {
  readonly source: string;
  readonly generatedAt: string;
  /** Identifier fields are in SCHEMA order; segment order matters. */
  readonly primaryIdentifiers: Readonly<Record<string, readonly string[]>>;
  readonly absentFromBundle: readonly string[];
}

export interface TierLists {
  readonly tier1: readonly string[];
  readonly tier2: readonly string[];
}

export function tableEntriesOf(source: string, name: string): string[] {
  const start = source.search(new RegExp(`const ${name}\\b(?::[^;]*?)? = new (Set|Map)<`));
  if (start === -1) return [];
  const end = source.indexOf(']);', start);
  if (end === -1) return [];
  return [...source.slice(start, end).matchAll(/'(AWS::[^']+)'/g)].map((m) => m[1]!);
}

export const MAPPING_TABLES: readonly string[] = [
  'REF_RETURNS_SEGMENT_AFTER_PIPE',
  'REF_RETURNS_SEGMENT_BEFORE_FIRST_PIPE',
  'REF_RETURNS_SEGMENT_AT_INDEX',
  'REF_RETURNS_ARN_FROM_STATE',
  'REF_RETURNS_NAME_FROM_ARN',
  'REF_FROM_PHYSICAL_ID_HELPERS',
];

export function parseMappedTypes(source: string): Map<string, string> {
  const mapped = new Map<string, string>();
  for (const table of MAPPING_TABLES) {
    for (const t of tableEntriesOf(source, table)) mapped.set(t, table);
  }
  const fn = source.indexOf('export function cfnRefValueFromPhysicalId(');
  if (fn !== -1) {
    const end = source.indexOf('\n}\n', fn);
    const body = source.slice(fn, end === -1 ? undefined : end);
    // Only condition lines count: a comment or non-returning mention of a type is no mapping.
    for (const m of body.matchAll(/^\s*(?:if \(|\|\| |\(?)\s*resourceType === '(AWS::[^']+)'/gm)) {
      if (!mapped.has(m[1]!)) mapped.set(m[1]!, 'case');
    }
  }
  return mapped;
}

export type Status = 'mapped' | DispositionKind | 'gap';

export interface TypeRow {
  readonly resourceType: string;
  readonly tier: 1 | 2;
  readonly primaryIdentifier: readonly string[];
  readonly specRefIdentifier?: readonly string[];
  readonly sdkDerivedId?: true;
  readonly status: Status;
  readonly detail?: string;
}

export interface RefSegmentCoverageReport {
  readonly schemaVersion: 1;
  readonly summary: Readonly<Record<Status, number>> & { readonly types: number };
  readonly types: readonly TypeRow[];
  readonly staleDispositions: readonly string[];
  readonly missingFromSnapshot: readonly string[];
}

export interface BuildInput {
  readonly tiers: TierLists;
  readonly snapshot: IdentifierSnapshot;
  readonly mapped: ReadonlyMap<string, string>;
  readonly dispositions?: ReadonlyMap<string, Disposition>;
  readonly sdkCompoundIdTypes?: readonly string[];
  readonly refDivergentTypes?: ReadonlyMap<string, readonly string[]>;
  readonly sdkDerivedIdTypes?: readonly string[];
}

export function buildReport(input: BuildInput): RefSegmentCoverageReport {
  const dispositions = input.dispositions ?? mergedDispositions();
  const sdkTypes = new Set(input.sdkCompoundIdTypes ?? SDK_COMPOUND_ID_TYPES);
  const divergent = input.refDivergentTypes ?? new Map<string, readonly string[]>();
  const derived = new Set(input.sdkDerivedIdTypes ?? sdkDerivedIdTypes());
  const tierOf = new Map<string, 1 | 2>();
  for (const t of input.tiers.tier1) tierOf.set(t, 1);
  for (const t of input.tiers.tier2) tierOf.set(t, 2);
  const absent = new Set(input.snapshot.absentFromBundle);
  const missingFromSnapshot = [...tierOf.keys()]
    .filter((t) => !(t in input.snapshot.primaryIdentifiers) && !absent.has(t))
    .sort();

  const rows: TypeRow[] = [];
  for (const [resourceType, tier] of [...tierOf].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const pi = input.snapshot.primaryIdentifiers[resourceType] ?? [];
    const spec = pi.length === 1 ? divergent.get(resourceType) : undefined;
    const specRef = spec !== undefined && JSON.stringify(spec) !== JSON.stringify(pi) ? spec : undefined;
    const sdkDerived = pi.length === 1 && derived.has(resourceType);
    if (pi.length < 2 && !sdkTypes.has(resourceType) && specRef === undefined && !sdkDerived) continue;
    const mechanism = input.mapped.get(resourceType);
    const disposition = dispositions.get(resourceType);
    const status: Status = mechanism ? 'mapped' : (disposition?.kind ?? 'gap');
    const detail = mechanism ?? disposition?.source;
    rows.push({
      resourceType,
      tier,
      primaryIdentifier: pi,
      ...(specRef ? { specRefIdentifier: specRef } : {}),
      ...(sdkDerived ? { sdkDerivedId: true as const } : {}),
      status,
      ...(detail ? { detail } : {}),
    });
  }
  const universe = new Set(rows.map((r) => r.resourceType));
  // `physical-id` applies only to single-identifier rows; on a compound row it would overwrite a
  // measured segment verdict.
  const singleRows = new Set(
    rows.filter((r) => r.specRefIdentifier !== undefined || r.sdkDerivedId === true).map((r) => r.resourceType)
  );
  const staleDispositions = [...dispositions]
    .filter(
      ([t, disposition]) =>
        !universe.has(t) || input.mapped.has(t) || (disposition.kind === 'physical-id' && !singleRows.has(t))
    )
    .map(([t]) => t)
    .sort();
  const count = (s: Status): number => rows.filter((r) => r.status === s).length;
  return {
    schemaVersion: 1,
    summary: {
      types: rows.length,
      mapped: count('mapped'),
      compound: count('compound'),
      'no-ref': count('no-ref'),
      'not-a-segment': count('not-a-segment'),
      'physical-id': count('physical-id'),
      'cfn-generated': count('cfn-generated'),
      unverified: count('unverified'),
      gap: count('gap'),
    },
    types: rows,
    staleDispositions,
    missingFromSnapshot,
  };
}

export function findGaps(report: RefSegmentCoverageReport): string[] {
  return report.types
    .filter((r) => r.status === 'gap')
    .map((r) => `${r.resourceType} [${r.primaryIdentifier.join(', ')}]`);
}

export function loadReport(): RefSegmentCoverageReport {
  const coverage = JSON.parse(readFileSync(PROVIDER_COVERAGE_FILE, 'utf8')) as TierLists;
  const snapshot = JSON.parse(readFileSync(IDENTIFIERS_FILE, 'utf8')) as IdentifierSnapshot;
  const mapped = parseMappedTypes(
    readFileSync(REF_VALUES_FILE, 'utf8') + '\n' + readFileSync(TYPE_REFS_FILE, 'utf8')
  );
  return buildReport({ tiers: coverage, snapshot, mapped, refDivergentTypes: loadRefDivergentTypes() });
}

const SPEC_PACKAGE = '@aws-cdk/aws-service-spec';
export const MIN_REF_DIVERGENT_TYPES = 40;

interface SpecResource {
  readonly cloudFormationType?: unknown;
  readonly primaryIdentifier?: unknown;
  readonly cfnRefIdentifier?: unknown;
}

export function mergedDispositions(
  segment: ReadonlyMap<string, Disposition> = REF_SEGMENT_DISPOSITIONS,
  identifier: ReadonlyMap<string, Disposition> = REF_IDENTIFIER_DISPOSITIONS,
  derived: ReadonlyMap<string, Disposition> = REF_SDK_DERIVED_DISPOSITIONS
): Map<string, Disposition> {
  const seen = new Set<string>();
  const both: string[] = [];
  for (const map of [segment, identifier, derived]) {
    for (const t of map.keys()) {
      if (seen.has(t)) both.push(t);
      seen.add(t);
    }
  }
  if (both.length > 0) {
    throw new Error(`a type has dispositions in more than one map: ${both.join(', ')}`);
  }
  return new Map([...segment, ...identifier, ...derived]);
}

/** Throws below the minimum so a spec bump renaming the field cannot silently empty the universe. */
export function refDivergentTypesOf(entities: readonly SpecResource[]): Map<string, readonly string[]> {
  const out = new Map<string, readonly string[]>();
  let differing = 0;
  for (const e of entities) {
    if (typeof e.cloudFormationType !== 'string' || !Array.isArray(e.cfnRefIdentifier)) continue;
    out.set(e.cloudFormationType, e.cfnRefIdentifier as string[]);
    if (JSON.stringify(e.cfnRefIdentifier) !== JSON.stringify(e.primaryIdentifier)) differing++;
  }
  if (differing < MIN_REF_DIVERGENT_TYPES) {
    throw new Error(
      `${SPEC_PACKAGE}: found ${differing} type(s) whose cfnRefIdentifier differs from the primaryIdentifier, ` +
        `fewer than ${MIN_REF_DIVERGENT_TYPES}; the spec format changed`
    );
  }
  return out;
}

export function loadRefDivergentTypes(): Map<string, readonly string[]> {
  const require = createRequire(import.meta.url);
  const pkgJsonPath = require.resolve(`${SPEC_PACKAGE}/package.json`);
  const db = JSON.parse(
    gunzipSync(readFileSync(resolve(dirname(pkgJsonPath), 'db.json.gz'))).toString('utf8')
  ) as { schema?: { resource?: { entities?: Record<string, SpecResource> } } };
  const entities = db.schema?.resource?.entities;
  if (entities === undefined) throw new Error(`${SPEC_PACKAGE}: db.json.gz has no schema.resource.entities`);
  return refDivergentTypesOf(Object.values(entities));
}

export function orderedPrimaryIdentifier(schemaJson: string): string[] {
  const schema = JSON.parse(schemaJson) as { primaryIdentifier?: unknown };
  if (!Array.isArray(schema.primaryIdentifier)) return [];
  return schema.primaryIdentifier
    .filter((p): p is string => typeof p === 'string' && p.startsWith('/properties/'))
    .map((p) => p.slice('/properties/'.length));
}

export function buildSnapshot(
  tiers: TierLists,
  entries: ReadonlyMap<string, string>,
  entryName: (type: string) => string,
  generatedAt: string
): IdentifierSnapshot {
  const primaryIdentifiers: Record<string, string[]> = {};
  const absentFromBundle: string[] = [];
  for (const t of [...new Set([...tiers.tier1, ...tiers.tier2])].sort()) {
    const schema = entries.get(entryName(t));
    if (schema === undefined) absentFromBundle.push(t);
    else primaryIdentifiers[t] = orderedPrimaryIdentifier(schema);
  }
  return { source: PUBLIC_SCHEMA_ZIP_URL, generatedAt, primaryIdentifiers, absentFromBundle };
}

/**
 * Keeps the IAM namespace; an action whose name starts with a wildcard stays as `namespace:*`
 * (bare `*` as `*:*`), since it may send any verb.
 */
export function createHandlerVerbs(schemaJson: string): string[] | undefined {
  const schema = JSON.parse(schemaJson) as { handlers?: { create?: { permissions?: unknown } } };
  const permissions = schema.handlers?.create?.permissions;
  if (!Array.isArray(permissions)) return undefined;
  const verbs = new Set<string>();
  for (const p of permissions) {
    if (typeof p !== 'string') continue;
    if (p === '*') {
      verbs.add('*:*');
      continue;
    }
    const colon = p.indexOf(':');
    if (colon <= 0) continue;
    const action = p.slice(colon + 1);
    if (/(?:Tags|Tagging)$|Tags(?:To|From|For|On)[A-Z]/.test(action)) continue;
    if (action.startsWith('*')) {
      verbs.add(`${p.slice(0, colon)}:*`);
      continue;
    }
    const verb = /^(?:[A-Z]+(?![a-z])|[A-Za-z][a-z]+)/.exec(action)?.[0];
    if (verb === undefined) continue;
    const spelled = verb === verb.toUpperCase() ? verb : verb[0]!.toUpperCase() + verb.slice(1);
    if (!READ_ONLY_VERBS.has(spelled)) verbs.add(`${p.slice(0, colon)}:${spelled}`);
  }
  return [...verbs].sort();
}

const READ_ONLY_VERBS: ReadonlySet<string> = new Set([
  'Get', 'Describe', 'List', 'Search', 'Head', 'Lookup', 'Check', 'Validate', 'View', 'Query',
  'Scan', 'Retrieve', 'Tag', 'Untag', 'GET', 'HEAD',
]);

export interface CreateVerbSnapshot {
  readonly source: string;
  readonly generatedAt: string;
  readonly createVerbs: Readonly<Record<string, readonly string[]>>;
}

export function buildCreateVerbSnapshot(
  tiers: TierLists,
  entries: ReadonlyMap<string, string>,
  entryName: (type: string) => string,
  generatedAt: string
): CreateVerbSnapshot {
  const createVerbs: Record<string, string[]> = {};
  for (const t of [...new Set([...tiers.tier1, ...tiers.tier2])].sort()) {
    const schema = entries.get(entryName(t));
    const verbs = schema === undefined ? undefined : createHandlerVerbs(schema);
    if (verbs !== undefined) createVerbs[t] = verbs;
  }
  return { source: PUBLIC_SCHEMA_ZIP_URL, generatedAt, createVerbs };
}

export function serializeCreateVerbSnapshot(s: CreateVerbSnapshot): string {
  const rows = Object.entries(s.createVerbs)
    .map(([t, v]) => `    ${JSON.stringify(t)}: ${JSON.stringify(v)}`)
    .join(',\n');
  return (
    '{\n' +
    `  "source": ${JSON.stringify(s.source)},\n` +
    `  "generatedAt": ${JSON.stringify(s.generatedAt)},\n` +
    `  "createVerbs": {\n${rows}\n  }\n` +
    '}\n'
  );
}

function handlerActions(schemaJson: string, handler: 'create' | 'update' | 'delete'): string[] | undefined {
  const schema = JSON.parse(schemaJson) as { handlers?: Record<string, { permissions?: unknown } | undefined> };
  const permissions = schema.handlers?.[handler]?.permissions;
  if (!Array.isArray(permissions)) return undefined;
  const actions = new Set<string>();
  for (const p of permissions) {
    if (typeof p === 'string' && (p === '*' || p.indexOf(':') > 0)) actions.add(p);
  }
  return [...actions].sort();
}

export const deleteHandlerActions = (schemaJson: string): string[] | undefined => handlerActions(schemaJson, 'delete');

export const createHandlerActions = (schemaJson: string): string[] | undefined => handlerActions(schemaJson, 'create');

export const updateHandlerActions = (schemaJson: string): string[] | undefined => handlerActions(schemaJson, 'update');

export interface UpdateActionSnapshot {
  readonly source: string;
  readonly generatedAt: string;
  readonly updateActions: Readonly<Record<string, readonly string[]>>;
}

export function buildUpdateActionSnapshot(
  tiers: TierLists,
  entries: ReadonlyMap<string, string>,
  entryName: (type: string) => string,
  generatedAt: string
): UpdateActionSnapshot {
  const updateActions = actionsByType(tiers, entries, entryName, updateHandlerActions);
  return { source: PUBLIC_SCHEMA_ZIP_URL, generatedAt, updateActions };
}

export interface DeleteActionSnapshot {
  readonly source: string;
  readonly generatedAt: string;
  readonly deleteActions: Readonly<Record<string, readonly string[]>>;
}

export interface CreateActionSnapshot {
  readonly source: string;
  readonly generatedAt: string;
  readonly createActions: Readonly<Record<string, readonly string[]>>;
}

function actionsByType(
  tiers: TierLists,
  entries: ReadonlyMap<string, string>,
  entryName: (type: string) => string,
  read: (schemaJson: string) => string[] | undefined
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const t of [...new Set([...tiers.tier1, ...tiers.tier2])].sort()) {
    const schema = entries.get(entryName(t));
    const actions = schema === undefined ? undefined : read(schema);
    if (actions !== undefined) out[t] = actions;
  }
  return out;
}

export function buildDeleteActionSnapshot(
  tiers: TierLists,
  entries: ReadonlyMap<string, string>,
  entryName: (type: string) => string,
  generatedAt: string
): DeleteActionSnapshot {
  const deleteActions = actionsByType(tiers, entries, entryName, deleteHandlerActions);
  return { source: PUBLIC_SCHEMA_ZIP_URL, generatedAt, deleteActions };
}

export function buildCreateActionSnapshot(
  tiers: TierLists,
  entries: ReadonlyMap<string, string>,
  entryName: (type: string) => string,
  generatedAt: string
): CreateActionSnapshot {
  const createActions = actionsByType(tiers, entries, entryName, createHandlerActions);
  return { source: PUBLIC_SCHEMA_ZIP_URL, generatedAt, createActions };
}

function serializeActions(source: string, generatedAt: string, key: string, byType: Readonly<Record<string, readonly string[]>>): string {
  const rows = Object.entries(byType)
    .map(([t, v]) => `    ${JSON.stringify(t)}: ${JSON.stringify(v)}`)
    .join(',\n');
  return (
    '{\n' +
    `  "source": ${JSON.stringify(source)},\n` +
    `  "generatedAt": ${JSON.stringify(generatedAt)},\n` +
    `  ${JSON.stringify(key)}: {\n${rows}\n  }\n` +
    '}\n'
  );
}

export const serializeDeleteActionSnapshot = (s: DeleteActionSnapshot): string =>
  serializeActions(s.source, s.generatedAt, 'deleteActions', s.deleteActions);

export const serializeCreateActionSnapshot = (s: CreateActionSnapshot): string =>
  serializeActions(s.source, s.generatedAt, 'createActions', s.createActions);

export const serializeUpdateActionSnapshot = (s: UpdateActionSnapshot): string =>
  serializeActions(s.source, s.generatedAt, 'updateActions', s.updateActions);

export function serializeSnapshot(s: IdentifierSnapshot): string {
  const ids = Object.entries(s.primaryIdentifiers)
    .map(([t, pi]) => `    ${JSON.stringify(t)}: ${JSON.stringify(pi)}`)
    .join(',\n');
  return (
    '{\n' +
    `  "source": ${JSON.stringify(s.source)},\n` +
    `  "generatedAt": ${JSON.stringify(s.generatedAt)},\n` +
    `  "primaryIdentifiers": {\n${ids}\n  },\n` +
    `  "absentFromBundle": ${JSON.stringify(s.absentFromBundle)}\n` +
    '}\n'
  );
}

async function refreshIdentifiers(): Promise<void> {
  // Reuse the schema refresh's downloader: it refuses redirects and caps size.
  const { downloadSchemaBundle, readSchemaBundle, zipEntryName } = (await import(
    './refresh-cfn-schemas.mjs'
  )) as {
    downloadSchemaBundle: (url: string) => Promise<Buffer>;
    readSchemaBundle: (zip: Buffer) => Map<string, string>;
    zipEntryName: (type: string) => string;
  };
  const tiers = JSON.parse(readFileSync(PROVIDER_COVERAGE_FILE, 'utf8')) as TierLists;
  const entries = readSchemaBundle(await downloadSchemaBundle(PUBLIC_SCHEMA_ZIP_URL));
  const generatedAt = new Date().toISOString().slice(0, 10);
  const snapshot = buildSnapshot(tiers, entries, zipEntryName, generatedAt);
  atomicWrite(IDENTIFIERS_FILE, serializeSnapshot(snapshot));
  const verbs = buildCreateVerbSnapshot(tiers, entries, zipEntryName, generatedAt);
  atomicWrite(CREATE_VERBS_FILE, serializeCreateVerbSnapshot(verbs));
  const deletes = buildDeleteActionSnapshot(tiers, entries, zipEntryName, generatedAt);
  atomicWrite(DELETE_ACTIONS_FILE, serializeDeleteActionSnapshot(deletes));
  const creates = buildCreateActionSnapshot(tiers, entries, zipEntryName, generatedAt);
  atomicWrite(CREATE_ACTIONS_FILE, serializeCreateActionSnapshot(creates));
  const updates = buildUpdateActionSnapshot(tiers, entries, zipEntryName, generatedAt);
  atomicWrite(UPDATE_ACTIONS_FILE, serializeUpdateActionSnapshot(updates));
  process.stderr.write(
    `ref-segment-coverage: wrote ${Object.keys(snapshot.primaryIdentifiers).length} identifiers ` +
      `(${snapshot.absentFromBundle.length} type(s) absent from the bundle), ` +
      `${Object.keys(verbs.createVerbs).length} create-handler verb lists and ` +
      `${Object.keys(deletes.deleteActions).length} delete-handler action lists and ` +
      `${Object.keys(creates.createActions).length} create-handler action lists and ` +
      `${Object.keys(updates.updateActions).length} update-handler action lists.\n`
  );
}

function renderMarkdown(report: RefSegmentCoverageReport): string {
  const s = report.summary;
  const lines: string[] = [
    '---',
    'title: "Ref segment coverage matrix"',
    'unlisted: true',
    '---',
    '',
    '# `Ref` identifier coverage matrix',
    '',
    '<!-- AUTO-GENERATED by scripts/gen-ref-segment-coverage.ts — DO NOT EDIT BY HAND. -->',
    '<!-- Regenerate: `vp run gen:ref-segment-coverage`. -->',
    '',
    'Every Cloud Control-routable type whose `primaryIdentifier` has more than one field ' +
      '(cdkd records its physical id as the fields joined with `|`), plus the SDK providers ' +
      'that pack such an id themselves, and what CloudFormation `Ref` returns for it. A type ' +
      'with no decision would resolve `Ref` to the whole joined id unnoticed (issue #6612). ' +
      'Also every single-identifier type whose `Ref` the CDK service spec gives as another ' +
      'value (`cfnRefIdentifier`, issue #7286), which would resolve `Ref` to that one field. ' +
      'Also every single-identifier type whose SDK provider builds its own physical id ' +
      '(`SDK_PHYSICAL_ID_CLASSES` class composite / generated / no-create-only, issue #8625).',
    '',
    '## Summary',
    '',
    `- Types: **${s.types}**`,
    `- Mapped by \`cfnRefValueFromPhysicalId\`: **${s.mapped}**`,
    `- \`Ref\` is the joined id too: **${s.compound}**`,
    `- No \`Ref\` documented: **${s['no-ref']}**`,
    `- \`Ref\` is no segment of the id: **${s['not-a-segment']}**`,
    `- Single identifier, \`Ref\` measured as the physical id: **${s['physical-id']}**`,
    `- \`Ref\` is a value CloudFormation generates, cdkd keeps its own id: **${s['cfn-generated']}**`,
    `- Unverified (does NOT block CI): **${s.unverified}**`,
    `- **Gaps (blocks CI): ${s.gap}**`,
    '',
    '| Type | Tier | primaryIdentifier | Spec `Ref` | Status | Mechanism / source |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of report.types) {
    lines.push(
      `| \`${r.resourceType}\` | ${r.tier} | ${escapeCell(r.primaryIdentifier.join(', '))} | ${escapeCell((r.specRefIdentifier ?? []).join(', '))} | ${r.status} | ${escapeCell(r.detail ?? '')} |`
    );
  }
  lines.push('');
  return lines.join('\n');
}

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

async function main(): Promise<void> {
  if (process.argv.includes('--refresh-identifiers')) {
    await refreshIdentifiers();
    return;
  }
  const report = loadReport();
  if (process.argv.includes('--check')) {
    const gaps = findGaps(report);
    const { staleDispositions: stale, missingFromSnapshot: missing } = report;
    if (gaps.length > 0 || stale.length > 0 || missing.length > 0) {
      process.stderr.write(
        'ref-segment-coverage: FAIL\n' +
          (gaps.length > 0
            ? 'A compound-id type with no Ref decision resolves Ref to the whole `|`-joined id\n' +
              '(#6612), and a single-identifier type the spec gives another Ref resolves it to\n' +
              'the identifier (#7286). Read its docs page ("Return values"), measure it, then map\n' +
              'it in src/deployment/intrinsic-resolver/ref-values.ts (or ref-values/type-refs.ts)\n' +
              'OR add a REF_SEGMENT_DISPOSITIONS / REF_IDENTIFIER_DISPOSITIONS / REF_SDK_DERIVED_DISPOSITIONS entry with its source.\n' +
              gaps.map((g) => `  gap: ${g}\n`).join('')
            : '') +
          (stale.length > 0
            ? 'REF_SEGMENT_DISPOSITIONS / REF_IDENTIFIER_DISPOSITIONS / REF_SDK_DERIVED_DISPOSITIONS entries for a mapped type, one outside\n' +
              'the universe, or a physical-id one on a compound row — delete or move them:\n' +
              stale.map((t) => `  stale: ${t}\n`).join('')
            : '') +
          (missing.length > 0
            ? 'Types the identifier snapshot does not cover — run `vp run gen:ref-segment-identifiers`:\n' +
              missing.map((t) => `  missing: ${t}\n`).join('')
            : '')
      );
      process.exit(1);
    }
    process.stderr.write(
      `ref-segment-coverage: OK — ${report.summary.types} types, 0 gaps ` +
        `(${report.summary.unverified} unverified).\n`
    );
    return;
  }
  atomicWrite(OUT_JSON, JSON.stringify(report, null, 2) + '\n');
  atomicWrite(OUT_MD, renderMarkdown(report) + '\n');
  process.stderr.write(
    `ref-segment-coverage: wrote ref-segment-coverage.{json,md} — ${report.summary.types} types, ` +
      `${report.summary.mapped} mapped, ${report.summary.gap} gap(s).\n`
  );
}

const isMainModule = (): boolean =>
  Boolean(process.argv[1]) && resolve(process.argv[1]!) === __filename;

if (isMainModule()) {
  main().catch((err: unknown) => {
    process.stderr.write(`ref-segment-coverage: failed — ${(err as Error).message}\n`);
    process.exit(1);
  });
}
