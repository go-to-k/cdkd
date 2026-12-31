import {
  HAND_IN_PLACE_UPDATE_DERIVED_ATTRS,
  HAND_IN_PLACE_UPDATE_REVISION_ATTRS,
  HAND_IN_PLACE_UPDATE_STATUS_ATTRS,
  IN_PLACE_UPDATE_ATTRS_MOVED_BY,
} from './shared.js';
import { CC_IN_PLACE_UPDATE_DERIVED_ATTRS } from './in-place-cc-derived-attrs.generated.js';

export type MovedAttrLifetime = 'taken-away' | 'stays-usable' | 'status';

interface LifetimeVerdict {
  readonly lifetime: MovedAttrLifetime;
  readonly reason: string;
}

const verdict = (lifetime: MovedAttrLifetime, reason: string): LifetimeVerdict => ({
  lifetime,
  reason,
});
const takenAway = (reason: string): LifetimeVerdict => verdict('taken-away', reason);
const staysUsable = (reason: string): LifetimeVerdict => verdict('stays-usable', reason);
const status = (reason: string): LifetimeVerdict => verdict('status', reason);

const PORT = takenAway('the instance stops listening on the old port');
const MANAGED_SECRET = takenAway(
  'turning the managed master password off deletes the secret RDS manages, so turning it on again mints a new one'
);
const UPDATE_TIME = status('an update timestamp');
const GREENGRASS_VERSION = staysUsable(
  'Greengrass keeps every definition version; an update adds one beside them'
);
const DLM_COPY_SETTING = status('a cross-Region copy setting');
const IDENTITY_STORE = staysUsable('another resource: the previous identity store still exists');
const REVISION_TOKEN = status('an optimistic-concurrency revision token, not a handle');

export const HAND_MOVED_ATTR_LIFETIMES: Readonly<
  Record<string, Readonly<Record<string, LifetimeVerdict>>>
