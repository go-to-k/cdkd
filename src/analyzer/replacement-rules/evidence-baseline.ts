/**
 * The spec-replacement candidates (go-to-k/cdkd#7070) with no single verdict:
 * `@aws-cdk/aws-service-spec` calls each a replacement while the registry
 * schema leaves it mutable, and neither a `REPLACEMENT_EVIDENCE` row nor a
 * hand rule decides it. Each keeps today's in-place update, which fails loudly
 * where AWS refuses the change and loses no data.
 *
 * Every row here was measured (go-to-k/cdkd#7083, #7821), and its comment says
 * why neither `replace` nor `update` describes the whole property. The spec is not
 * trusted on its own: on #7070, 12 of 14 probed rows updated in place. A new
 * candidate (after a spec update) is measured and recorded in
 * `REPLACEMENT_EVIDENCE` as `replace` or `update`, or lands here with such a
 * note. `tests/unit/analyzer/replacement-evidence.test.ts` fails on a
 * candidate with no verdict and no line here, and on a line that is no longer
 * an unsettled candidate. Read by that test and the generator only.
 */
export const UNMEASURED_SPEC_REPLACEMENT_CANDIDATES: ReadonlySet<string> = new Set([
  // Measured on #7821 (CloudFormation): the registry schema's enum for this
  // member holds ONE value (CUSTOM), so no change of it can be deployed.
  // CUSTOM -> RULE_BASED was refused at change-set validation ("RULE_BASED is
  // not a valid enum value. Supported values: [CUSTOM]"), with the product id
  // unchanged (czgjt3h1zn). There is no replace or update to record; the
  // spec's other value (RULE_BASED) is not yet accepted by the service.
  'AWS::APIPortal::Product#ApiSelectionConfiguration.ApiSelectionMode',
  // Measured on #7083 (Cloud Control): a member change applies in place
  // (SMB MountOptions Version AUTOMATIC -> SMB3), while DataSync refuses an
  // NFS -> SMB switch ("Cannot switch protocol from NFS to SMB"), and only
  // NFS3 is accepted under NFS. Neither verdict describes the whole property.
  'AWS::DataSync::LocationFSxONTAP#Protocol',
  // Measured on #7083: its mutable member, ElasticLoadBalancing, applies in
  // place with Auto Mode, and IpFamily / ServiceIpv4Cidr already replace
  // through the schema's nested create-only paths. Neither `replace` nor
  // `update` describes the whole property, so it stays here. A lone
  // ElasticLoadBalancing toggle is left unapplied by CloudFormation too
  // (UPDATE_COMPLETE on the same cluster), and cdkd refuses it (#7099).
  'AWS::EKS::Cluster#KubernetesNetworkConfig',
  // Members of NodeGroupConfiguration, whose own row is a CloudFormation-
  // measured `replace` (#7100): replacing on it already covers each of them,
  // and a member cannot be compared per element.
  'AWS::ElastiCache::ReplicationGroup#NodeGroupConfiguration.*.NodeGroupId',
  'AWS::ElastiCache::ReplicationGroup#NodeGroupConfiguration.*.PrimaryAvailabilityZone',
  'AWS::ElastiCache::ReplicationGroup#NodeGroupConfiguration.*.ReplicaAvailabilityZones',
  'AWS::ElastiCache::ReplicationGroup#NodeGroupConfiguration.*.ReplicaCount',
  'AWS::ElastiCache::ReplicationGroup#NodeGroupConfiguration.*.Slots',
  // Measured on #7083 (CloudFormation A/B): its KmsKeyId member replaces
  // (#7130) and its Enabled member applies in place, so neither verdict
  // describes the whole property.
  'AWS::Elasticsearch::Domain#EncryptionAtRestOptions',
  // Measured on #7083: CloudFormation replaced the channel (new id); Cloud
  // Control refuses CREATE for the type, so cdkd cannot deploy it and no
  // fixture can carry a `replace` row. An element member cannot be compared
  // per element either.
  'AWS::MediaLive::Channel#InputAttachments.*.InputId',
  // Measured on #7083 (CloudFormation A/B): the handler refuses either change
  // unless the rule's Name changes too ("requires changing the safety rule
  // name"). A RuleConfig change with a new Name applied under a NEW rule ARN
  // (the ControlPanelArn + Name pair was not run). Neither verdict describes
  // that, and Cloud Control's update was not measured.
  'AWS::Route53RecoveryControl::SafetyRule#ControlPanelArn',
  'AWS::Route53RecoveryControl::SafetyRule#RuleConfig',
  // Measured on #7083: TtlDuration applies in place under CloudFormation, and
  // a StorageType change replaces through the schema's nested create-only
  // paths (CloudFormation: "requires replacing"). As for EKS
  // KubernetesNetworkConfig, neither verdict describes the whole property.
  'AWS::SageMaker::FeatureGroup#OnlineStoreConfig',
]);

