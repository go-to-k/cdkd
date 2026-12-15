// #8310. Each input is removed from a record on the Cloud Control route.
interface RemovalCase {
  type: string;
  key: string;
  val: unknown;
  base: Record<string, unknown>;
}

export const refused: (RemovalCase & { cause: string; next: string })[] = [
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