> = Object.freeze({
  'AWS::EC2::LaunchTemplate': {
    LatestVersionNumber: staysUsable('earlier launch template versions stay usable'),
    DefaultVersionNumber: staysUsable('earlier launch template versions stay usable'),
  },
  'AWS::EC2::Instance': {
    PublicIp: takenAway('a stop / start releases the public address (#5446)'),
    PublicDnsName: takenAway('the public DNS name follows the released address (#5446)'),
    PrivateDnsName: takenAway('a HostnameType change renames the private DNS name (#5630)'),
  },
  'AWS::BedrockAgentCore::Runtime': {
    AgentRuntimeVersion: staysUsable('earlier runtime versions stay usable (#6962)'),
    LastUpdatedAt: UPDATE_TIME,
  },
  'AWS::Batch::JobDefinition': {
    JobDefinitionArn: takenAway('an update deregisters the revision it replaced (#7285)'),
  },
  'AWS::RDS::DBCluster': {
    'MasterUserSecret.SecretArn': MANAGED_SECRET,
    StorageThroughput: status('a storage setting'),
    Endpoint: PORT,
    'Endpoint.Port': PORT,
  },
  'AWS::RDS::DBInstance': {
    'MasterUserSecret.SecretArn': MANAGED_SECRET,
    Endpoint: PORT,
    'Endpoint.Port': PORT,
    ListenerEndpoint: PORT,
    'ListenerEndpoint.Port': PORT,
    CertificateDetails: staysUsable('the previous CA stays a valid CA identifier'),
    'CertificateDetails.CAIdentifier': staysUsable('the previous CA stays a valid CA identifier'),
    'CertificateDetails.ValidTill': status('a certificate expiry time'),
    SecondaryAvailabilityZone: status('where the standby runs'),
  },
  'AWS::CodeStarConnections::SyncConfiguration': {
    OwnerId: staysUsable('the previously linked repository still exists'),
    RepositoryName: staysUsable('the previously linked repository still exists'),
    ProviderType: staysUsable('the previously linked repository still exists'),
  },
  'AWS::DataSync::LocationFSxWindows': {
    LocationUri: staysUsable('the location keeps its ARN; the old path stays on the storage'),
  },
  'AWS::DataSync::LocationS3': {
    LocationUri: staysUsable('the location keeps its ARN; the old path stays on the storage'),
  },
  'AWS::DataSync::LocationEFS': {
    LocationUri: staysUsable('the location keeps its ARN; the old path stays on the storage'),
  },
  'AWS::DataSync::LocationFSxLustre': {
    LocationUri: staysUsable('the location keeps its ARN; the old path stays on the storage'),
  },
  'AWS::DataSync::LocationFSxOpenZFS': {
    LocationUri: staysUsable('the location keeps its ARN; the old path stays on the storage'),
  },
  'AWS::DataSync::LocationFSxONTAP': {
    LocationUri: staysUsable('the location keeps its ARN; the old path stays on the storage'),
  },
  'AWS::DataSync::LocationNFS': {
    LocationUri: staysUsable(
      'the location keeps its ARN; the old host and path stay on the storage'
    ),
  },
  'AWS::DataSync::LocationSMB': {
    LocationUri: staysUsable(
      'the location keeps its ARN; the old host and path stay on the storage'
    ),
  },
  'AWS::DataSync::LocationHDFS': {
    LocationUri: staysUsable('the location keeps its ARN; the old name node and path stay'),
  },
  'AWS::DataSync::LocationObjectStorage': {
    LocationUri: staysUsable(
      'the location keeps its ARN; the old host and path stay on the storage'
    ),
  },
  'AWS::DataSync::LocationAzureBlob': {
    LocationUri: staysUsable('the location keeps its ARN; the old path stays on the storage'),
  },
  'AWS::RolesAnywhere::CRL': {
    AliasArn: takenAway('a new AliasName releases the old alias; its ARN names nothing'),
  },
  'AWS::RolesAnywhere::Profile': {
    AliasArn: takenAway('a new AliasName releases the old alias; its ARN names nothing'),
  },
  'AWS::RolesAnywhere::TrustAnchor': {
    AliasArn: takenAway('a new AliasName releases the old alias; its ARN names nothing'),
  },
  'AWS::Deadline::Monitor': {
    Url: takenAway(
      'UpdateMonitor moves the monitor to the new subdomain; the old URL stops serving it'
    ),
  },
  'AWS::EC2::GatewayRouteTableAssociation': {
    AssociationId: takenAway('ReplaceRouteTableAssociation ends the old association'),
  },
  'AWS::EC2::TransitGatewayMeteringPolicy': { UpdateEffectiveAt: UPDATE_TIME },
  'AWS::EC2::VPCEndpoint': {
    NetworkInterfaceIds: takenAway('a removed subnet deletes its interface'),
    DnsEntries: takenAway('a removed subnet or DNS option drops its DNS names'),
  },
  'AWS::DynamoDB::Table': {
    StreamArn: takenAway(
      'turning the stream off disables it; turning it on or changing the view type mints a new stream (#6999)'
    ),
  },
  'AWS::DynamoDB::GlobalTable': {
    StreamArn: takenAway(
      'turning the stream off disables it; turning it on or changing the view type mints a new stream (#6999)'
    ),
  },
  'AWS::BedrockAgentCore::Evaluator': {
    EvaluatorType: status('a description of the configuration'),
    Provider: status('a description of the configuration'),
    UpdatedAt: UPDATE_TIME,
  },
  'AWS::CloudFormation::WaitCondition': {
    Data: status('a copy of the signals received'),
  },
  'AWS::CloudTrail::Trail': {
    SnsTopicArn: staysUsable('another resource: the previous topic still exists'),
  },
  'AWS::CodeCommit::Repository': {
    Arn: takenAway('UpdateRepositoryName renames it; the old name names nothing'),
    Name: takenAway('UpdateRepositoryName renames it; the old name names nothing'),
    CloneUrlHttp: takenAway('UpdateRepositoryName renames it; the old URL names nothing'),
    CloneUrlSsh: takenAway('UpdateRepositoryName renames it; the old URL names nothing'),
  },
  'AWS::DLM::LifecyclePolicy': {
    'PolicyDetails.CrossRegionCopyConfiguration': DLM_COPY_SETTING,
    'PolicyDetails.CrossRegionCopyConfiguration.CopyInterval': DLM_COPY_SETTING,
    'PolicyDetails.CrossRegionCopyConfiguration.CopyInterval.Interval': DLM_COPY_SETTING,
    'PolicyDetails.CrossRegionCopyConfiguration.CopyInterval.IntervalUnit': DLM_COPY_SETTING,
    'PolicyDetails.CrossRegionCopyConfiguration.Destinations': DLM_COPY_SETTING,
  },
  'AWS::IAM::OIDCProvider': { IdentityStoreArn: IDENTITY_STORE },
  'AWS::IAM::SAMLProvider': { IdentityStoreArn: IDENTITY_STORE },
  'AWS::DocDB::DBCluster': {
    ServerlessV2PlatformVersion: status('a platform level'),
    PortAsString: PORT,
  },
  'AWS::EC2::Subnet': {
    Ipv6CidrBlocks: takenAway('a replaced IPv6 block is disassociated from the subnet'),
  },
  'AWS::EC2::VPCGatewayAttachment': {
    AttachmentType: status('which kind of gateway is attached'),
  },
  'AWS::FSx::FileSystem': {
    OntapInterclusterIpAddresses: staysUsable(
      'ONTAP adds HA pairs alongside the existing file servers and cannot remove a pair'
    ),
  },
  'AWS::IAM::Group': {
    Arn: takenAway('UpdateGroup moves the group to the new path; the old ARN names nothing'),
  },
  'AWS::IAM::User': {
    Arn: takenAway('UpdateUser moves the user to the new path; the old ARN names nothing'),
  },
  'AWS::IAM::ManagedPolicy': {
    DefaultVersionId: staysUsable(
      "the previous version stays as a non-default one until IAM's five-version limit prunes the oldest; `vN` is no distinctive token"
    ),
    UpdateDate: UPDATE_TIME,
    AttachmentCount: status('a count'),
  },
  'AWS::Kinesis::Stream': {
    WarmThroughputObject: status('a throughput setting'),
  },
  'AWS::Lambda::Function': {
    SnapStartResponse: status('a SnapStart setting and its optimization status'),
    'SnapStartResponse.ApplyOn': status('a SnapStart setting'),
    'SnapStartResponse.OptimizationStatus': status('an optimization status'),
  },
  'AWS::Lambda::MicrovmImage': {
    LatestActiveImageVersion: staysUsable('a new image version beside the earlier ones'),
    LatestFailedImageVersion: staysUsable('a new image version beside the earlier ones'),
    UpdatedAt: UPDATE_TIME,
  },
  'AWS::Lambda::WebFunctionEndpoint': { UpdatedAt: UPDATE_TIME },
  'AWS::Lambda::NetworkConnector': {
    LatestVersion: staysUsable('a new connector version beside the earlier ones'),
    LatestVersionArn: staysUsable('a new connector version beside the earlier ones'),
  },
  'AWS::Logs::DeliverySource': {
    ResourceArns: staysUsable('another resource: the previous source still exists'),
    Service: status('the service of the source'),
  },
  'AWS::Neptune::DBCluster': { Port: PORT },
  'AWS::Pipes::Pipe': {
    CurrentState: status('an operational state'),
    LastModifiedTime: UPDATE_TIME,
  },
  'AWS::Route53::HostedZone': {
    'HostedZoneFeatures.ChangeHistory': status('a change-history status and retention start'),
  },
  'AWS::S3::Bucket': {
    'MetadataTableConfiguration.S3TablesDestination.TableArn': staysUsable(
      'deleting a metadata configuration leaves its table in the table bucket'
    ),
    'MetadataTableConfiguration.S3TablesDestination.TableNamespace': staysUsable(
      'deleting a metadata configuration leaves its table in the table bucket'
    ),
    'MetadataConfiguration.Destination': staysUsable(
      'deleting a metadata configuration leaves its tables in the table bucket'
    ),
    'MetadataConfiguration.JournalTableConfiguration.TableName': staysUsable(
      'deleting a metadata configuration leaves its tables in the table bucket'
    ),
    'MetadataConfiguration.JournalTableConfiguration.TableArn': staysUsable(
      'deleting a metadata configuration leaves its tables in the table bucket'
    ),
    'MetadataConfiguration.InventoryTableConfiguration.TableName': staysUsable(
      'deleting a metadata configuration leaves its tables in the table bucket'
    ),
    'MetadataConfiguration.InventoryTableConfiguration.TableArn': staysUsable(
      'deleting a metadata configuration leaves its tables in the table bucket'
    ),
    'MetadataConfiguration.AnnotationTableConfiguration.TableName': staysUsable(
      'deleting a metadata configuration leaves its tables in the table bucket'
    ),
    'MetadataConfiguration.AnnotationTableConfiguration.TableArn': staysUsable(
      'deleting a metadata configuration leaves its tables in the table bucket'
    ),
  },
  'AWS::StepFunctions::StateMachine': {
    StateMachineRevisionId: staysUsable(
      'a published version keeps its own ARN; the one reader of a revision id, `AWS::StepFunctions::StateMachineVersion.StateMachineRevisionId`, is create-only'
    ),
  },
  'AWS::ServiceCatalog::CloudFormationProduct': {
    ProvisioningArtifactIds: takenAway('an update deletes the artifact it replaced (#9627)'),
    ProvisioningArtifactNames: status('the labels of the artifacts'),
    ProductName: status('a label; readers hold the product id'),
  },
  'AWS::WAFv2::WebACL': { Capacity: status('a computed capacity') },
  'AWS::Greengrass::ConnectorDefinition': { LatestVersionArn: GREENGRASS_VERSION },
  'AWS::Greengrass::CoreDefinition': { LatestVersionArn: GREENGRASS_VERSION },
  'AWS::Greengrass::DeviceDefinition': { LatestVersionArn: GREENGRASS_VERSION },
  'AWS::Greengrass::FunctionDefinition': { LatestVersionArn: GREENGRASS_VERSION },
  'AWS::Greengrass::Group': { LatestVersionArn: GREENGRASS_VERSION },
  'AWS::Greengrass::LoggerDefinition': { LatestVersionArn: GREENGRASS_VERSION },
  'AWS::Greengrass::ResourceDefinition': { LatestVersionArn: GREENGRASS_VERSION },
  'AWS::Greengrass::SubscriptionDefinition': { LatestVersionArn: GREENGRASS_VERSION },
  'AWS::ImageBuilder::Image': {
    'LatestVersion.Arn': staysUsable('earlier image build versions stay until deleted'),
  },
  'AWS::Lambda::RuntimeAlias': {
    RuntimeVersionArn: staysUsable(
      'the alias moves to another published version; earlier versions stay published'
    ),
  },
  'AWS::QuickSight::Dashboard': {
    'Version.Arn': staysUsable('earlier dashboard versions stay addressable by version number'),
    'Version.DataSetArns': staysUsable('other resources: the data sets themselves'),
    'Version.SourceEntityArn': staysUsable('another resource: the source template or analysis'),
    'Version.ThemeArn': staysUsable('another resource: the theme'),
  },
  'AWS::QuickSight::Template': {
    'Version.SourceEntityArn': staysUsable('another resource: the source analysis or template'),
    'Version.ThemeArn': staysUsable('another resource: the theme'),
  },
  'AWS::QuickSight::Theme': {
    'Version.Arn': staysUsable('earlier theme versions stay addressable by version number'),
    'Version.BaseThemeId': staysUsable('another resource: the base theme'),
  },
  'AWS::QuickSight::Brand': {
    VersionId: staysUsable('a new brand version beside the earlier ones'),
  },
  'AWS::Backup::BackupPlan': {
    VersionId: staysUsable('earlier plan versions stay listed (ListBackupPlanVersions)'),
  },
  'AWS::BedrockAgentCore::ConfigurationBundle': {
    VersionId: staysUsable('a new bundle version beside the earlier ones'),
  },
  'AWS::FraudDetector::Detector': {
    DetectorVersionId: takenAway('an update deletes the detector version it replaced (#9003)'),
    LastUpdatedTime: UPDATE_TIME,
    'EventType.LastUpdatedTime': UPDATE_TIME,
  },
  'AWS::MPA::ApprovalTeam': {
    VersionId: status("the team's version marker; readers hold the team ARN"),
  },
  'AWS::Bedrock::KnowledgeBasePolicy': { RevisionId: REVISION_TOKEN },
  'AWS::EventsV2::ResourcePolicy': { RevisionId: REVISION_TOKEN },
  'AWS::Lex::ResourcePolicy': { RevisionId: REVISION_TOKEN },
  'AWS::Wisdom::Content': { RevisionId: REVISION_TOKEN },
});

