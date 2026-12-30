// #8310. Omit each input on the Cloud Control route.
export const rejectedInputs = [
  {
    type: 'AWS::OpenSearchService::Domain',
    key: 'AdvancedSecurityOptions',
    val: {
      Enabled: true,
      InternalUserDatabaseEnabled: false,
      MasterUserOptions: {
        MasterUserARN: 'arn:role',
      },
    },
    base: {
      DomainName: 'example',
      EncryptionAtRestOptions: {
        Enabled: true,
      },
      NodeToNodeEncryptionOptions: {
        Enabled: true,
      },
      DomainEndpointOptions: {
        EnforceHTTPS: true,
        TLSSecurityPolicy: 'Policy-Min-TLS-1-2-2019-07',
      },
      EBSOptions: {
        EBSEnabled: true,
        VolumeSize: 10,
        VolumeType: 'gp3',
      },
      EngineVersion: 'OpenSearch_2.19',
      ClusterConfig: {
        InstanceCount: 1,
        InstanceType: 't3.small.search',
        MultiAZWithStandbyEnabled: false,
      },
    },
    cause:
      'CloudFormation requires a replacement to remove advanced security, while Cloud Control can leave it enabled on the same domain',
    next: 'keep AdvancedSecurityOptions declared or plan a migration to a new domain with the intended settings',
  },
  {
    type: 'AWS::KinesisFirehose::DeliveryStream',
    key: 'AmazonopensearchserviceDestinationConfiguration',
    val: {
      IndexName: 'example',
      RoleARN: 'arn:role',
      S3Configuration: {
        BucketARN: 'arn:bucket',
        RoleARN: 'arn:role',
      },
      DomainARN: 'arn:domain',
    },
    base: {
      DeliveryStreamType: 'DirectPut',
    },
    cause:
      'CloudFormation rejected removal of the only destination, while Cloud Control kept the stream and its previous destination',
    next: 'keep AmazonopensearchserviceDestinationConfiguration declared with the intended settings',
  },
  {
    type: 'AWS::Elasticsearch::Domain',
    key: 'AdvancedSecurityOptions',
    val: {
      Enabled: true,
      InternalUserDatabaseEnabled: false,
      MasterUserOptions: {
        MasterUserARN: 'arn:role',
      },
    },
    base: {
      DomainName: 'example',
      EncryptionAtRestOptions: {
        Enabled: true,
      },
      NodeToNodeEncryptionOptions: {
        Enabled: true,
      },
      DomainEndpointOptions: {
        EnforceHTTPS: true,
        TLSSecurityPolicy: 'Policy-Min-TLS-1-2-2019-07',
      },
      EBSOptions: {
        EBSEnabled: true,
        VolumeSize: 10,
        VolumeType: 'gp3',
      },
      ElasticsearchVersion: '7.10',
      ElasticsearchClusterConfig: {
        InstanceCount: 1,
        InstanceType: 't3.small.elasticsearch',
      },
    },
    cause:
      'CloudFormation requires a replacement to remove advanced security, while Cloud Control can leave it enabled on the same domain',
    next: 'keep AdvancedSecurityOptions declared or plan a migration to a new domain with the intended settings',
  },
  {
    type: 'AWS::KinesisFirehose::DeliveryStream',
    key: 'ElasticsearchDestinationConfiguration',
    val: {
      IndexName: 'example',
      RoleARN: 'arn:role',
      S3Configuration: {
        BucketARN: 'arn:bucket',
        RoleARN: 'arn:role',
      },
      DomainARN: 'arn:domain',
    },
    base: {
      DeliveryStreamType: 'DirectPut',
    },
    cause:
      'CloudFormation rejected removal of the only destination, while Cloud Control kept the stream and its previous destination',
    next: 'keep ElasticsearchDestinationConfiguration declared with the intended settings',
  },
  {
    type: 'AWS::RDS::DBInstance',
    key: 'SourceDBInstanceIdentifier',
    val: 'replica-source',
    base: {
      DBInstanceClass: 'db.t4g.micro',
      PubliclyAccessible: false,
      VPCSecurityGroups: ['sg-test'],
    },
    cause:
      'CloudFormation promotes a read replica when the source is removed, while Cloud Control can leave the replica attached to its source',
    next: 'keep SourceDBInstanceIdentifier declared while the instance remains a replica and plan the promotion through RDS',
  },

  {
    type: 'AWS::RDS::DBCluster',
    key: 'DBInstanceParameterGroupName',
    val: 'default.aurora-postgresql16',
    base: {
      Engine: 'aurora-postgresql',
      ManageMasterUserPassword: true,
      MasterUsername: 'testadmin',
      EngineVersion: '16.13',
    },
    cause:
      'both paths kept the cluster, but a cluster read cannot confirm which parameter group applies to each instance during a major version upgrade',
    next: 'keep DBInstanceParameterGroupName declared with the intended instance parameter group for the upgrade',
  },
  {
    type: 'AWS::CodePipeline::Webhook',
    key: 'TargetPipelineVersion',
    val: 1,
    base: {
      Name: 'example',
      TargetPipeline: 'example-pipeline',
      TargetAction: 'ProbeSource',
      RegisterWithThirdParty: false,
      Filters: [
        {
          JsonPath: '$.ref',
          MatchEquals: 'refs/heads/no-push',
        },
      ],
      Authentication: 'IP',
      AuthenticationConfiguration: {
        AllowedIPRange: '192.0.2.1/32',
      },
    },
    cause:
      'both paths kept the webhook, but the service does not report which pipeline version the webhook targets',
    next: 'keep TargetPipelineVersion declared with the intended pipeline version',
  },
  {
    type: 'AWS::XRay::ResourcePolicy',
    key: 'BypassPolicyLockoutCheck',
    val: false,
    base: {
      PolicyName: 'probe',
      PolicyDocument:
        '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"events.amazonaws.com"},"Action":"xray:PutTraceSegments","Resource":"*","Condition":{"ArnEquals":{"aws:SourceArn":"test-rule-arn"}}}]}',
    },
    cause:
      'both paths kept the policy document, but the read does not show whether future updates will check for a lockout',
    next: 'keep BypassPolicyLockoutCheck declared and set it to false to check for lockout',
  },
  {
    type: 'AWS::KinesisFirehose::DeliveryStream',
    key: 'AmazonOpenSearchServerlessDestinationConfiguration',
    val: {
      CollectionEndpoint: 'https://example.us-east-1.aoss.amazonaws.com',
      IndexName: 'probe',
      RoleARN: 'role',
      S3Configuration: {
        BucketARN: 'bucket',
        RoleARN: 'role',
      },
    },
    base: {
      DeliveryStreamType: 'DirectPut',
    },
    cause:
      'CloudFormation rejected removal of the only destination, while Cloud Control kept the stream and its previous destination',
    next: 'keep AmazonOpenSearchServerlessDestinationConfiguration declared with the intended settings',
  },
  {
    type: 'AWS::S3::Bucket',
    key: 'MetadataConfiguration',
    val: {
      JournalTableConfiguration: {
        RecordExpiration: {
          Expiration: 'ENABLED',
          Days: 7,
        },
        EncryptionConfiguration: {
          SseAlgorithm: 'AES256',
        },
      },
    },
    base: {
      Tags: [
        {
          Key: 'project',
          Value: 'example',
        },
      ],
    },
    cause:
      'CloudFormation removes the metadata configuration, while Cloud Control can leave the journal active',
    next: 'keep MetadataConfiguration declared until the journal is no longer needed, then remove the configuration through S3 and verify the remaining tables',
  },
  {
    type: 'AWS::IAM::User',
    key: 'LoginProfile',
    val: {
      Password: '{{resolve:secretsmanager:example:SecretString}}',
      PasswordResetRequired: true,
      MaxSigninSessionDuration: 7200,
    },
    base: {
      Tags: [
        {
          Key: 'project',
          Value: 'example',
        },
      ],
    },
    cause:
      'CloudFormation deletes the login profile, while Cloud Control can leave the console password active',
    next: 'keep LoginProfile declared on Cloud Control. If the SDK supports the user, remove --pin-cc-api, omit LoginProfile and verify the user no longer has console access',
  },
  {
    type: 'AWS::RDS::DBInstance',
    key: 'AutomaticBackupReplicationKmsKeyId',
    val: 'test-key',
    base: {
      DBInstanceClass: 'db.t3.micro',
      Engine: 'postgres',
      StorageEncrypted: true,
      AutomaticBackupReplicationRegion: 'us-west-2',
      AutomaticBackupReplicationRetentionPeriod: 3,
    },
    cause:
      'CloudFormation rejects removal of the destination key while an encrypted instance still replicates its backups',
    next: 'keep AutomaticBackupReplicationKmsKeyId declared for the destination region',
  },
  {
    type: 'AWS::Events::EventBusPolicy',
    key: 'Condition',
    val: {
      Type: 'StringEquals',
      Key: 'aws:PrincipalOrgID',
      Value: 'o-abcdefghij',
    },
    base: {
      StatementId: 'probe',
      EventBusName: 'example',
      Action: 'events:PutEvents',
      Principal: '*',
    },
    cause:
      'EventBridge requires a wildcard principal with Condition, so removing the condition can grant access outside the organization',
    next: 'keep Condition declared, or declare a Statement that limits access to the intended principals in place of Action, Principal and Condition',
  },
  {
    type: 'AWS::EFS::FileSystem',
    key: 'ReplicationConfiguration',
    val: {
      Destinations: [
        {
          FileSystemId: 'fs-abc',
          Region: 'us-east-1',
        },
      ],
    },
    base: {
      Encrypted: true,
    },
    cause: 'CloudFormation stops replication, while Cloud Control can leave replication enabled',
    next: 'keep ReplicationConfiguration declared and specify the intended destination',
  },
  {
    type: 'AWS::BedrockAgentCore::Gateway',
    key: 'AuthorizerConfiguration',
    val: {
      CustomJWTAuthorizer: {
        DiscoveryUrl: 'https://idp.invalid/.well-known/openid-configuration',
        AllowedClients: ['probe'],
      },
    },
    base: {
      AuthorizerType: 'CUSTOM_JWT',
      Name: 'gateway',
      ProtocolType: 'MCP',
      RoleArn: 'gateway-role',
    },
    cause:
      'CloudFormation requires the JWT configuration for CUSTOM_JWT, while Cloud Control can keep the previous authorizer settings',
    next: 'keep AuthorizerConfiguration declared with the intended JWT settings',
  },
  {
    type: 'AWS::EKS::Cluster',
    key: 'AccessConfig',
    val: {
      AuthenticationMode: 'API',
    },
    base: {
      Name: 'probe',
      RoleArn: 'cluster-role',
      ResourcesVpcConfig: {
        SubnetIds: ['subnet-a', 'subnet-b'],
      },
    },
    cause:
      'CloudFormation requires the existing access configuration, while Cloud Control can silently keep it',
    next: 'keep AccessConfig declared with the intended authentication mode',
  },
  {
    type: 'AWS::EKS::Addon',
    key: 'PodIdentityAssociations',
    val: [
      {
        RoleArn: 'pod-role',
        ServiceAccount: 'aws-node',
      },
    ],
    base: {
      ClusterName: 'probe',
      AddonName: 'vpc-cni',
    },
    cause:
      'CloudFormation removes the pod identity association, while Cloud Control can leave the service account associated with its IAM role',
    next: 'keep PodIdentityAssociations declared and specify the intended associations',
  },
  {
    type: 'AWS::ECS::Service',
    key: 'VolumeConfigurations',
    val: [
      {
        Name: 'probe',
        ManagedEBSVolume: {
          RoleArn: 'volume-role',
          SizeInGiB: 1,
          VolumeType: 'gp3',
        },
      },
    ],
    base: {
      DesiredCount: 0,
      TaskDefinition: 'task',
    },
    cause:
      'CloudFormation requires the volume configuration while the task definition still uses it, but Cloud Control can keep the previous volume settings',
    next: 'keep VolumeConfigurations until the task definition no longer requires a volume at launch',
  },
  {
    type: 'AWS::BedrockAgentCore::Memory',
    key: 'MemoryStrategies',
    val: [
      {
        SummaryMemoryStrategy: {
          Name: 'ProbeSummary',
        },
      },
    ],
    base: {
      Name: 'Example',
      EventExpiryDuration: 3,
    },
    cause: 'CloudFormation removed the memory strategy, while Cloud Control left it active',
    next: 'keep MemoryStrategies declared with the intended strategies',
  },
  {
    type: 'AWS::BedrockAgentCore::Policy',
    key: 'ValidationMode',
    val: 'IGNORE_ALL_FINDINGS',
    base: {
      Name: 'Example',
      PolicyEngineId: 'Example-abcdefghij',
      Definition: {
        Cedar: {
          Statement: 'forbid(principal, action, resource is AgentCore::Gateway);',
        },
      },
    },
    cause:
      'CloudFormation revalidated the policy and rejected the unrestricted denial, while Cloud Control left the policy active',
    next: 'keep ValidationMode explicit and review policy findings before changing it',
  },
  {
    type: 'AWS::BedrockAgentCore::ApiKeyCredentialProvider',
    key: 'ApiKey',
    val: 'example',
    base: {
      Name: 'Example',
      ApiKeySecretSource: 'MANAGED',
    },
    cause: 'both paths required the API key for a managed secret',
    next: 'keep ApiKey declared for the managed secret',
  },
  {
    type: 'AWS::BedrockAgentCore::ApiKeyCredentialProvider',
    key: 'ApiKeySecretConfig',
    val: {
      SecretId: 'example',
      JsonKey: 'marker',
    },
    base: {
      Name: 'Example',
      ApiKeySecretSource: 'EXTERNAL',
    },
    cause: 'both paths required the secret configuration for an external secret',
    next: 'keep ApiKeySecretConfig declared for the external secret',
  },
  {
    type: 'AWS::BedrockAgentCore::ApiKeyCredentialProvider',
    key: 'ApiKeySecretSource',
    val: 'MANAGED',
    base: {
      Name: 'Example',
      ApiKey: 'example',
    },
    cause:
      'both paths kept the managed secret, but that does not establish what happens to an external secret',
    next: 'keep ApiKeySecretSource explicit to select the intended secret source',
  },
  {
    type: 'AWS::BedrockAgentCore::OAuth2CredentialProvider',
    key: 'Oauth2ProviderConfigInput',
    val: {
      GithubOauth2ProviderConfig: {
        ClientId: 'example',
        ClientSecret: 'placeholder',
      },
    },
    base: {
      Name: 'Example',
      CredentialProviderVendor: 'GithubOauth2',
    },
    cause:
      'both paths kept the provider and the same secret reference, but the read does not establish which credentials would be used',
    next: 'keep Oauth2ProviderConfigInput declared with the intended provider settings',
  },
];
const restored = {
  DBInstanceClass: 'db.t4g.micro',
  DBSubnetGroupName: 'group',
  VPCSecurityGroups: ['sg-test'],
  PubliclyAccessible: false,
  BackupRetentionPeriod: 0,
  DeleteAutomatedBackups: true,
  DeletionProtection: false,
};
export const acceptedInputs = [
  {
    type: 'AWS::OpenSearchService::Domain',
    key: 'AcceptedWarnings',
    val: ['CDKD_INERT_PROBE'],
    base: {
      DomainName: 'example',
      EncryptionAtRestOptions: {
        Enabled: true,
      },
      NodeToNodeEncryptionOptions: {
        Enabled: true,
      },
      DomainEndpointOptions: {
        EnforceHTTPS: true,
        TLSSecurityPolicy: 'Policy-Min-TLS-1-2-2019-07',
      },
      EBSOptions: {
        EBSEnabled: true,
        VolumeSize: 10,
        VolumeType: 'gp3',
      },
      EngineVersion: 'OpenSearch_2.19',
      ClusterConfig: {
        InstanceCount: 1,
        InstanceType: 't3.small.search',
        MultiAZWithStandbyEnabled: false,
      },
      AdvancedSecurityOptions: {
        Enabled: true,
        InternalUserDatabaseEnabled: false,
        MasterUserOptions: {
          MasterUserARN: 'arn:role',
        },
      },
    },
  },
  {
    type: 'AWS::RDS::DBInstance',
    key: 'SourceDBInstanceAutomatedBackupsArn',
    val: 'arn:aws:rds:us-east-1:example:auto-backup:ab-source',
    base: restored,
    previousBase: { ...restored, RestoreTime: '2026-12-15T01:00:00Z' },
  },
  {
    type: 'AWS::RDS::DBInstance',
    key: 'RestoreTime',
    val: '2026-12-15T01:00:00Z',
    base: restored,
    previousBase: {
      ...restored,
      SourceDBInstanceAutomatedBackupsArn: 'arn:aws:rds:us-east-1:example:auto-backup:ab-source',
    },
  },
  {
    type: 'AWS::RDS::DBInstance',
    key: 'UseDefaultProcessorFeatures',
    val: true,
    base: {
      DBInstanceClass: 'db.m7i.xlarge',
      DBSubnetGroupName: 'group',
      VPCSecurityGroups: ['sg-test'],
      PubliclyAccessible: false,
      BackupRetentionPeriod: 0,
      DeleteAutomatedBackups: true,
      DeletionProtection: false,
      Engine: 'sqlserver-web',
      LicenseModel: 'license-included',
      MasterUsername: 'testadmin',
      ManageMasterUserPassword: true,
      AllocatedStorage: '20',
      StorageEncrypted: true,
      StorageType: 'gp2',
    },
  },
  {
    type: 'AWS::RDS::DBInstance',
    key: 'SourceDbiResourceId',
    val: 'db-source',
    previousBase: { ...restored, UseLatestRestorableTime: true },
    base: restored,
  },
  {
    type: 'AWS::RDS::DBInstance',
    key: 'UseLatestRestorableTime',
    val: true,
    previousBase: { ...restored, SourceDbiResourceId: 'db-source' },
    base: restored,
  },
  {
    type: 'AWS::Lambda::Function',
    key: 'PublishToLatestPublished',
    val: true,
    base: {
      Role: 'role',
      Runtime: 'python3.13',
      Architectures: ['arm64'],
      Handler: 'index.handler',
      Code: {
        ZipFile: 'def handler(event, context):\n    return {}\n',
      },
      CapacityProviderConfig: {
        LambdaManagedInstancesCapacityProviderConfig: {
          CapacityProviderArn: 'arn:provider',
        },
      },
      FunctionScalingConfig: {
        MinExecutionEnvironments: 1,
        MaxExecutionEnvironments: 2,
      },
    },
  },
  {
    type: 'AWS::RDS::DBInstance',
    key: 'DBSnapshotIdentifier',
    val: 'snapshot',
    base: {
      DBInstanceClass: 'db.t4g.micro',
      DBSubnetGroupName: 'group',
      VPCSecurityGroups: ['sg-test'],
      PubliclyAccessible: false,
      BackupRetentionPeriod: 0,
      DeleteAutomatedBackups: true,
      DeletionProtection: false,
    },
  },
  {
    type: 'AWS::RDS::DBInstance',
    key: 'ApplyImmediately',
    val: true,
    base: {
      DBInstanceClass: 'db.t3.micro',
      Engine: 'postgres',
      AllocatedStorage: '20',
      ManageMasterUserPassword: true,
      MasterUsername: 'testadmin',
      PubliclyAccessible: false,
    },
  },
  {
    type: 'AWS::RDS::DBInstance',
    key: 'CertificateRotationRestart',
    val: false,
    base: {
      DBInstanceClass: 'db.t4g.micro',
      Engine: 'postgres',
      AllocatedStorage: '20',
      ManageMasterUserPassword: true,
      MasterUsername: 'testadmin',
      PubliclyAccessible: false,
    },
  },
  {
    type: 'AWS::RDS::DBInstance',
    key: 'MasterUserAuthenticationType',
    val: 'password',
    base: {
      DBInstanceClass: 'db.t4g.micro',
      Engine: 'postgres',
      AllocatedStorage: '20',
      ManageMasterUserPassword: true,
      MasterUsername: 'testadmin',
      PubliclyAccessible: false,
    },
  },
  {
    type: 'AWS::RDS::DBCluster',
    key: 'MasterUserAuthenticationType',
    val: 'password',
    base: {
      Engine: 'aurora-postgresql',
      ManageMasterUserPassword: true,
      MasterUsername: 'testadmin',
    },
  },
  {
    type: 'AWS::DocDB::DBInstance',
    key: 'CertificateRotationRestart',
    val: false,
    base: {
      DBClusterIdentifier: 'probe',
      DBInstanceClass: 'db.t3.medium',
    },
  },
  {
    type: 'AWS::RDS::DBCluster',
    key: 'MasterUserPassword',
    val: '{{resolve:secretsmanager:example:SecretString}}',
    previousBase: { Engine: 'aurora-postgresql', MasterUsername: 'testadmin' },
    base: {
      Engine: 'aurora-postgresql',
      MasterUsername: 'testadmin',
      ManageMasterUserPassword: true,
    },
  },
  {
    type: 'AWS::AutoScaling::AutoScalingGroup',
    key: 'SkipZonalShiftValidation',
    val: false,
    base: {
      MinSize: '0',
      MaxSize: '1',
      DesiredCapacity: '0',
      LaunchTemplate: {
        LaunchTemplateId: 'lt-probe',
        Version: '1',
      },
      VPCZoneIdentifier: ['subnet-a'],
    },
  },
  {
    type: 'AWS::EKS::Cluster',
    key: 'Force',
    val: true,
    base: {
      Name: 'probe',
      RoleArn: 'cluster-role',
      ResourcesVpcConfig: {
        SubnetIds: ['subnet-a', 'subnet-b'],
      },
    },
  },
  {
    type: 'AWS::EKS::Cluster',
    key: 'RollbackConfig',
    val: {
      TimeoutMinutes: 180,
    },
    base: {
      Name: 'probe',
      RoleArn: 'cluster-role',
      ResourcesVpcConfig: {
        SubnetIds: ['subnet-a', 'subnet-b'],
      },
    },
  },
  {
    type: 'AWS::EKS::Cluster',
    key: 'ActiveCertificateAuthorityId',
    val: 'current-ca',
    base: {
      Name: 'probe',
      RoleArn: 'cluster-role',
      ResourcesVpcConfig: {
        SubnetIds: ['subnet-a', 'subnet-b'],
      },
    },
  },
  {
    type: 'AWS::EKS::Nodegroup',
    key: 'ForceUpdateEnabled',
    val: true,
    base: {
      ClusterName: 'probe',
      NodeRole: 'node-role',
      Subnets: ['subnet-a', 'subnet-b'],
    },
  },
  {
    type: 'AWS::EKS::Addon',
    key: 'ResolveConflicts',
    val: 'OVERWRITE',
    base: {
      ClusterName: 'probe',
      AddonName: 'vpc-cni',
    },
  },
  {
    type: 'AWS::ECS::Service',
    key: 'GatewayConnectors',
    val: [
      {
        PortName: 'probe',
        Filters: {
          AccessTypes: ['PRIVATE'],
        },
      },
    ],
    base: {
      DesiredCount: 0,
      TaskDefinition: 'task',
    },
  },
  {
    type: 'AWS::Route53::RecordSet',
    key: 'Comment',
    val: 'Creation comment',
    base: {
      HostedZoneId: 'ZEXAMPLE',
      Name: 'example.invalid.',
      Type: 'A',
      ResourceRecords: ['192.0.2.1'],
      TTL: '60',
    },
  },
  {
    type: 'AWS::CodeCommit::Repository',
    key: 'Code',
    val: {
      BranchName: 'main',
      S3: {
        Bucket: 'example',
        Key: 'seed.zip',
      },
    },
    base: {
      RepositoryName: 'example',
    },
  },
  {
    type: 'AWS::ElasticLoadBalancingV2::TrustStore',
    key: 'CaCertificatesBundleS3ObjectVersion',
    val: 'old',
    base: {
      Name: 'example',
      CaCertificatesBundleS3Bucket: 'example',
      CaCertificatesBundleS3Key: 'false',
    },
  },
];
