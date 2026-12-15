/**
 * Refused Cloud Control removals outside the measurement scope (#8310).
 * Each needs a prerequisite unavailable in the test environment. These are
 * neither CloudFormation verdicts nor entries in the pending baseline.
 */
export const CC_WRITE_ONLY_REMOVAL_EXCLUSIONS: Readonly<Record<string, string>> = {
  'AWS::BedrockAgentCore::GatewayTarget.PrivateEndpoint':
    'The first managed private target creates an account-wide gateway network service-linked role that outlives the target. This account has no such role.',
  'AWS::CertificateManager::Certificate.ValidationMethod':
    'An issued test certificate requires a domain approved for validation.',
  'AWS::CodeBuild::Project.Triggers':
    'A webhook needs an authorized source repository. There is no dedicated repository connection in this account.',
  'AWS::CodeBuild::SourceCredential.Username':
    'Username applies to Bitbucket basic authentication. There is no dedicated Bitbucket account for the test.',
  'AWS::CodePipeline::Webhook.RegisterWithThirdParty':
    'Registration requires an authorized external repository. There is no test connection to register with.',
  'AWS::Cognito::IdentityPool.CognitoEvents':
    'Cognito Sync no longer accepts new customers. This account cannot create a pool with this setting.',
  'AWS::Cognito::IdentityPool.CognitoStreams':
    'Cognito Sync no longer accepts new customers. This account cannot create a pool with this setting.',
  'AWS::Cognito::IdentityPool.PushSync':
    'Cognito Sync no longer accepts new customers. This account cannot create a pool with this setting.',
  'AWS::DynamoDB::GlobalTable.GlobalTableSourceArn':
    'Joining a multi-account global table requires another account for the source table.',
  'AWS::EC2::ClientVpnEndpoint.DevicePostureOptions':
    'KMS denied endpoint creation for the test principal, including from the AWS CLI. Changing account permissions is outside this test.',
  'AWS::EC2::Instance.AdditionalInfo':
    'EC2 reserves this field for internal use. It rejected the initial launch. Adding it later left CloudFormation unable to restart the test instance.',
  'AWS::EC2::Subnet.EnableLniAtDeviceIndex':
    'A local network interface requires a subnet on an Outposts server.',
  'AWS::EC2::Volume.OutpostArn':
    'Creating an EBS volume on an Outpost requires an Outpost.',
  'AWS::Events::EventBus.EventSourceName':
    'Creating the initial bus requires a partner event source offered to this account.',
  'AWS::Glue::Catalog.CatalogProperties':
    'Glue rejected the native catalog from the L2 construct. The test environment has no Lake Formation and Redshift setup for a federated catalog.',
  'AWS::Glue::Catalog.OverwriteChildResourcePermissionsWithDefault':
    'Glue rejected the native catalog from the L2 construct. The test environment has no Lake Formation and Redshift setup for a federated catalog.',
  'AWS::Kinesis::Stream.WarmThroughputMiBps':
    'Warm throughput requires the account-level Kinesis minimum throughput commitment excluded in #1695.',
  'AWS::KinesisFirehose::DeliveryStream.SnowflakeDestinationConfiguration':
    'The test environment has no Snowflake account or signing key for the destination.',
  'AWS::RDS::DBInstance.TdeCredentialPassword':
    'This Oracle TDE integration requires a hardware security module and its credential.',
  'AWS::SecretsManager::RotationSchedule.HostedRotationLambda':
    'The Secrets Manager transform generates the rotation function before deployment. The raw property cannot reach a supported Cloud Control update.',
  'AWS::ServiceCatalog::PortfolioShare.AcceptLanguage':
    'Sharing the portfolio requires a recipient in a second account.',
  'AWS::SES::EmailIdentity.DkimSigningAttributes':
    'The test has no domain approved for DKIM setup.',
};