/**
 * The candidates only the CloudFormation reference names (go-to-k/cdkd#8047):
 * documented as "Update requires: Updates are not supported" while the
 * registry schema leaves them mutable and the spec does not call them a
 * replacement. Not yet measured, so each keeps today's in-place update, which
 * Cloud Control may refuse (NotUpdatable) or, for a removal, apply as a
 * no-op. The reference alone is not evidence: the category covers both
 * properties CloudFormation replaces on (a KeyValueStore's `ImportSource`)
 * and ones it ignores. A measurement moves a line to `REPLACEMENT_EVIDENCE`;
 * the evidence test fails on a line that is no longer such a candidate, so
 * this set only shrinks unless a reference refresh adds one.
 */
export const UNMEASURED_DOCS_NOT_SUPPORTED_CANDIDATES: ReadonlySet<string> = new Set([
  'AWS::CodeStar::GitHubRepository#Code.S3.Bucket',
  'AWS::CodeStar::GitHubRepository#Code.S3.Key',
  'AWS::CodeStar::GitHubRepository#Code.S3.ObjectVersion',
  'AWS::CodeStar::GitHubRepository#Code.S3',
  'AWS::CodeStar::GitHubRepository#Code',
  'AWS::CodeStar::GitHubRepository#EnableIssues',
  'AWS::CodeStar::GitHubRepository#IsPrivate',
  'AWS::CodeStar::GitHubRepository#RepositoryAccessToken',
  'AWS::CodeStar::GitHubRepository#RepositoryDescription',
  'AWS::CodeStar::GitHubRepository#RepositoryName',
  'AWS::CodeStar::GitHubRepository#RepositoryOwner',
  'AWS::DynamoDB::GlobalTable#GlobalSecondaryIndexes.*.IndexName',
  'AWS::DynamoDB::GlobalTable#GlobalSecondaryIndexes.*.KeySchema',
  'AWS::DynamoDB::GlobalTable#GlobalSecondaryIndexes.*.Projection',
  'AWS::DynamoDB::GlobalTable#VectorIndexes.*.Dimensions',
  'AWS::DynamoDB::GlobalTable#VectorIndexes.*.DistanceFunction',
  'AWS::DynamoDB::GlobalTable#VectorIndexes.*.IndexName',
  'AWS::DynamoDB::GlobalTable#VectorIndexes.*.Projection',
  'AWS::DynamoDB::GlobalTable#VectorIndexes.*.SearchSchema.*.AttributeName',
  'AWS::DynamoDB::GlobalTable#VectorIndexes.*.SearchSchema.*.SearchSchemaElementType',
  'AWS::DynamoDB::GlobalTable#VectorIndexes.*.SearchSchema',
  'AWS::DynamoDB::GlobalTable#VectorIndexes.*.VectorAttribute.AttributeName',
  'AWS::DynamoDB::GlobalTable#VectorIndexes.*.VectorAttribute',
  'AWS::DynamoDB::Table#VectorIndexes.*.Dimensions',
  'AWS::DynamoDB::Table#VectorIndexes.*.DistanceFunction',
  'AWS::DynamoDB::Table#VectorIndexes.*.IndexName',
  'AWS::DynamoDB::Table#VectorIndexes.*.Projection.NonKeyAttributes',
  'AWS::DynamoDB::Table#VectorIndexes.*.Projection',
  'AWS::DynamoDB::Table#VectorIndexes.*.SearchSchema.*.AttributeName',
  'AWS::DynamoDB::Table#VectorIndexes.*.SearchSchema.*.SearchSchemaElementType',
  'AWS::DynamoDB::Table#VectorIndexes.*.SearchSchema',
  'AWS::DynamoDB::Table#VectorIndexes.*.VectorAttribute.AttributeName',
  'AWS::DynamoDB::Table#VectorIndexes.*.VectorAttribute',
  'AWS::EVS::Environment#Hosts.*.DedicatedHostId',
  'AWS::EVS::Environment#Hosts.*.HostName',
  'AWS::EVS::Environment#Hosts.*.InstanceType',
  'AWS::EVS::Environment#Hosts.*.KeyName',
  'AWS::EVS::Environment#Hosts.*.PlacementGroupId',
  'AWS::EVS::Environment#Hosts',
  'AWS::EVS::Environment#InitialVlans.EdgeVTep.Cidr',
  'AWS::EVS::Environment#InitialVlans.EdgeVTep',
  'AWS::EVS::Environment#InitialVlans.ExpansionVlan1.Cidr',
  'AWS::EVS::Environment#InitialVlans.ExpansionVlan1',
  'AWS::EVS::Environment#InitialVlans.ExpansionVlan2.Cidr',
  'AWS::EVS::Environment#InitialVlans.ExpansionVlan2',
  'AWS::EVS::Environment#InitialVlans.Hcx.Cidr',
  'AWS::EVS::Environment#InitialVlans.Hcx',
  'AWS::EVS::Environment#InitialVlans.NsxUpLink.Cidr',
  'AWS::EVS::Environment#InitialVlans.NsxUpLink',
  'AWS::EVS::Environment#InitialVlans.VmkManagement.Cidr',
  'AWS::EVS::Environment#InitialVlans.VmkManagement',
  'AWS::EVS::Environment#InitialVlans.VmManagement.Cidr',
  'AWS::EVS::Environment#InitialVlans.VmManagement',
  'AWS::EVS::Environment#InitialVlans.VMotion.Cidr',
  'AWS::EVS::Environment#InitialVlans.VMotion',
  'AWS::EVS::Environment#InitialVlans.VSan.Cidr',
  'AWS::EVS::Environment#InitialVlans.VSan',
  'AWS::EVS::Environment#InitialVlans.VTep.Cidr',
  'AWS::EVS::Environment#InitialVlans.VTep',
  'AWS::EVS::Environment#InitialVlans',
  'AWS::Lightsail::Instance#Hardware.CpuCount',
  'AWS::Lightsail::Instance#Hardware.Disks.*.AttachedTo',
  'AWS::Lightsail::Instance#Hardware.Disks.*.AttachmentState',
  'AWS::Lightsail::Instance#Hardware.Disks.*.IOPS',
  'AWS::Lightsail::Instance#Hardware.Disks.*.IsSystemDisk',
  'AWS::Lightsail::Instance#Hardware.Disks.*.Path',
  'AWS::Lightsail::Instance#Hardware.Disks.*.SizeInGb',
  'AWS::Lightsail::Instance#Hardware.RamSizeInGb',
  'AWS::Lightsail::Instance#Location',
  'AWS::Lightsail::Instance#Networking.MonthlyTransfer',
  'AWS::Lightsail::Instance#State',
  'AWS::Logs::LogGroup#LogGroupClass',
  'AWS::Organizations::Account#AccountName',
  'AWS::Organizations::Account#Email',
  'AWS::Organizations::Account#RoleName',
  'AWS::ServiceDiscovery::HttpNamespace#Tags',
  'AWS::ServiceDiscovery::PrivateDnsNamespace#Tags',
  'AWS::ServiceDiscovery::PublicDnsNamespace#Tags',
  'AWS::ServiceDiscovery::Service#Tags',
  'AWS::VerifiedPermissions::Policy#Definition.TemplateLinked.PolicyTemplateId',
  'AWS::VerifiedPermissions::Policy#Definition.TemplateLinked.Principal',
  'AWS::VerifiedPermissions::Policy#Definition.TemplateLinked.Resource',
  'AWS::VpcLattice::ResourceConfiguration#ResourceConfigurationDefinition.ArnResource',
]);