const VERSIONED_SEGMENT = /Version|Revision/;
const STATUS_SEGMENT =
  /(Status|State|Statuses|States)(Message|Reason|Reasons|Detail|Details|Info|Code|Description|Summary|Summaries|SummaryByRegion)?$|^(Last)?(Modification)?(Error|Errors|Failure)(Message|Reason|Reasons|Details|Info|Code)?$|^(Health|Progress)$|^(Last)?(Update|Updated|Modified|Modification)(At|Time|Date|DateTime|Timestamp|TimeStamp|On|TimeSeconds|By|User|Region)?$|^ETag$/;
const IDENTITY_SEGMENT = /(Arn|Arns|ARN|Id|ID|Ids)$/;

export function generatedRowLifetime(attribute: string): MovedAttrLifetime | undefined {
  const segments = attribute.split('.');
  if (segments.some((s) => IDENTITY_SEGMENT.test(s))) return undefined;
  if (segments.some((s) => VERSIONED_SEGMENT.test(s))) return 'stays-usable';
  if (segments.some((s) => STATUS_SEGMENT.test(s))) return 'status';
  return undefined;
}

export type DerivedAttrRowSource = 'hand' | 'status' | 'revision' | 'moved-by' | 'generated';

export function derivedAttrRows(): Array<{
  type: string;
  attribute: string;
  source: DerivedAttrRowSource;
}> {
  const out: Array<{
    type: string;
    attribute: string;
    source: DerivedAttrRowSource;
  }> = [];
  const add = (
    table: Readonly<Record<string, Iterable<string>>>,
    source: DerivedAttrRowSource
  ): void => {
    for (const [type, attrs] of Object.entries(table)) {
      for (const attribute of attrs) out.push({ type, attribute, source });
    }
  };
  add(HAND_IN_PLACE_UPDATE_DERIVED_ATTRS, 'hand');
  add(HAND_IN_PLACE_UPDATE_STATUS_ATTRS, 'status');
  add(HAND_IN_PLACE_UPDATE_REVISION_ATTRS, 'revision');
  add(
    Object.fromEntries(
      Object.entries(IN_PLACE_UPDATE_ATTRS_MOVED_BY).map(([type, attrs]) => [
        type,
        Object.keys(attrs),
      ])
    ),
    'moved-by'
  );
  add(CC_IN_PLACE_UPDATE_DERIVED_ATTRS, 'generated');
  return out;
}

