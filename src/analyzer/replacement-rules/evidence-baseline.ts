export const UNMEASURED_SPEC_REPLACEMENT_CANDIDATES: ReadonlySet<string> = new Set([
  // The schema enum holds only CUSTOM, so no change can be deployed yet.
  'AWS::APIPortal::Product#ApiSelectionConfiguration.ApiSelectionMode',
  // Member changes apply in place, but a protocol switch is refused; neither verdict fits.
  'AWS::DataSync::LocationFSxONTAP#Protocol',
  // ElasticLoadBalancing applies in place while IpFamily / ServiceIpv4Cidr replace; neither
  // verdict fits.
  'AWS::EKS::Cluster#KubernetesNetworkConfig',
  // The parent `NodeGroupConfiguration` replace row covers these; members cannot be compared per
  // element.
  'AWS::ElastiCache::ReplicationGroup#NodeGroupConfiguration.*.NodeGroupId',
  'AWS::ElastiCache::ReplicationGroup#NodeGroupConfiguration.*.PrimaryAvailabilityZone',
  'AWS::ElastiCache::ReplicationGroup#NodeGroupConfiguration.*.ReplicaAvailabilityZones',
  'AWS::ElastiCache::ReplicationGroup#NodeGroupConfiguration.*.ReplicaCount',
  'AWS::ElastiCache::ReplicationGroup#NodeGroupConfiguration.*.Slots',
  // KmsKeyId replaces but Enabled applies in place; neither verdict fits.
  'AWS::Elasticsearch::Domain#EncryptionAtRestOptions',
  // CloudFormation replaces, but Cloud Control cannot create the type and elements can't be
  // compared.
  'AWS::MediaLive::Channel#InputAttachments.*.InputId',
  // Refused unless the rule's Name changes too; neither verdict fits.
  'AWS::Route53RecoveryControl::SafetyRule#ControlPanelArn',
  'AWS::Route53RecoveryControl::SafetyRule#RuleConfig',
  // TtlDuration applies in place but StorageType replaces; neither verdict fits.
  'AWS::SageMaker::FeatureGroup#OnlineStoreConfig',
]);

/** The CloudFormation reference's "Updates are not supported" alone is not evidence of replacement. */
export const UNMEASURED_DOCS_NOT_SUPPORTED_CANDIDATES: ReadonlySet<string> = new Set<string>([]);
