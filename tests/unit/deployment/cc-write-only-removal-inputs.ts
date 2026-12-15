// #8310. Omit each input on the Cloud Control route.
export const rejectedInputs = [
  {
    'type': 'AWS::EFS::FileSystem',
    'key': 'ReplicationConfiguration',
    'val': {
      'Destinations': [
        {
          'FileSystemId': 'fs-abc',
          'Region': 'us-east-1'
        }
      ]
    },
    'base': {
      'Encrypted': true
    },
    'cause': 'CloudFormation stops replication, while Cloud Control can leave replication enabled',
    'next': 'keep ReplicationConfiguration declared and specify the intended destination'
  },
  {
    'type': 'AWS::BedrockAgentCore::Gateway',
    'key': 'AuthorizerConfiguration',
    'val': {
      'CustomJWTAuthorizer': {
        'DiscoveryUrl': 'https://idp.invalid/.well-known/openid-configuration',
        'AllowedClients': [
          'probe'
        ]
      }
    },
    'base': {
      'AuthorizerType': 'CUSTOM_JWT',
      'Name': 'gateway',
      'ProtocolType': 'MCP',
      'RoleArn': 'gateway-role'
    },
    'cause': 'CloudFormation requires the JWT configuration for CUSTOM_JWT, while Cloud Control can keep the previous authorizer settings',
    'next': 'keep AuthorizerConfiguration declared with the intended JWT settings'
  },
  {
    'type': 'AWS::EKS::Cluster',
    'key': 'AccessConfig',
    'val': {
      'AuthenticationMode': 'API'
    },
    'base': {
      'Name': 'probe',
      'RoleArn': 'cluster-role',
      'ResourcesVpcConfig': {
        'SubnetIds': [
          'subnet-a',
          'subnet-b'
        ]
      }
    },
    'cause': 'CloudFormation requires the existing access configuration, while Cloud Control can silently keep it',
    'next': 'keep AccessConfig declared with the intended authentication mode'
  },
  {
    'type': 'AWS::EKS::Addon',
    'key': 'PodIdentityAssociations',
    'val': [
      {
        'RoleArn': 'pod-role',
        'ServiceAccount': 'aws-node'
      }
    ],
    'base': {
      'ClusterName': 'probe',
      'AddonName': 'vpc-cni'
    },
    'cause': 'CloudFormation removes the pod identity association, while Cloud Control can leave the service account associated with its IAM role',
    'next': 'keep PodIdentityAssociations declared and specify the intended associations'
  },
  {
    'type': 'AWS::ECS::Service',
    'key': 'VolumeConfigurations',
    'val': [
      {
        'Name': 'probe',
        'ManagedEBSVolume': {
          'RoleArn': 'volume-role',
          'SizeInGiB': 1,
          'VolumeType': 'gp3'
        }
      }
    ],
    'base': {
      'DesiredCount': 0,
      'TaskDefinition': 'task'
    },
    'cause': 'CloudFormation requires the volume configuration while the task definition still uses it, but Cloud Control can keep the previous volume settings',
    'next': 'keep VolumeConfigurations until the task definition no longer requires a volume at launch'
  },
  {
    type: 'AWS::BedrockAgentCore::Memory',
    key: 'MemoryStrategies',
    val: [
      {
        SummaryMemoryStrategy: {
          Name: 'ProbeSummary'
        }
      }
    ],
    base: {
      Name: 'Example',
      EventExpiryDuration: 3
    },
    cause: 'CloudFormation removed the memory strategy, while Cloud Control left it active',
    next: 'keep MemoryStrategies declared with the intended strategies'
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
          Statement: 'forbid(principal, action, resource is AgentCore::Gateway);'
        }
      }
    },
    cause: 'CloudFormation revalidated the policy and rejected the unrestricted denial, while Cloud Control left the policy active',
    next: 'keep ValidationMode explicit and review policy findings before changing it'
  },
  {
    type: 'AWS::BedrockAgentCore::ApiKeyCredentialProvider',
    key: 'ApiKey',
    val: 'example',
    base: {
      Name: 'Example',
      ApiKeySecretSource: 'MANAGED'
    },
    cause: 'both paths required the API key for a managed secret',
    next: 'keep ApiKey declared for the managed secret'
  },
  {
    type: 'AWS::BedrockAgentCore::ApiKeyCredentialProvider',
    key: 'ApiKeySecretConfig',
    val: {
      SecretId: 'example',
      JsonKey: 'marker'
    },
    base: {
      Name: 'Example',
      ApiKeySecretSource: 'EXTERNAL'
    },
    cause: 'both paths required the secret configuration for an external secret',
    next: 'keep ApiKeySecretConfig declared for the external secret'
  },
  {
    type: 'AWS::BedrockAgentCore::ApiKeyCredentialProvider',
    key: 'ApiKeySecretSource',
    val: 'MANAGED',
    base: {
      Name: 'Example',
      ApiKey: 'example'
    },
    cause: 'both paths kept the managed secret, but that does not establish what happens to an external secret',
    next: 'keep ApiKeySecretSource explicit to select the intended secret source'
  },
  {
    type: 'AWS::BedrockAgentCore::OAuth2CredentialProvider',
    key: 'Oauth2ProviderConfigInput',
    val: {
      GithubOauth2ProviderConfig: {
        ClientId: 'example',
        ClientSecret: 'placeholder'
      }
    },
    base: {
      Name: 'Example',
      CredentialProviderVendor: 'GithubOauth2'
    },
    cause: 'both paths kept the provider and the same secret reference, but the read does not establish which credentials would be used',
    next: 'keep Oauth2ProviderConfigInput declared with the intended provider settings'
  }
];
export const acceptedInputs = [
  {
    'type': 'AWS::AutoScaling::AutoScalingGroup',
    'key': 'SkipZonalShiftValidation',
    'val': false,
    'base': {
      'MinSize': '0',
      'MaxSize': '1',
      'DesiredCapacity': '0',
      'LaunchTemplate': {
        'LaunchTemplateId': 'lt-probe',
        'Version': '1'
      },
      'VPCZoneIdentifier': [
        'subnet-a'
      ]
    }
  },
  {
    'type': 'AWS::EKS::Cluster',
    'key': 'Force',
    'val': true,
    'base': {
      'Name': 'probe',
      'RoleArn': 'cluster-role',
      'ResourcesVpcConfig': {
        'SubnetIds': [
          'subnet-a',
          'subnet-b'
        ]
      }
    }
  },
  {
    'type': 'AWS::EKS::Cluster',
    'key': 'RollbackConfig',
    'val': {
      'TimeoutMinutes': 180
    },
    'base': {
      'Name': 'probe',
      'RoleArn': 'cluster-role',
      'ResourcesVpcConfig': {
        'SubnetIds': [
          'subnet-a',
          'subnet-b'
        ]
      }
    }
  },
  {
    'type': 'AWS::EKS::Cluster',
    'key': 'ActiveCertificateAuthorityId',
    'val': 'current-ca',
    'base': {
      'Name': 'probe',
      'RoleArn': 'cluster-role',
      'ResourcesVpcConfig': {
        'SubnetIds': [
          'subnet-a',
          'subnet-b'
        ]
      }
    }
  },
  {
    'type': 'AWS::EKS::Nodegroup',
    'key': 'ForceUpdateEnabled',
    'val': true,
    'base': {
      'ClusterName': 'probe',
      'NodeRole': 'node-role',
      'Subnets': [
        'subnet-a',
        'subnet-b'
      ]
    }
  },
  {
    'type': 'AWS::EKS::Addon',
    'key': 'ResolveConflicts',
    'val': 'OVERWRITE',
    'base': {
      'ClusterName': 'probe',
      'AddonName': 'vpc-cni'
    }
  },
  {
    'type': 'AWS::ECS::Service',
    'key': 'GatewayConnectors',
    'val': [
      {
        'PortName': 'probe',
        'Filters': {
          'AccessTypes': [
            'PRIVATE'
          ]
        }
      }
    ],
    'base': {
      'DesiredCount': 0,
      'TaskDefinition': 'task'
    }
  },
  {
    type: 'AWS::Route53::RecordSet',
    key: 'Comment',
    val: 'Creation comment',
    base: {
      HostedZoneId: 'ZEXAMPLE',
      Name: 'example.invalid.',
      Type: 'A',
      ResourceRecords: [
        '192.0.2.1'
      ],
      TTL: '60'
    }
  },
  {
    type: 'AWS::CodeCommit::Repository',
    key: 'Code',
    val: {
      BranchName: 'main',
      S3: {
        Bucket: 'example',
        Key: 'seed.zip'
      }
    },
    base: {
      RepositoryName: 'example'
    }
  },
  {
    type: 'AWS::ElasticLoadBalancingV2::TrustStore',
    key: 'CaCertificatesBundleS3ObjectVersion',
    val: 'old',
    base: {
      Name: 'example',
      CaCertificatesBundleS3Bucket: 'example',
      CaCertificatesBundleS3Key: 'false'
    }
  }
];