export function movedAttrLifetime(
  type: string,
  attribute: string,
  source: DerivedAttrRowSource
): MovedAttrLifetime | undefined {
  const hand = Object.hasOwn(HAND_MOVED_ATTR_LIFETIMES, type)
    ? HAND_MOVED_ATTR_LIFETIMES[type]!
    : undefined;
  if (hand !== undefined && Object.hasOwn(hand, attribute)) return hand[attribute]!.lifetime;
  if (source === 'status') return 'status';
  if (source === 'generated') return generatedRowLifetime(attribute);
  return undefined;
}

export const TAKEN_AWAY_MOVED_ATTRS: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze(
  (() => {
    const out: Record<string, Set<string>> = {};
    for (const { type, attribute, source } of derivedAttrRows()) {
      if (movedAttrLifetime(type, attribute, source) !== 'taken-away') continue;
      (out[type] ??= new Set()).add(attribute);
    }
    return out;
  })()
);

/**
 * Attributes naming an immutable version of the resource itself. A revert mints one more version of
 * the restored content, so the earlier name still serves its readers. Not a managed policy's
 * `DefaultVersionId` (an update deletes its oldest version) or a launch template's
 * `DefaultVersionNumber` (a revert mints no default).
 */
export const OWNER_VERSION_ATTRS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'AWS::AmazonMQ::Configuration': ['Revision'],
  'AWS::Backup::BackupPlan': ['VersionId'],
  'AWS::BedrockAgentCore::ConfigurationBundle': ['VersionId'],
  'AWS::BedrockAgentCore::Harness': ['Version'],
  'AWS::BedrockAgentCore::Runtime': ['AgentRuntimeVersion'],
  'AWS::EC2::LaunchTemplate': ['LatestVersionNumber'],
  'AWS::EventSchemas::Schema': ['SchemaVersion'],
  'AWS::GameLift::ContainerGroupDefinition': ['VersionNumber'],
  'AWS::Greengrass::ConnectorDefinition': ['LatestVersionArn'],
  'AWS::Greengrass::CoreDefinition': ['LatestVersionArn'],
  'AWS::Greengrass::DeviceDefinition': ['LatestVersionArn'],
  'AWS::Greengrass::FunctionDefinition': ['LatestVersionArn'],
  'AWS::Greengrass::Group': ['LatestVersionArn'],
  'AWS::Greengrass::LoggerDefinition': ['LatestVersionArn'],
  'AWS::Greengrass::ResourceDefinition': ['LatestVersionArn'],
  'AWS::Greengrass::SubscriptionDefinition': ['LatestVersionArn'],
  'AWS::IoTCoreDeviceAdvisor::SuiteDefinition': ['SuiteDefinitionVersion'],
  'AWS::Lambda::MicrovmImage': ['LatestActiveImageVersion'],
  'AWS::Lambda::NetworkConnector': ['LatestVersion', 'LatestVersionArn'],
  'AWS::MSK::Configuration': ['LatestRevision.Revision'],
  'AWS::MWAAServerless::Workflow': ['WorkflowVersion'],
  'AWS::QuickSight::Brand': ['VersionId'],
  'AWS::QuickSight::Dashboard': ['Version.Arn', 'Version.VersionNumber'],
  'AWS::QuickSight::Template': ['Version.VersionNumber'],
  'AWS::QuickSight::Theme': ['Version.Arn', 'Version.VersionNumber'],
  'AWS::Route53::TrafficPolicy': ['Version'],
  'AWS::StepFunctions::StateMachine': ['StateMachineRevisionId'],
});
