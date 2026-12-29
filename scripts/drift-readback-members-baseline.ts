/** What `--check` accepts about the members a readback builds. A row goes when the readback gives the member. */

/** Members the readback leaves out, each with the members under it. */
export const LEFT_OUT: Readonly<Record<string, readonly (readonly [reason: string, ...paths: string[]])[]>> = {
  'AWS::CertificateManager::Certificate': [['ACM never returns it', 'DomainValidationOptions.HostedZoneId']],
  'AWS::CloudFront::Distribution': [
    ['a legacy spelling that is not sent', 'DistributionConfig.CNAMEs', 'DistributionConfig.CustomOrigin', 'DistributionConfig.S3Origin'],
  ],
  'AWS::DocDB::DBCluster': [
    ['an input of a restore, declared unreadable', 'RestoreToTime', 'RestoreType', 'SnapshotIdentifier', 'SourceDBClusterIdentifier', 'UseLatestRestorableTime'],
  ],
  'AWS::DynamoDB::GlobalTable': [
    ['not in the schema at this level: read on each replica', 'DeletionProtectionEnabled', 'TableClass'],
    [
      'read back on the index of the replica in the deploy Region',
      'GlobalSecondaryIndexes.ReadOnDemandThroughputSettings',
      'GlobalSecondaryIndexes.ReadProvisionedThroughputSettings',
    ],
    ['read by replica-index-insights.ts, which this scan does not follow', 'Replicas.GlobalSecondaryIndexes.ContributorInsightsSpecification'],
    [
      'used at creation only, and declared unreadable',
      'GlobalSecondaryIndexes.WriteProvisionedThroughputSettings.WriteCapacityAutoScalingSettings.SeedCapacity',
      'Replicas.GlobalSecondaryIndexes.ReadProvisionedThroughputSettings.ReadCapacityAutoScalingSettings.SeedCapacity',
      'Replicas.ReadProvisionedThroughputSettings.ReadCapacityAutoScalingSettings.SeedCapacity',
      'WriteProvisionedThroughputSettings.WriteCapacityAutoScalingSettings.SeedCapacity',
    ],
  ],
  'AWS::EC2::Instance': [['a launch input, declared unreadable', 'BlockDeviceMappings.NoDevice', 'BlockDeviceMappings.VirtualName']],
  'AWS::ECR::Repository': [['not sent: the registry is the one of the account', 'LifecyclePolicy.RegistryId']],
  'AWS::FSx::FileSystem': [
    [
      'a password or a delete option that FSx never returns, declared unreadable',
      'OntapConfiguration.FsxAdminPassword',
      'OpenZFSConfiguration.Options',
      'WindowsConfiguration.SelfManagedActiveDirectoryConfiguration.Password',
    ],
  ],
  'AWS::Glue::Connection': [
    [
      'a credential Glue never returns',
      'ConnectionInput.AuthenticationConfiguration.BasicAuthenticationCredentials',
      'ConnectionInput.AuthenticationConfiguration.CustomAuthenticationCredentials',
      'ConnectionInput.AuthenticationConfiguration.OAuth2Properties.AuthorizationCodeProperties',
      'ConnectionInput.AuthenticationConfiguration.OAuth2Properties.OAuth2Credentials',
    ],
    ['kept out of state on purpose: it can hold a secret', 'ConnectionInput.AuthenticationConfiguration.OAuth2Properties.TokenUrlParametersMap'],
    ['an input of the write, declared unreadable', 'ConnectionInput.ValidateCredentials', 'ConnectionInput.ValidateForComputeEnvironments'],
  ],
  'AWS::Glue::Table': [['an input of the validation that Glue does not return', 'TableInput.ViewDefinition.Representations.ValidationConnection']],
  'AWS::Lambda::Function': [
    ['declared unread: Lambda returns the package', 'Code.S3Bucket', 'Code.S3Key', 'Code.S3ObjectStorageMode', 'Code.S3ObjectVersion', 'Code.ZipFile'],
  ],
  'AWS::S3::Bucket': [
    ['read back in ObjectLockConfiguration; AWS never turns it off', 'ObjectLockEnabled'],
    [
      'a legacy spelling: the read gives the current one, and both sides are compared in it',
      'LifecycleConfiguration.Rules.NoncurrentVersionExpirationInDays',
      'LifecycleConfiguration.Rules.NoncurrentVersionTransition',
      'LifecycleConfiguration.Rules.Transition',
    ],
    [
      'read back in Filter, where the deploy records them too',
      'LifecycleConfiguration.Rules.ObjectSizeGreaterThan',
      'LifecycleConfiguration.Rules.ObjectSizeLessThan',
      'LifecycleConfiguration.Rules.TagFilters',
    ],
  ],
};

