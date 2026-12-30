/** cfn-verdict: cc-write-only-removal-rows-2 (#8310) */
import type { CcWriteOnlyRemovalMeasurement } from './cc-write-only-removals.js';
import { NAT_GATEWAY_ATTACHMENT_TYPES } from './cc-switch-removals.js';

const measurement = { measuredOn: '2026-12-15', evidence: '#8310' } as const;
const NO_OP = { ...measurement, verdict: 'no-op-cfn-parity' } as const;

function refuse(cause: string, nextStep: string): CcWriteOnlyRemovalMeasurement {
  return { ...measurement, verdict: 'refuse', cause, nextStep };
}

// Only allow dropping the entire restore selection, never a partial edit of the restore request.
const DROP_RESTORE = {
  ...NO_OP,
  onlyWhileUndeclared: [
    'SourceDBInstanceIdentifier',
    'SourceDbiResourceId',
    'SourceDBInstanceAutomatedBackupsArn',
    'UseLatestRestorableTime',
    'RestoreTime',
  ],
};
// RDS asks for a password while the explicit auth mode remains declared.
const WITHOUT_AUTH_MODE = { ...NO_OP, onlyWhileUndeclared: ['MasterUserAuthenticationType'] };

export const RDS_INSTANCE_OMISSIONS = {
  ApplyImmediately: WITHOUT_AUTH_MODE,
  CertificateRotationRestart: WITHOUT_AUTH_MODE,
  MasterUserAuthenticationType: NO_OP,
  DBSnapshotIdentifier: NO_OP,
  UseDefaultProcessorFeatures: { ...NO_OP, onlyWhileUndeclared: ['ProcessorFeatures'] },
  SourceDBInstanceIdentifier: refuse(
    'CloudFormation promotes a read replica when the source is removed, while Cloud Control can leave the replica attached to its source',
    'keep SourceDBInstanceIdentifier declared while the instance remains a replica and plan the promotion through RDS'
  ),
  SourceDbiResourceId: DROP_RESTORE,
  SourceDBInstanceAutomatedBackupsArn: DROP_RESTORE,
  RestoreTime: DROP_RESTORE,
  UseLatestRestorableTime: DROP_RESTORE,
  AutomaticBackupReplicationKmsKeyId: refuse(
    'CloudFormation rejects removal of the destination key while an encrypted instance still replicates its backups',
    'keep AutomaticBackupReplicationKmsKeyId declared for the destination region'
  ),
} satisfies Record<string, CcWriteOnlyRemovalMeasurement>;

const DOCDB_8543 = { measuredOn: '2026-12-17', evidence: '#8543' } as const;
const DOCDB_NO_OP = { ...DOCDB_8543, verdict: 'no-op-cfn-parity' } as const;

// Allowed only with NatGatewaySupport: withNatGatewayRulesRemoved then sends the empty list.
// cfn-verdict: cc-write-only-removal-rows-2
const NAT_GATEWAY_RULES = {
  NatGatewayRules: {
    verdict: 'refuse',
    measuredOn: '2026-12-23',
    evidence: '#9041',
    cause:
      'CloudFormation rejects the removal while NatGatewaySupport stays ENABLE, and Cloud Control never reads the rules back',
    nextStep:
      'keep NatGatewayRules declared, or remove NatGatewaySupport in the same deploy to turn the NAT gateway off',
    completesRemovedWith: ['NatGatewaySupport'],
  },
} satisfies Record<string, CcWriteOnlyRemovalMeasurement>;

