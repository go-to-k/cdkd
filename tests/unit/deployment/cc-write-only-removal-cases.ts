// #8310. Each input is removed from a record on the Cloud Control route.
import { acceptedInputs, rejectedInputs } from './cc-write-only-removal-inputs.js';

interface RemovalCase {
  type: string;
  key: string;
  val: unknown;
  base: Record<string, unknown>;
  // For swaps or bundles, the other fields in the original record.
  previousBase?: Record<string, unknown>;
}

export const refused: (RemovalCase & { cause: string; next: string })[] = [
  ...rejectedInputs,
  {
    type: 'AWS::Synthetics::Canary',
    key: 'VisualReference',
    val: {
      BaseCanaryRunId: 'nextrun'
    },
    base: {
      Name: 'example',
      RuntimeVersion: 'syn-nodejs-puppeteer-10.0',
      Code: {
        Handler: 'index.handler',
        Script: 'exports.handler = async () => { return 1; };\n'
      },
      ArtifactS3Location: 's3://example/canary',
      ExecutionRoleArn: 'role',
      Schedule: {
        Expression: 'rate(1 hour)'
      },
      StartCanaryAfterCreation: false,
      ProvisionedResourceCleanup: 'AUTOMATIC',
      Tags: [
        {
          Key: 'Probe',
          Value: 'canary'
        }
      ]
    },
    cause: 'neither path exposed a stored baseline for the next run, so removing VisualReference cannot be verified',
    next: 'keep VisualReference declared with the intended baseline'
  },
  {
    type: 'AWS::Synthetics::Canary',
    key: 'VisualReferences',
    val: [
      {
        BaseCanaryRunId: 'nextrun',
        BrowserType: 'CHROME'
      }
    ],
    base: {
      Name: 'example',
      RuntimeVersion: 'syn-nodejs-puppeteer-16.1',
      Code: {
        Handler: 'index.handler',
        Script: 'exports.handler = async () => { return 1; };\n'
      },
      ArtifactS3Location: 's3://example/canary',
      ExecutionRoleArn: 'role',
      Schedule: {
        Expression: 'rate(1 hour)'
      },
      StartCanaryAfterCreation: false,
      ProvisionedResourceCleanup: 'AUTOMATIC',
      Tags: [
        {
          Key: 'Probe',
          Value: 'canary'
        }
      ]
    },
    cause: 'neither path exposed a stored baseline for the next run, so removing VisualReferences cannot be verified',
    next: 'keep VisualReferences declared with the intended baseline'
  },
  {
    type: 'AWS::Synthetics::Canary',
    key: 'Replicas',
    val: [
      {
        Location: 'us-west-2'
      }
    ],
    base: {
      Name: 'example',
      RuntimeVersion: 'syn-nodejs-puppeteer-19.1',
      Code: {
        Handler: 'index.handler',
        Script: 'exports.handler = async () => { return 1; };\n'
      },
      ArtifactS3Location: 's3://example/canary',
      ExecutionRoleArn: 'role',
      Schedule: {
        Expression: 'rate(1 hour)'
      },
      StartCanaryAfterCreation: false,
      ProvisionedResourceCleanup: 'AUTOMATIC',
      Tags: [
        {
          Key: 'Probe',
          Value: 'canary'
        }
      ]
    },
    cause: 'CloudFormation removed the replica, while Cloud Control left it active in the other Region',
    next: 'keep Replicas declared with the intended locations'
  },
  {
    type: 'AWS::Synthetics::Canary',
    key: 'DeleteLambdaResourcesOnCanaryDeletion',
    val: true,
    base: {
      Name: 'example',
      RuntimeVersion: 'syn-nodejs-puppeteer-16.1',
      Code: {
        Handler: 'index.handler',
        Script: 'exports.handler = async () => {};\n'
      },
      ArtifactS3Location: 's3://example/canary',
      ExecutionRoleArn: 'role',
      Schedule: {
        Expression: 'rate(1 hour)'
      },
      StartCanaryAfterCreation: false,
      Tags: [
        {
          Key: 'Probe',
          Value: 'canary'
        }
      ]
    },
    cause: 'both paths kept automatic Lambda cleanup when the flag was true, but that does not establish what happens when it was false',
    next: 'keep DeleteLambdaResourcesOnCanaryDeletion explicit to preserve the intended cleanup behavior'
  },
  {
    type: 'AWS::Synthetics::Canary',
    key: 'DryRunAndUpdate',
    val: true,
    base: {
      Name: 'example',
      RuntimeVersion: 'syn-nodejs-puppeteer-16.1',
      Code: {
        Handler: 'index.handler',
        Script: 'exports.handler = async () => {};\n'
      },
      ArtifactS3Location: 's3://example/canary',
      ExecutionRoleArn: 'role',
      Schedule: {
        Expression: 'rate(1 hour)'
      },
      StartCanaryAfterCreation: false,
      ProvisionedResourceCleanup: 'AUTOMATIC',
      Tags: [
        {
          Key: 'Probe',
          Value: 'canary'
        }
      ]
    },
    cause: 'both canaries stayed ready, but that does not verify whether an update ran a dry run',
    next: 'set DryRunAndUpdate explicitly to choose whether to test the update first'
  },
  {
    type: 'AWS::Synthetics::Canary',
    key: 'ResourcesToReplicateTags',
    val: [
      'lambda-function'
    ],
    base: {
      Name: 'example',
      RuntimeVersion: 'syn-nodejs-puppeteer-16.1',
      Code: {
        Handler: 'index.handler',
        Script: 'exports.handler = async () => {};\n'
      },
      ArtifactS3Location: 's3://example/canary',
      ExecutionRoleArn: 'role',
      Schedule: {
        Expression: 'rate(1 hour)'
      },
      StartCanaryAfterCreation: false,
      ProvisionedResourceCleanup: 'AUTOMATIC',
      Tags: [
        {
          Key: 'Probe',
          Value: 'canary'
        }
      ]
    },
    cause: 'the tags stayed on the canary, but the service read did not show whether later changes would reach the Lambda function',
    next: 'keep ResourcesToReplicateTags declared to specify which resources receive tag changes'
  },
  {
    type: 'AWS::EC2::Instance',
    key: 'BlockDeviceMappings',
    val: [
      {
        DeviceName: '/dev/xvda',
        Ebs: {
          DeleteOnTermination: true,
          VolumeSize: 10,
          VolumeType: 'gp3',
          Encrypted: true
        }
      }
    ],
    base: {
      ImageId: 'ami-example',
      InstanceType: 't3.micro'
    },
    cause: 'removing BlockDeviceMappings requires replacing the instance and its root volume',
    next: 'keep BlockDeviceMappings explicit or preview replacement using the diff command with --replace-resource R for a top-level instance'
  },
  {
    type: 'AWS::EC2::VPCEndpointService',
    key: 'ContributorInsightsEnabled',
    val: false,
    base: {
      NetworkLoadBalancerArns: [
        'arn'
      ],
      AcceptanceRequired: true
    },
    cause: 'the endpoint service remained available on both paths, but the service read did not report whether Contributor Insights was enabled',
    next: 'keep ContributorInsightsEnabled explicitly set to the intended value'
  },
  {
    type: 'AWS::ElasticLoadBalancingV2::LoadBalancer',
    key: 'EnableCapacityReservationProvisionStabilize',
    val: true,
    base: {
      Type: 'network',
      Scheme: 'internal',
      Subnets: [
        'subnet'
      ]
    },
    cause: 'the load balancer stayed active on both paths, but the read does not show whether future capacity reservations will wait for stabilization',
    next: 'keep EnableCapacityReservationProvisionStabilize explicit to control when the update completes'
  },
  {
    type: 'AWS::ElasticLoadBalancingV2::Listener',
    key: 'DefaultActions',
    val: [
      {
        Type: 'forward',
        TargetGroupArn: 'group'
      }
    ],
    base: {
      LoadBalancerArn: 'lb',
      Port: 9001,
      Protocol: 'TCP'
    },
    cause: 'both paths left the forwarding action active and lost the dependency that keeps the target group until the listener is gone',
    next: 'keep DefaultActions declared with the intended target group'
  },
  {
    type: 'AWS::S3::Bucket',
    key: 'ReplicationConfiguration',
    val: {
      Role: 'role',
      Rules: [
        {
          Id: 'Probe',
          Prefix: 'unused/',
          Status: 'Disabled',
          Destination: {
            Bucket: 'copy'
          }
        }
      ]
    },
    base: {
      VersioningConfiguration: {
        Status: 'Enabled'
      }
    },
    cause: 'CloudFormation removed the replication configuration, while Cloud Control kept the rule',
    next: 'keep ReplicationConfiguration declared and set each unwanted rule to Disabled'
  },
  {
    type: 'AWS::SecretsManager::Secret',
    key: 'GenerateSecretString',
    val: {
      PasswordLength: 16
    },
    base: {
      Description: '$run'
    },
    cause: 'both update paths kept the previous secret version after the generator was removed',
    next: 'keep GenerateSecretString declared or use SecretString to set a new value'
  },
  {
    type: 'AWS::SecretsManager::Secret',
    key: 'SecretString',
    val: 'synthetic-test-only',
    base: {
      Description: '$run'
    },
    cause: 'both update paths kept the previous secret version after the value was omitted',
    next: 'keep SecretString declared or use GenerateSecretString to generate a new value'
  },
  {
    type: 'AWS::SecretsManager::ResourcePolicy',
    key: 'BlockPublicPolicy',
    val: true,
    base: {
      SecretId: 'sample',
      ResourcePolicy: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Deny',
            Principal: '*',
            Action: 'secretsmanager:RestoreSecret',
            Resource: '*'
          }
        ]
      }
    },
    cause: 'the policy stayed in effect and the policy read does not report whether later edits will reject public access',
    next: 'keep BlockPublicPolicy set to true when updating the policy'
  },
  {
    type: 'AWS::Logs::DeliveryDestination',
    key: 'DeliveryDestinationPolicy',
    val: {
      DeliveryDestinationName: 'example',
      DeliveryDestinationPolicy: {
        Version: '2012-10-17',
        Statement: []
      }
    },
    base: {
      Name: 'example',
      DestinationResourceArn: 'example'
    },
    cause: 'CloudFormation removed the destination policy, while Cloud Control kept the existing permissions',
    next: 'declare the intended DeliveryDestinationPolicy explicitly'
  },
  {
    type: 'AWS::Glue::Table',
    key: 'OpenTableFormatInput',
    val: {
      IcebergInput: {
        MetadataOperation: 'CREATE',
        Version: '2'
      }
    },
    base: {
      CatalogId: 'catalog',
      DatabaseName: 'example',
      TableInput: {
        Name: 'example',
        TableType: 'EXTERNAL_TABLE',
        StorageDescriptor: {
          Columns: [
            {
              Name: 'quantity',
              Type: 'int'
            }
          ],
          Location: 's3://example/table/'
        }
      }
    },
    cause: 'both update paths removed the Iceberg metadata reference from the table',
    next: 'keep OpenTableFormatInput declared to preserve the Iceberg table'
  },
  {
    type: 'AWS::ECS::TaskDefinition',
    key: 'TrustedExecutionConfiguration',
    val: {
      IsolationMode: 'ISOLATED_SANDBOX'
    },
    base: {
      RequiresCompatibilities: [
        'MANAGED_INSTANCES'
      ],
      NetworkMode: 'awsvpc',
      Memory: '512',
      ContainerDefinitions: [
        {
          Name: 'app',
          Image: 'example.invalid/none',
          Memory: 64,
          Essential: true
        }
      ]
    },
    cause: 'the active task definition kept the same isolation mode and revision on both paths',
    next: 'keep TrustedExecutionConfiguration declared or register a new revision with the intended isolation mode'
  },
  {
    type: 'AWS::ApplicationAutoScaling::ScalableTarget',
    key: 'RoleARN',
    val: 'example',
    base: {
      ServiceNamespace: 'dynamodb',
      ScalableDimension: 'dynamodb:table:ReadCapacityUnits',
      ResourceId: 'table/example',
      MinCapacity: 1,
      MaxCapacity: 2
    },
    cause: 'the target used its service-linked role on both paths, so this update cannot verify removal of a custom role',
    next: 'keep RoleARN declared with the intended role'
  },
  {
    type: 'AWS::KinesisFirehose::DeliveryStream',
    key: 'S3DestinationConfiguration',
    val: {
      BucketARN: 'example',
      RoleARN: 'example'
    },
    base: {
      DeliveryStreamType: 'DirectPut'
    },
    cause: 'CloudFormation rejected removal of the only destination, while Cloud Control left the stream delivering to S3',
    next: 'keep S3DestinationConfiguration declared with the intended bucket and role, or declare ExtendedS3DestinationConfiguration in its place'
  },
  {
    type: 'AWS::KinesisFirehose::DeliveryStream',
    key: 'ExtendedS3DestinationConfiguration',
    val: {
      BucketARN: 'example',
      RoleARN: 'example'
    },
    base: {
      DeliveryStreamType: 'DirectPut'
    },
    cause: 'CloudFormation rejected removal of the only destination, while Cloud Control left the stream delivering to S3',
    next: 'keep ExtendedS3DestinationConfiguration declared with the intended bucket and role, or declare S3DestinationConfiguration in its place'
  },
  {
    type: 'AWS::Batch::ComputeEnvironment',
    key: 'ReplaceComputeEnvironment',
    val: false,
    base: {
      Type: 'MANAGED',
      State: 'ENABLED',
      ComputeResources: {
        Type: 'FARGATE',
        MaxvCpus: 1,
        Subnets: [
          'subnet-example'
        ],
        SecurityGroupIds: [
          'sg-example'
        ]
      }
    },
    cause: 'the environment stayed in place, but its read does not show whether a later change will replace it',
    next: 'keep ReplaceComputeEnvironment explicit to control replacement'
  },
  {
    type: 'AWS::Batch::ComputeEnvironment',
    key: 'UpdatePolicy',
    val: {
      TerminateJobsOnUpdate: false,
      JobExecutionTimeoutMinutes: 15
    },
    base: {
      Type: 'MANAGED',
      State: 'ENABLED',
      ComputeResources: {
        Type: 'FARGATE',
        MaxvCpus: 1,
        Subnets: [
          'subnet-example'
        ],
        SecurityGroupIds: [
          'sg-example'
        ]
      }
    },
    cause: 'neither read showed the update policy, so omitting it cannot confirm how running jobs will be treated',
    next: 'keep UpdatePolicy declared with the intended job termination settings'
  },
  {
    type: 'AWS::AppConfig::Extension',
    key: 'LatestVersionNumber',
    val: 0,
    base: {
      Name: 'example',
      Actions: {
        ON_DEPLOYMENT_COMPLETE: [
          {
            Name: 'Action',
            Uri: 'topic',
            RoleArn: 'role'
          }
        ]
      }
    },
    cause: 'both paths kept the current version, but the read cannot confirm a version check on the next update',
    next: 'specify the current LatestVersionNumber when creating another version'
  },
  {
    type: 'AWS::KinesisFirehose::DeliveryStream',
    key: 'RedshiftDestinationConfiguration',
    val: {
      ClusterJDBCURL: 'jdbc:redshift://cluster.example.invalid:5439/example',
      CopyCommand: {
        DataTableName: 'example'
      },
      RoleARN: 'example',
      S3Configuration: {
        BucketARN: 'example',
        RoleARN: 'example'
      }
    },
    base: {
      DeliveryStreamType: 'DirectPut'
    },
    cause: 'CloudFormation rejected removal of the only destination, while Cloud Control kept the stream and its previous destination',
    next: 'keep RedshiftDestinationConfiguration declared with the intended settings'
  },
  {
    type: 'AWS::KinesisFirehose::DeliveryStream',
    key: 'HttpEndpointDestinationConfiguration',
    val: {
      EndpointConfiguration: {
        Url: 'https://example.invalid'
      },
      RoleARN: 'example',
      S3Configuration: {
        BucketARN: 'example',
        RoleARN: 'example'
      }
    },
    base: {
      DeliveryStreamType: 'DirectPut'
    },
    cause: 'CloudFormation rejected removal of the only destination, while Cloud Control kept the stream and its previous destination',
    next: 'keep HttpEndpointDestinationConfiguration declared with the intended settings'
  },
  {
    type: 'AWS::KinesisFirehose::DeliveryStream',
    key: 'SplunkDestinationConfiguration',
    val: {
      HECEndpoint: 'https://example.invalid',
      HECEndpointType: 'Raw',
      S3Configuration: {
        BucketARN: 'example',
        RoleARN: 'example'
      }
    },
    base: {
      DeliveryStreamType: 'DirectPut'
    },
    cause: 'CloudFormation rejected removal of the only destination, while Cloud Control kept the stream and its previous destination',
    next: 'keep SplunkDestinationConfiguration declared with the intended settings'
  },
  {
    type: 'AWS::KinesisFirehose::DeliveryStream',
    key: 'IcebergDestinationConfiguration',
    val: {
      CatalogConfiguration: {
        CatalogArn: 'example'
      },
      DestinationTableConfigurationList: [
        {
          DestinationDatabaseName: 'db',
          DestinationTableName: 'events'
        }
      ],
      RoleARN: 'example',
      S3Configuration: {
        BucketARN: 'example',
        RoleARN: 'example'
      }
    },
    base: {
      DeliveryStreamType: 'DirectPut'
    },
    cause: 'removing the Iceberg catalog requires replacement, and both CloudFormation and cdkd rejected a stream with no destination',
    next: 'keep IcebergDestinationConfiguration declared with the intended settings'
  },
  {
    type: 'AWS::Batch::JobDefinition',
    key: 'ResourceRetentionPolicy',
    val: {
      SkipDeregisterOnUpdate: false
    },
    base: {
      JobDefinitionName: 'batchjob',
      Type: 'container',
      ContainerProperties: {
        Image: 'public.ecr.aws/amazonlinux/amazonlinux:2023',
        Vcpus: 1,
        Memory: 128
      }
    },
    cause: 'CloudFormation registered a new revision, while Cloud Control kept the active revision',
    next: 'keep ResourceRetentionPolicy declared and specify SkipDeregisterOnUpdate explicitly'
  },
  {
    type: 'AWS::KMS::Key',
    key: 'RotationPeriodInDays',
    val: 90,
    base: {
      EnableKeyRotation: true
    },
    cause: 'CloudFormation reset the rotation period to 365 days, while Cloud Control kept the previous period',
    next: 'set RotationPeriodInDays to the intended number of days'
  },
  {
    type: 'AWS::KMS::Key',
    key: 'BypassPolicyLockoutSafetyCheck',
    val: false,
    base: {
      EnableKeyRotation: true
    },
    cause: 'removing false left key rotation unchanged, but the key read cannot confirm the effect on later policy updates',
    next: 'keep BypassPolicyLockoutSafetyCheck explicitly false to retain the safety check'
  },
  {
    type: 'AWS::DynamoDB::GlobalTable',
    key: 'GlobalSecondaryIndexes',
    val: [
      {
        IndexName: 'mirror',
        KeySchema: [
          {
            AttributeName: 'pk',
            KeyType: 'HASH'
          }
        ],
        Projection: {
          ProjectionType: 'KEYS_ONLY'
        }
      }
    ],
    base: {
      AttributeDefinitions: [
        {
          AttributeName: 'pk',
          AttributeType: 'S'
        }
      ],
      KeySchema: [
        {
          AttributeName: 'pk',
          KeyType: 'HASH'
        }
      ],
      Replicas: [
        {
          Region: 'us-east-1'
        },
        {
          Region: 'us-east-2'
        }
      ],
      BillingMode: 'PAY_PER_REQUEST',
      MultiRegionConsistency: 'EVENTUAL',
      TableName: 'example',
      StreamSpecification: {
        StreamViewType: 'NEW_AND_OLD_IMAGES'
      }
    },
    cause: 'CloudFormation removed the indexes from both regions, while Cloud Control kept them',
    next: 'keep GlobalSecondaryIndexes declared and remove only the entries you intend to delete'
  },
  {
    type: 'AWS::DynamoDB::GlobalTable',
    key: 'WriteProvisionedThroughputSettings',
    val: {
      WriteCapacityAutoScalingSettings: {
        MinCapacity: 1,
        MaxCapacity: 3,
        TargetTrackingScalingPolicyConfiguration: {
          TargetValue: 70
        }
      }
    },
    base: {
      AttributeDefinitions: [
        {
          AttributeName: 'pk',
          AttributeType: 'S'
        }
      ],
      KeySchema: [
        {
          AttributeName: 'pk',
          KeyType: 'HASH'
        }
      ],
      Replicas: [
        {
          Region: 'us-east-1',
          ReadProvisionedThroughputSettings: {
            ReadCapacityUnits: 1
          }
        },
        {
          Region: 'us-east-2',
          ReadProvisionedThroughputSettings: {
            ReadCapacityUnits: 1
          }
        }
      ],
      BillingMode: 'PROVISIONED',
      MultiRegionConsistency: 'EVENTUAL',
      TableName: 'example',
      StreamSpecification: {
        StreamViewType: 'NEW_AND_OLD_IMAGES'
      }
    },
    cause: 'CloudFormation requires write auto scaling for provisioned capacity, while Cloud Control can keep the old scaling targets and drop the setting from state',
    next: 'keep WriteProvisionedThroughputSettings while provisioned. cdkd cannot use Cloud Control for a switch to on-demand billing that requires dropping this setting'
  }
];

