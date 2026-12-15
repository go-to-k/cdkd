// #8310. Omit each input on the Cloud Control route.
export const rejectedInputs = [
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