export const BATCH_2: [string, Readonly<Record<string, CcWriteOnlyRemovalMeasurement>>][] = [
  [
    'AWS::DocDB::DBCluster',
    {
      MasterUserPassword: { ...DOCDB_NO_OP, onlyWhileDeclared: ['ManageMasterUserPassword'] },
      RotateMasterUserPassword: DOCDB_NO_OP,
      RestoreToTime: DOCDB_NO_OP,
      RestoreType: DOCDB_NO_OP,
      UseLatestRestorableTime: DOCDB_NO_OP,
      ManageMasterUserPassword: {
        ...DOCDB_8543,
        verdict: 'refuse',
        cause:
          'CloudFormation keeps the managed password, while Cloud Control refuses every later update of the cluster ("A ManageMasterUserPassword value is required when MasterUserSecretKmsKeyId is specified")',
        nextStep:
          'keep ManageMasterUserPassword declared: AWS keeps the managed password either way',
      },
    },
  ],
  [
    'AWS::OpenSearchService::Domain',
    {
      AdvancedSecurityOptions: refuse(
        'CloudFormation requires a replacement to remove advanced security, while Cloud Control can leave it enabled on the same domain',
        'keep AdvancedSecurityOptions declared or plan a migration to a new domain with the intended settings'
      ),
      AcceptedWarnings: NO_OP,
    },
  ],
  [
    'AWS::Elasticsearch::Domain',
    {
      AdvancedSecurityOptions: refuse(
        'CloudFormation requires a replacement to remove advanced security, while Cloud Control can leave it enabled on the same domain',
        'keep AdvancedSecurityOptions declared or plan a migration to a new domain with the intended settings'
      ),
    },
  ],
  [
    'AWS::RDS::DBCluster',
    {
      MasterUserAuthenticationType: NO_OP,
      DBInstanceParameterGroupName: refuse(
        'both paths kept the cluster, but a cluster read cannot confirm which parameter group applies to each instance during a major version upgrade',
        'keep DBInstanceParameterGroupName declared with the intended instance parameter group for the upgrade'
      ),
      MasterUserPassword: { ...NO_OP, onlyWhileDeclared: ['ManageMasterUserPassword'] },
    },
  ],
  [
    'AWS::CodePipeline::Webhook',
    {
      TargetPipelineVersion: refuse(
        'both paths kept the webhook, but the service does not report which pipeline version the webhook targets',
        'keep TargetPipelineVersion declared with the intended pipeline version'
      ),
    },
  ],
  [
    'AWS::XRay::ResourcePolicy',
    {
      BypassPolicyLockoutCheck: refuse(
        'both paths kept the policy document, but the read does not show whether future updates will check for a lockout',
        'keep BypassPolicyLockoutCheck declared and set it to false to check for lockout'
      ),
    },
  ],
  [
    'AWS::IAM::User',
    {
      LoginProfile: refuse(
        'CloudFormation deletes the login profile, while Cloud Control can leave the console password active',
        'keep LoginProfile declared on Cloud Control. If the SDK supports the user, remove --pin-cc-api, omit LoginProfile and verify the user no longer has console access'
      ),
    },
  ],
  [
    'AWS::DocDB::DBInstance',
    {
      CertificateRotationRestart: NO_OP,
    },
  ],
  [
    'AWS::ECS::Service',
    {
      Monitoring: refuse(
        'CloudFormation clears the service metrics, while Cloud Control can keep the previous sampling interval',
        'set Monitoring.MetricConfigurations explicitly'
      ),
      ServiceConnectConfiguration: refuse(
        'removing ServiceConnectConfiguration alone disables Service Connect in CloudFormation, while Cloud Control can leave it enabled',
        'set ServiceConnectConfiguration.Enabled to false to disable it'
      ),
      ForceNewDeployment: NO_OP,
      GatewayConnectors: NO_OP,
      VolumeConfigurations: refuse(
        'CloudFormation requires the volume configuration while the task definition still uses it, but Cloud Control can keep the previous volume settings',
        'keep VolumeConfigurations until the task definition no longer requires a volume at launch'
      ),
    },
  ],
  [
    'AWS::EKS::Addon',
    {
      ResolveConflicts: NO_OP,
      PodIdentityAssociations: refuse(
        'CloudFormation removes the pod identity association, while Cloud Control can leave the service account associated with its IAM role',
        'keep PodIdentityAssociations declared and specify the intended associations'
      ),
    },
  ],
  [
    'AWS::EKS::Cluster',
    {
      Force: NO_OP,
      RollbackConfig: NO_OP,
      ActiveCertificateAuthorityId: NO_OP,
      AccessConfig: refuse(
        'CloudFormation requires the existing access configuration, while Cloud Control can silently keep it',
        'keep AccessConfig declared with the intended authentication mode'
      ),
    },
  ],
  [
    'AWS::EKS::Nodegroup',
    {
      ForceUpdateEnabled: NO_OP,
    },
  ],
  [
    'AWS::EFS::FileSystem',
    {
      BypassPolicyLockoutSafetyCheck: refuse(
        'the file system read does not confirm how omitting the lockout check option affects later policy updates',
        'keep BypassPolicyLockoutSafetyCheck explicitly false to retain the safety check'
      ),
      ReplicationConfiguration: refuse(
        'CloudFormation stops replication, while Cloud Control can leave replication enabled',
        'keep ReplicationConfiguration declared and specify the intended destination'
      ),
    },
  ],
  [
    'AWS::AutoScaling::AutoScalingGroup',
    {
      SkipZonalShiftValidation: NO_OP,
    },
  ],
  [
    'AWS::BedrockAgentCore::Gateway',
    {
      AuthorizerConfiguration: refuse(
        'CloudFormation requires the JWT configuration for CUSTOM_JWT, while Cloud Control can keep the previous authorizer settings',
        'keep AuthorizerConfiguration declared with the intended JWT settings'
      ),
    },
  ],
  [
    'AWS::BedrockAgentCore::Memory',
    {
      MemoryStrategies: refuse(
        'CloudFormation removed the memory strategy, while Cloud Control left it active',
        'keep MemoryStrategies declared with the intended strategies'
      ),
    },
  ],
  [
    'AWS::BedrockAgentCore::Policy',
    {
      ValidationMode: refuse(
        'CloudFormation revalidated the policy and rejected the unrestricted denial, while Cloud Control left the policy active',
        'keep ValidationMode explicit and review policy findings before changing it'
      ),
    },
  ],
  [
    'AWS::BedrockAgentCore::ApiKeyCredentialProvider',
    {
      ApiKey: refuse(
        'both paths required the API key for a managed secret',
        'keep ApiKey declared for the managed secret'
      ),
      ApiKeySecretConfig: refuse(
        'both paths required the secret configuration for an external secret',
        'keep ApiKeySecretConfig declared for the external secret'
      ),
      ApiKeySecretSource: refuse(
        'both paths kept the managed secret, but that does not establish what happens to an external secret',
        'keep ApiKeySecretSource explicit to select the intended secret source'
      ),
    },
  ],
  [
    'AWS::BedrockAgentCore::OAuth2CredentialProvider',
    {
      Oauth2ProviderConfigInput: refuse(
        'both paths kept the provider and the same secret reference, but the read does not establish which credentials would be used',
        'keep Oauth2ProviderConfigInput declared with the intended provider settings'
      ),
    },
  ],
  [
    'AWS::Route53::RecordSet',
    {
      Comment: NO_OP,
    },
  ],
  [
    'AWS::CodeCommit::Repository',
    {
      Code: NO_OP,
    },
  ],
  [
    'AWS::ElasticLoadBalancingV2::TrustStore',
    {
      CaCertificatesBundleS3ObjectVersion: {
        ...measurement,
        verdict: 'reapply-cfn-parity',
        reapplyWith: ['CaCertificatesBundleS3Bucket', 'CaCertificatesBundleS3Key'],
      },
    },
  ],
  [
    'AWS::Batch::JobDefinition',
    {
      ResourceRetentionPolicy: refuse(
        'CloudFormation registered a new revision, while Cloud Control kept the active revision',
        'keep ResourceRetentionPolicy declared and specify SkipDeregisterOnUpdate explicitly'
      ),
    },
  ],
  [
    'AWS::KMS::Key',
    {
      RotationPeriodInDays: refuse(
        'CloudFormation reset the rotation period to 365 days, while Cloud Control kept the previous period',
        'set RotationPeriodInDays to the intended number of days'
      ),
      BypassPolicyLockoutSafetyCheck: refuse(
        'removing false left key rotation unchanged, but the key read cannot confirm the effect on later policy updates',
        'keep BypassPolicyLockoutSafetyCheck explicitly false to retain the safety check'
      ),
    },
  ],
  [
    'AWS::SNS::Subscription',
    {
      Region: NO_OP,
    },
  ],
  [
    'AWS::DynamoDB::GlobalTable',
    {
      GlobalSecondaryIndexes: refuse(
        'CloudFormation removed the indexes from both regions, while Cloud Control kept them',
        'keep GlobalSecondaryIndexes declared and remove only the entries you intend to delete'
      ),
      WriteProvisionedThroughputSettings: refuse(
        'CloudFormation requires write auto scaling for provisioned capacity, while Cloud Control can keep the old scaling targets and drop the setting from state',
        'keep WriteProvisionedThroughputSettings while provisioned. cdkd cannot use Cloud Control for a switch to on-demand billing that requires dropping this setting'
      ),
    },
  ],
  [
    'AWS::ServiceCatalog::CloudFormationProduct',
    {
      AcceptLanguage: NO_OP,
      ReplaceProvisioningArtifacts: NO_OP,
    },
  ],
  [
    'AWS::ServiceCatalog::LaunchNotificationConstraint',
    {
      AcceptLanguage: NO_OP,
    },
  ],
  [
    'AWS::ServiceCatalog::LaunchTemplateConstraint',
    {
      AcceptLanguage: NO_OP,
    },
  ],
  [
    'AWS::ServiceCatalog::ResourceUpdateConstraint',
    {
      AcceptLanguage: NO_OP,
    },
  ],
  [
    'AWS::ServiceCatalog::LaunchRoleConstraint',
    {
      AcceptLanguage: NO_OP,
    },
  ],
  [
    'AWS::ServiceCatalog::StackSetConstraint',
    {
      AcceptLanguage: NO_OP,
    },
  ],
  [
    'AWS::AppConfig::Extension',
    {
      LatestVersionNumber: refuse(
        'both paths kept the current version, but the read cannot confirm a version check on the next update',
        'specify the current LatestVersionNumber when creating another version'
      ),
    },
  ],
  [
    'AWS::ApplicationAutoScaling::ScalableTarget',
    {
      RoleARN: refuse(
        'the target used its service-linked role on both paths, so this update cannot verify removal of a custom role',
        'keep RoleARN declared with the intended role'
      ),
    },
  ],
  [
    'AWS::Batch::ComputeEnvironment',
    {
      ReplaceComputeEnvironment: refuse(
        'the environment stayed in place, but its read does not show whether a later change will replace it',
        'keep ReplaceComputeEnvironment explicit to control replacement'
      ),
      UpdatePolicy: refuse(
        'neither read showed the update policy, so omitting it cannot confirm how running jobs will be treated',
        'keep UpdatePolicy declared with the intended job termination settings'
      ),
    },
  ],
  [
    'AWS::CodeStarNotifications::NotificationRule',
    {
      EventTypeId: { ...NO_OP, onlyWhileDeclared: ['EventTypeIds'] },
      TargetAddress: { ...NO_OP, onlyWhileDeclared: ['Targets'] },
    },
  ],
  [
    'AWS::ECS::TaskDefinition',
    {
      TrustedExecutionConfiguration: refuse(
        'the active task definition kept the same isolation mode and revision on both paths',
        'keep TrustedExecutionConfiguration declared or register a new revision with the intended isolation mode'
      ),
    },
  ],
  [
    'AWS::KinesisFirehose::DeliveryStream',
    {
      AmazonopensearchserviceDestinationConfiguration: refuse(
        'CloudFormation rejected removal of the only destination, while Cloud Control kept the stream and its previous destination',
        'keep AmazonopensearchserviceDestinationConfiguration declared with the intended settings'
      ),
      ElasticsearchDestinationConfiguration: refuse(
        'CloudFormation rejected removal of the only destination, while Cloud Control kept the stream and its previous destination',
        'keep ElasticsearchDestinationConfiguration declared with the intended settings'
      ),
      AmazonOpenSearchServerlessDestinationConfiguration: refuse(
        'CloudFormation rejected removal of the only destination, while Cloud Control kept the stream and its previous destination',
        'keep AmazonOpenSearchServerlessDestinationConfiguration declared with the intended settings'
      ),
      S3DestinationConfiguration: refuse(
        'CloudFormation rejected removal of the only destination, while Cloud Control left the stream delivering to S3',
        'keep S3DestinationConfiguration declared with the intended bucket and role, or declare ExtendedS3DestinationConfiguration in its place'
      ),
      ExtendedS3DestinationConfiguration: refuse(
        'CloudFormation rejected removal of the only destination, while Cloud Control left the stream delivering to S3',
        'keep ExtendedS3DestinationConfiguration declared with the intended bucket and role, or declare S3DestinationConfiguration in its place'
      ),
      RedshiftDestinationConfiguration: refuse(
        'CloudFormation rejected removal of the only destination, while Cloud Control kept the stream and its previous destination',
        'keep RedshiftDestinationConfiguration declared with the intended settings'
      ),
      HttpEndpointDestinationConfiguration: refuse(
        'CloudFormation rejected removal of the only destination, while Cloud Control kept the stream and its previous destination',
        'keep HttpEndpointDestinationConfiguration declared with the intended settings'
      ),
      SplunkDestinationConfiguration: refuse(
        'CloudFormation rejected removal of the only destination, while Cloud Control kept the stream and its previous destination',
        'keep SplunkDestinationConfiguration declared with the intended settings'
      ),
      IcebergDestinationConfiguration: refuse(
        'removing the Iceberg catalog requires replacement, and both CloudFormation and cdkd rejected a stream with no destination',
        'keep IcebergDestinationConfiguration declared with the intended settings'
      ),
    },
  ],
  [
    'AWS::Logs::DeliveryDestination',
    {
      DeliveryDestinationPolicy: refuse(
        'CloudFormation removed the destination policy, while Cloud Control kept the existing permissions',
        'declare the intended DeliveryDestinationPolicy explicitly'
      ),
    },
  ],
  [
    'AWS::SecretsManager::ResourcePolicy',
    {
      BlockPublicPolicy: refuse(
        'the policy stayed in effect and the policy read does not report whether later edits will reject public access',
        'keep BlockPublicPolicy set to true when updating the policy'
      ),
    },
  ],
  [
    'AWS::SecretsManager::Secret',
    {
      GenerateSecretString: refuse(
        'both update paths kept the previous secret version after the generator was removed',
        'keep GenerateSecretString declared or use SecretString to set a new value'
      ),
      SecretString: refuse(
        'both update paths kept the previous secret version after the value was omitted',
        'keep SecretString declared or use GenerateSecretString to generate a new value'
      ),
    },
  ],
  [
    'AWS::EC2::Instance',
    {
      BlockDeviceMappings: refuse(
        'removing BlockDeviceMappings requires replacing the instance and its root volume',
        'keep BlockDeviceMappings explicit or preview replacement using the diff command with --replace-resource <LogicalId> for a top-level instance'
      ),
      PropagateTagsToVolumeOnCreation: NO_OP,
    },
  ],
  [
    'AWS::EC2::Volume',
    {
      MultiAvailabilityZoneConfiguration: NO_OP,
    },
  ],
  [
    'AWS::EC2::VPCEndpointService',
    {
      ContributorInsightsEnabled: refuse(
        'the endpoint service remained available on both paths, but the service read did not report whether Contributor Insights was enabled',
        'keep ContributorInsightsEnabled explicitly set to the intended value'
      ),
    },
  ],
  [
    'AWS::ElasticLoadBalancingV2::Listener',
    {
      DefaultActions: refuse(
        'both paths left the forwarding action active and lost the dependency that keeps the target group until the listener is gone',
        'keep DefaultActions declared with the intended target group'
      ),
    },
  ],
  [
    'AWS::ElasticLoadBalancingV2::LoadBalancer',
    {
      EnableCapacityReservationProvisionStabilize: refuse(
        'the load balancer stayed active on both paths, but the read does not show whether future capacity reservations will wait for stabilization',
        'keep EnableCapacityReservationProvisionStabilize explicit to control when the update completes'
      ),
    },
  ],
  [
    'AWS::ECS::Cluster',
    {
      ServiceConnectDefaults: refuse(
        'the cluster keeps its default namespace, which new services can still use',
        'keep ServiceConnectDefaults declared or for a top-level resource, preview replacement using the diff command with --replace-resource <LogicalId>'
      ),
    },
  ],
  [
    'AWS::Events::EventBusPolicy',
    {
      Condition: refuse(
        'EventBridge requires a wildcard principal with Condition, so removing the condition can grant access outside the organization',
        'keep Condition declared, or declare a Statement that limits access to the intended principals in place of Action, Principal and Condition'
      ),
      Action: refuse(
        'EventBridge requires an action without a Statement',
        'keep Action, or declare a Statement in place of Action, Principal and Condition'
      ),
      Principal: refuse(
        'EventBridge requires a principal without a Statement',
        'keep Principal, or declare a Statement in place of Action, Principal and Condition'
      ),
    },
  ],
  [
    'AWS::ApiGatewayV2::Authorizer',
    {
      AuthorizerCredentialsArn: refuse(
        'the authorizer keeps its invocation role, so dropping its reference can lose a live dependency',
        'keep AuthorizerCredentialsArn declared with the intended role'
      ),
      AuthorizerPayloadFormatVersion: refuse(
        'the authorizer keeps its payload format, which determines how the function interprets requests',
        'set AuthorizerPayloadFormatVersion explicitly'
      ),
      AuthorizerResultTtlInSeconds: refuse(
        'the authorizer keeps the cache lifetime and can still reuse a cached decision',
        'set AuthorizerResultTtlInSeconds explicitly, using zero to disable caching'
      ),
      AuthorizerUri: refuse(
        'the authorizer keeps invoking the configured function and removing its reference can lose a live dependency',
        'keep AuthorizerUri declared with the intended target'
      ),
      EnableSimpleResponses: refuse(
        'the authorizer keeps the response format used to decide access',
        'set EnableSimpleResponses explicitly'
      ),
    },
  ],
  [
    'AWS::ApiGatewayV2::Route',
    {
      AuthorizerId: refuse(
        'the route keeps its authorizer, so removing the reference can break deletion of that authorizer',
        'keep AuthorizerId declared while the route uses that authorizer'
      ),
      RequestParameters: refuse(
        'the route keeps the required request parameters and may still reject requests without them',
        'declare the intended RequestParameters explicitly'
      ),
    },
  ],
  [
    'AWS::Glue::Table',
    {
      OpenTableFormatInput: refuse(
        'both update paths removed the Iceberg metadata reference from the table',
        'keep OpenTableFormatInput declared to preserve the Iceberg table'
      ),
      TableInput: refuse(
        'CloudFormation requires table metadata, while Cloud Control can keep the table after its definition leaves the record',
        'keep TableInput declared with the intended table metadata'
      ),
    },
  ],
  [
    'AWS::Glue::Trigger',
    {
      StartOnCreation: refuse(
        'an active scheduled trigger stays active after omission on both paths, so dropping the flag could hide that jobs can still run',
        'keep StartOnCreation declared and deactivate the trigger separately to stop scheduled runs'
      ),
    },
  ],
  [
    'AWS::Logs::DeliverySource',
    {
      ResourceArn: refuse(
        'CloudFormation requires the source ARN, while Cloud Control can keep the old resource attached',
        'keep ResourceArn declared with the intended source'
      ),
    },
  ],
  [
    'AWS::StepFunctions::StateMachine',
    {
      Definition: refuse(
        'the state machine keeps its definition and can still invoke resources referenced by its states',
        'keep Definition declared or supply a new DefinitionString'
      ),
      DefinitionS3Location: refuse(
        'the state machine keeps its definition and can still invoke resources referenced by its states',
        'keep DefinitionS3Location declared or supply a new DefinitionString'
      ),
      DefinitionSubstitutions: refuse(
        'removing substitutions can leave literal placeholders in the state machine definition',
        'keep DefinitionSubstitutions declared even with a new definition and update the mapping to match'
      ),
    },
  ],
  ...NAT_GATEWAY_ATTACHMENT_TYPES.map((type): [string, typeof NAT_GATEWAY_RULES] => [
    type,
    NAT_GATEWAY_RULES,
  ]),
];