/** How many members of a property the scan cannot decide. Raise a count only after reading that code by hand. */
export const UNDECIDED: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  'AWS::ApiGatewayV2::Integration': { ResponseParameters: 3 },
  'AWS::ApiGatewayV2::Route': { RequestParameters: 1 },
  'AWS::CloudFront::Distribution': { DistributionConfig: 10 },
  'AWS::CloudTrail::Trail': { AdvancedEventSelectors: 7 },
  'AWS::Cognito::UserPool': { AcrConfiguration: 8 },
  'AWS::DynamoDB::GlobalTable': { Replicas: 2 },
  'AWS::DynamoDB::Table': { GlobalSecondaryIndexes: 2, OnDemandThroughput: 2 },
  'AWS::EC2::Instance': { NetworkInterfaces: 20 },
  'AWS::EC2::SecurityGroup': { SecurityGroupIngress: 1 },
  'AWS::EC2::VPCEndpoint': { RouteTableIds: 1, SecurityGroupIds: 1, SubnetIds: 1 },
  'AWS::ECS::Service': { LoadBalancers: 10, PlacementConstraints: 3, ServiceRegistries: 5, VolumeConfigurations: 18, VpcLatticeConfigurations: 7 },
  'AWS::EMR::Cluster': {
    ...{ AutoTerminationPolicy: 2, BootstrapActions: 5, Instances: 1, KerberosAttributes: 4 },
    ...{ ManagedScalingPolicy: 9, MonitoringConfiguration: 5, Steps: 10 },
  },
  'AWS::Events::Rule': { Targets: 7 },
  'AWS::IAM::User': { LoginProfile: 1 },
  'AWS::KinesisFirehose::DeliveryStream': { HttpEndpointDestinationConfiguration: 1, RedshiftDestinationConfiguration: 1 },
  'AWS::LakeFormation::DataLakeSettings': {
    ...{ Admins: 1, CreateDatabaseDefaultPermissions: 3, CreateTableDefaultPermissions: 3 },
    ...{ ExternalDataFilteringAllowList: 1, ReadOnlyAdmins: 1 },
  },
  'AWS::Lambda::MicrovmImage': {
    ...{ AdditionalOsCapabilities: 1, BaseImageArn: 1, BaseImageVersion: 1, BuildRoleArn: 1, CodeArtifact: 2 },
    ...{ CpuConfigurations: 2, Description: 1, EgressNetworkConnectors: 1, EnvironmentVariables: 3, Hooks: 16 },
    ...{ KmsKeyIdentifier: 1, Logging: 5, Resources: 2 },
  },
  'AWS::Pipes::Pipe': { TargetParameters: 20 },
  'AWS::S3::Bucket': { MetadataConfiguration: 9 },
  'AWS::S3Express::DirectoryBucket': { BucketEncryption: 5, InventoryConfigurations: 11, LifecycleConfiguration: 9, MetricsConfigurations: 3 },
  'AWS::S3Tables::Table': { Compaction: 2, SnapshotManagement: 3 },
  'AWS::S3Tables::TableBucket': { EncryptionConfiguration: 1, LoggingConfiguration: 5, ReplicationConfiguration: 6, UnreferencedFileRemoval: 2 },
  'AWS::Scheduler::Schedule': { Target: 7 },
  'AWS::WAFv2::WebACL': { AssociationConfig: 1, CustomResponseBodies: 2 },
};