export const allowed: RemovalCase[] = [
  ...acceptedInputs,
  {
    type: 'AWS::SES::ReceiptRule',
    key: 'After',
    val: 'First',
    base: { RuleSetName: 'rules', Rule: { Name: 'second', Enabled: false } }
  },
  {
    type: 'AWS::EC2::Instance',
    key: 'PropagateTagsToVolumeOnCreation',
    val: true,
    base: {
      ImageId: 'ami-example',
      InstanceType: 't3.micro',
      Tags: [
        {
          Key: 'Name',
          Value: 'example'
        }
      ]
    }
  },
  {
    type: 'AWS::EC2::Volume',
    key: 'MultiAvailabilityZoneConfiguration',
    val: {
      ConfigurationType: 'multi-az-1',
      StandbyAvailabilityZones: [
        {
          AvailabilityZone: 'us-east-1b'
        }
      ]
    },
    base: {
      AvailabilityZone: 'us-east-1a',
      VolumeType: 'gp3',
      Size: 2,
      Encrypted: true
    }
  },
  {
    type: 'AWS::CodeStarNotifications::NotificationRule',
    key: 'EventTypeId',
    val: 'codebuild-project-build-state-succeeded',
    base: {
      Name: 'sample',
      Resource: 'build',
      DetailType: 'BASIC',
      Status: 'DISABLED',
      EventTypeIds: [
        'codebuild-project-build-state-failed'
      ],
      Targets: [
        {
          TargetType: 'SNS',
          TargetAddress: 'topic-one'
        }
      ]
    }
  },
  {
    type: 'AWS::CodeStarNotifications::NotificationRule',
    key: 'TargetAddress',
    val: 'topic-two',
    base: {
      Name: 'sample',
      Resource: 'build',
      DetailType: 'BASIC',
      Status: 'DISABLED',
      EventTypeIds: [
        'codebuild-project-build-state-failed'
      ],
      Targets: [
        {
          TargetType: 'SNS',
          TargetAddress: 'topic-one'
        }
      ]
    }
  },
  {
    type: 'AWS::SNS::Subscription',
    key: 'Region',
    val: 'us-east-1',
    base: {
      Protocol: 'sqs',
      TopicArn: 'topic',
      Endpoint: 'queue'
    }
  },
  {
    type: 'AWS::ServiceCatalog::CloudFormationProduct',
    key: 'AcceptLanguage',
    val: 'jp',
    base: {
      Name: 'example',
      Owner: 'cdkd-integ',
      ProvisioningArtifactParameters: [
        {
          Name: 'example',
          Info: {
            LoadTemplateFromURL: 'https://example.invalid/product.json'
          }
        }
      ]
    }
  },
  {
    type: 'AWS::ServiceCatalog::CloudFormationProduct',
    key: 'ReplaceProvisioningArtifacts',
    val: true,
    base: {
      Name: 'example',
      Owner: 'cdkd-integ',
      ProvisioningArtifactParameters: [
        {
          Name: 'example',
          Info: {
            LoadTemplateFromURL: 'https://example.invalid/product.json'
          }
        }
      ]
    }
  },
  {
    type: 'AWS::ServiceCatalog::LaunchNotificationConstraint',
    key: 'AcceptLanguage',
    val: 'jp',
    base: {
      PortfolioId: 'Example',
      ProductId: 'Example',
      NotificationArns: [
        'Example'
      ]
    }
  },
  {
    type: 'AWS::ServiceCatalog::LaunchTemplateConstraint',
    key: 'AcceptLanguage',
    val: 'jp',
    base: {
      PortfolioId: 'Example',
      ProductId: 'Example',
      Rules: '{"CheckParameter":{"Assertions":[{"Assert":{"Fn::Equals":[{"Ref":"Mode"},"probe"]},"AssertDescription":"Choose probe"}]}}'
    }
  },
  {
    type: 'AWS::ServiceCatalog::ResourceUpdateConstraint',
    key: 'AcceptLanguage',
    val: 'jp',
    base: {
      PortfolioId: 'Example',
      ProductId: 'Example',
      TagUpdateOnProvisionedProduct: 'ALLOWED'
    }
  },
  {
    type: 'AWS::ServiceCatalog::LaunchRoleConstraint',
    key: 'AcceptLanguage',
    val: 'jp',
    base: {
      PortfolioId: 'Example',
      ProductId: 'Example',
      RoleArn: 'role'
    }
  },
  {
    type: 'AWS::ServiceCatalog::StackSetConstraint',
    key: 'AcceptLanguage',
    val: 'jp',
    base: {
      PortfolioId: 'Example',
      ProductId: 'Example',
      AdminRole: 'role',
      ExecutionRole: 'Example',
      Description: 'No stacks provisioned',
      RegionList: [
        'us-east-1'
      ],
      AccountList: [
        'Example'
      ],
      StackInstanceControl: 'ALLOWED'
    }
  }
];
