/**
 * The reviewed classification behind `scripts/gen-credential-attributes.ts`
 * (go-to-k/cdkd#7391): every `Fn::GetAtt` attribute path in
 * `@aws-cdk/aws-service-spec` whose last name segment matches
 * `CREDENTIAL_NAME_PATTERN`, keyed `Type.path`, judged `credential` (the
 * value authenticates a caller or decrypts data) or `not`, with the reason.
 *
 * Judged from the spec's documentation strings and the service's API
 * reference. When unsure, the row says `credential`: a mask only hides a
 * value from display, logs and recorded-value reuse, while a miss prints a
 * secret. A path is the attribute name, then `.Member` per struct step, `[]`
 * per array element and `{}` per map value (`describeValueShape`); a
 * free-form map or json value is keyed `<map>@path` / `<json>@path` and judged
 * whole, since no name check sees its keys.
 *
 * The generator fails on a matching path with no row here and on a row the
 * spec no longer yields, so a spec bump cannot add a credential unseen.
 */

/** One reviewed row. */
export interface AttributeClassification {
  verdict: 'credential' | 'not';
  reason: string;
}

const credential = (reason: string): AttributeClassification => ({
  verdict: 'credential',
  reason,
});
const not = (reason: string): AttributeClassification => ({ verdict: 'not', reason });

const ARN = 'an ARN: it names the key, secret or resource, not its material';
const ID = 'an identifier: it names the key, secret or resource, not its material';
const IP = 'a private IP address or DNS name';
const STATUS = 'a state or status';
const NAME = 'a name, not the material it names';
const NUMBER = 'a number';
const CERT = 'a public certificate or chain (PEM), no private key';
const STRUCT = 'a struct: each member that reads like a credential has its own row';
const ENUM = 'an enumerated setting';
const JSONKEY = 'the JSON key name inside the referenced secret, not the secret';
const SOURCE = 'where the secret is managed (an enumerated setting), not the secret';
const AUTHURL =
  'a pending OAuth consent link: whoever completes it binds their account to this resource';
const ENDPOINT = 'a private endpoint configuration (ids and addresses)';
const SECRETSTRUCT = 'a struct holding only the Secrets Manager secret ARN';
const TIME = 'a timestamp';
const HEADER = 'the HTTP header NAME the API key travels in, not the key';
const VERIFY =
  'a domain-ownership verification token, held as a credential like the IPAM TokenValue';
const NIA = 'a Reachability Analyzer explanation component (a resource id, ARN or port)';
const S3PREFIX = 'an S3 key prefix (a path), not a key';
const DKIM = 'a DKIM or verification DNS record name or value, meant to be published in DNS';
const FLAG = 'a boolean flag';
const POLICY = 'resilience policy targets (RTO, RPO, SLO)';
const OPAQUE_TAGS = 'resource tags';
const OPAQUE_MODEL = 'Bedrock flow / prompt configuration (model parameters, schemas, node wiring)';
const OPAQUE_STATUS = 'status or error details the service reports';
const SELECTOR = 'an empty marker object that selects one option of a union (no fields, no value)';

export const CREDENTIAL_ATTRIBUTE_CLASSIFICATION: ReadonlyMap<string, AttributeClassification> =
  new Map([
    ['AWS::ACMPCA::Certificate.Certificate', not(CERT)],
    [
      'AWS::ACMPCA::CertificateAuthority.CertificateSigningRequest',
      not("the CA's certificate signing request (public key plus subject)"),
    ],
    ['AWS::ACMPCA::CertificateAuthorityActivation.CompleteCertificateChain', not(CERT)],
    ['AWS::Amplify::Domain.Certificate', not(STRUCT)],
    ['AWS::Amplify::Domain.Certificate.CertificateArn', not(ARN)],
    ['AWS::Amplify::Domain.Certificate.CertificateType', not(ENUM)],
    [
      'AWS::Amplify::Domain.Certificate.CertificateVerificationDNSRecord',
      not('the ACM validation CNAME record Amplify asks you to publish; no proof secret'),
    ],
    [
      'AWS::Amplify::Domain.CertificateRecord',
      not('the ACM validation CNAME record Amplify asks you to publish; no proof secret'),
    ],
    ['AWS::AmplifyGen3::IntegrationConnection.ConnectionId', not(ID)],
    [
      'AWS::ApiGateway::ApiKey.APIKeyId',
      not(
        "the API key's id; API Gateway returns the key value only through GetApiKey with includeValue"
      ),
    ],
    ['AWS::ApiGateway::Authorizer.AuthorizerId', not(ID)],
    ['AWS::ApiGateway::ClientCertificate.ClientCertificateId', not(ID)],
    ['AWS::ApiGatewayV2::Authorizer.AuthorizerId', not(ID)],
    ['AWS::APIPortal::Portal.EndpointConfiguration.CertificateArn', not(ARN)],
    ['AWS::AppConfig::ConfigurationProfile.KmsKeyArn', not(ARN)],
    ['AWS::AppConfig::ExperimentDefinition.Control.Key', not("the control variant's key name")],
    ['AWS::AppFabric::AppAuthorization.AppAuthorizationArn', not(ARN)],
    ['AWS::AppFabric::AppAuthorization.AppAuthorizationIdentifier', not(ID)],
    ['AWS::AppFlow::ConnectorProfile.CredentialsArn', not(ARN)],
    ['AWS::AppRunner::VpcIngressConnection.VpcIngressConnectionArn', not(ARN)],
    ['AWS::AppSync::ApiKey.ApiKey', credential('the x-api-key value itself')],
    [
      'AWS::AppSync::ApiKey.ApiKeyId',
      credential("CloudFormation's other attribute for the same x-api-key value (#6238)"),
    ],
    ['AWS::Bedrock::AutomatedReasoningPolicy.KmsKeyArn', not(ARN)],
    ['AWS::Bedrock::FlowVersion.CustomerEncryptionKeyArn', not(ARN)],
    [
      'AWS::Bedrock::FlowVersion.Definition.Connections',
      not("the flow's node-to-node connections"),
    ],
    [
      'AWS::Bedrock::FlowVersion.Definition.Nodes[].Configuration.KnowledgeBase.InferenceConfiguration.Text.MaxTokens',
      not(NUMBER),
    ],
    [
      'AWS::Bedrock::FlowVersion.Definition.Nodes[].Configuration.KnowledgeBase.OrchestrationConfiguration.InferenceConfig.Text.MaxTokens',
      not(NUMBER),
    ],
    [
      'AWS::Bedrock::FlowVersion.Definition.Nodes[].Configuration.Prompt.SourceConfiguration.Inline.InferenceConfiguration.Text.MaxTokens',
      not(NUMBER),
    ],
    ['AWS::Bedrock::PromptVersion.CustomerEncryptionKeyArn', not(ARN)],
    ['AWS::Bedrock::PromptVersion.Variants[].InferenceConfiguration.Text.MaxTokens', not(NUMBER)],
    [
      'AWS::Bedrock::PromptVersion.Variants[].Metadata[].Key',
      not('prompt variant metadata the template declares'),
    ],
    [
      'AWS::Bedrock::PromptVersion.Variants[].Metadata[].Value',
      not('prompt variant metadata the template declares'),
    ],
    ['AWS::BedrockAgentCore::ApiKeyCredentialProvider.ApiKeySecretArn', not(ARN)],
    ['AWS::BedrockAgentCore::ApiKeyCredentialProvider.ApiKeySecretArn.SecretArn', not(ARN)],
    ['AWS::BedrockAgentCore::ApiKeyCredentialProvider.ApiKeySecretJsonKey', not(JSONKEY)],
    ['AWS::BedrockAgentCore::ApiKeyCredentialProvider.CredentialProviderArn', not(ARN)],
    ['AWS::BedrockAgentCore::GatewayTarget.AuthorizationData', not(STRUCT)],
    ['AWS::BedrockAgentCore::GatewayTarget.AuthorizationData.Oauth2', not(STRUCT)],
    [
      'AWS::BedrockAgentCore::GatewayTarget.AuthorizationData.Oauth2.AuthorizationUrl',
      credential(AUTHURL),
    ],
    [
      'AWS::BedrockAgentCore::GatewayTarget.PrivateEndpointManagedResources',
      not("the managed VPC endpoint resources' ids"),
    ],
    ['AWS::BedrockAgentCore::OAuth2CredentialProvider.ClientSecretArn', not(ARN)],
    ['AWS::BedrockAgentCore::OAuth2CredentialProvider.ClientSecretArn.SecretArn', not(ARN)],
    ['AWS::BedrockAgentCore::OAuth2CredentialProvider.ClientSecretJsonKey', not(JSONKEY)],
    ['AWS::BedrockAgentCore::OAuth2CredentialProvider.ClientSecretSource', not(SOURCE)],
    ['AWS::BedrockAgentCore::OAuth2CredentialProvider.CredentialProviderArn', not(ARN)],
    ['AWS::BedrockAgentCore::OAuth2CredentialProvider.Oauth2ProviderConfigOutput', not(STRUCT)],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.Oauth2ProviderConfigOutput.CertificateConfigurations',
      not(STRUCT),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.Oauth2ProviderConfigOutput.CertificateConfigurations[].SecretsManager',
      not("a struct holding only the certificate secret's ARN"),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.Oauth2ProviderConfigOutput.CertificateConfigurations[].SecretsManager.SecretArn',
      not(ARN),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.Oauth2ProviderConfigOutput.ClientAuthenticationMethod',
      not(ENUM),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.Oauth2ProviderConfigOutput.OauthDiscovery',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.Oauth2ProviderConfigOutput.OauthDiscovery.AuthorizationServerMetadata',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.Oauth2ProviderConfigOutput.OauthDiscovery.AuthorizationServerMetadata.AuthorizationEndpoint',
      not("the provider's public authorize endpoint URL"),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.Oauth2ProviderConfigOutput.OauthDiscovery.AuthorizationServerMetadata.TokenEndpoint',
      not("the provider's public token endpoint URL"),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.Oauth2ProviderConfigOutput.OnBehalfOfTokenExchangeConfig',
      not(STRUCT),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.Oauth2ProviderConfigOutput.OnBehalfOfTokenExchangeConfig.TokenExchangeGrantTypeConfig',
      not(STRUCT),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.Oauth2ProviderConfigOutput.OnBehalfOfTokenExchangeConfig.TokenExchangeGrantTypeConfig.ActorTokenContent',
      not('which token kind the exchange sends as the actor token, not a token'),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.Oauth2ProviderConfigOutput.OnBehalfOfTokenExchangeConfig.TokenExchangeGrantTypeConfig.ActorTokenScopes',
      not('OAuth scope names'),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.Oauth2ProviderConfigOutput.PrivateEndpoint',
      not(ENDPOINT),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.Oauth2ProviderConfigOutput.PrivateEndpointOverrides',
      not(ENDPOINT),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.Oauth2ProviderConfigOutput.PrivateEndpointOverrides[].PrivateEndpoint',
      not(ENDPOINT),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.Oauth2ProviderConfigOutput.PrivateKeyJwtConfig',
      not(STRUCT),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.Oauth2ProviderConfigOutput.PrivateKeyJwtConfig.PrivateKeySource',
      not('a struct naming where the signing key lives (a KMS key ARN), not the key'),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.Oauth2ProviderConfigOutput.PrivateKeyJwtConfig.PrivateKeySource.KmsKeySource',
      not('a struct holding only the KMS key ARN'),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.Oauth2ProviderConfigOutput.PrivateKeyJwtConfig.PrivateKeySource.KmsKeySource.KmsKeyArn',
      not(ARN),
    ],
    ['AWS::BedrockAgentCore::PaymentConnector.AuthorizationUrl', credential(AUTHURL)],
    ['AWS::BedrockAgentCore::PaymentCredentialProvider.CredentialProviderArn', not(ARN)],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.AmazonPayConfiguration.AuthorizationTokenArn',
      not(ARN),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.AmazonPayConfiguration.AuthorizationTokenArn.SecretArn',
      not(ARN),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.AmazonPayConfiguration.AuthorizationTokenJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.AmazonPayConfiguration.AuthorizationTokenSource',
      not(SOURCE),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.CoinbaseCdpConfiguration.ApiKeyId',
      not("the Coinbase CDP API key's id; the key secret is stored apart, behind ApiKeySecretArn"),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.CoinbaseCdpConfiguration.ApiKeySecretArn',
      not(ARN),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.CoinbaseCdpConfiguration.ApiKeySecretArn.SecretArn',
      not(ARN),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.CoinbaseCdpConfiguration.ApiKeySecretJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.CoinbaseCdpConfiguration.ApiKeySecretSource',
      not(SOURCE),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.CoinbaseCdpConfiguration.WalletSecretArn',
      not(ARN),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.CoinbaseCdpConfiguration.WalletSecretArn.SecretArn',
      not(ARN),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.CoinbaseCdpConfiguration.WalletSecretJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.CoinbaseCdpConfiguration.WalletSecretSource',
      not(SOURCE),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.PayPalConfiguration.ClientSecretArn',
      not(ARN),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.PayPalConfiguration.ClientSecretArn.SecretArn',
      not(ARN),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.PayPalConfiguration.ClientSecretJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.PayPalConfiguration.ClientSecretSource',
      not(SOURCE),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.StripeConfiguration.PublishableKey',
      not(
        "Stripe's publishable key, which Stripe issues for client-side code; the secret restricted key is stored apart, behind RestrictedKeyArn"
      ),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.StripeConfiguration.RestrictedKeyArn',
      not(ARN),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.StripeConfiguration.RestrictedKeyArn.SecretArn',
      not(ARN),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.StripeConfiguration.RestrictedKeyJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.StripeConfiguration.RestrictedKeySource',
      not(SOURCE),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.StripePrivyConfiguration.AppSecretArn',
      not(ARN),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.StripePrivyConfiguration.AppSecretArn.SecretArn',
      not(ARN),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.StripePrivyConfiguration.AppSecretJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.StripePrivyConfiguration.AppSecretSource',
      not(SOURCE),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.StripePrivyConfiguration.AuthorizationId',
      not(
        "the Privy authorization key's id; the private key is stored apart, behind AuthorizationPrivateKeyArn"
      ),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.StripePrivyConfiguration.AuthorizationPrivateKeyArn',
      not(ARN),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.StripePrivyConfiguration.AuthorizationPrivateKeyArn.SecretArn',
      not(ARN),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.StripePrivyConfiguration.AuthorizationPrivateKeyJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::BedrockAgentCore::PaymentCredentialProvider.ProviderConfigurationOutput.StripePrivyConfiguration.AuthorizationPrivateKeySource',
      not(SOURCE),
    ],
    ['AWS::Cassandra::Type.KeyspaceArn', not(ARN)],
    ['AWS::CE::AnomalyMonitor.DimensionalValueCount', not(NUMBER)],
    ['AWS::CertificateManager::Certificate.CertificateArn', not(ARN)],
    ['AWS::CloudFormation::Stack.Outputs[].OutputKey', not("a nested stack output's logical name")],
    [
      'AWS::CloudFormation::Stack.Outputs[].OutputValue',
      not(
        "a nested stack's declared output, which DescribeStacks shows to any reader. cdkd records nested outputs as flat `Outputs.<Key>` attributes, so this spec path names no recorded key either way"
      ),
    ],
    ['AWS::CloudFront::ConnectionFunction.ConnectionFunctionArn', not(ARN)],
    ['AWS::CloudFront::TrustStore.NumberOfCaCertificates', not(NUMBER)],
    ['AWS::CodeArtifact::Domain.EncryptionKey', not('the KMS key ARN, not key material')],
    ['AWS::CodeConnections::Connection.ConnectionArn', not(ARN)],
    ['AWS::CodeConnections::Connection.ConnectionStatus', not(STATUS)],
    ['AWS::CodeStarConnections::Connection.ConnectionArn', not(ARN)],
    ['AWS::CodeStarConnections::Connection.ConnectionStatus', not(STATUS)],
    [
      'AWS::Cognito::UserPoolClient.ClientSecret',
      credential("the app client's OAuth client secret"),
    ],
    ['AWS::Config::AggregationAuthorization.AggregationAuthorizationArn', not(ARN)],
    ['AWS::CredentialBroker::CredentialProvider.CredentialProviderArn', not(ARN)],
    ['AWS::CredentialBroker::CredentialProvider.CredentialProviderIdentifier', not(ID)],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.ApiKeyConfiguration',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.ApiKeyConfiguration.ApiKeySecretOutput',
      not('a struct naming where the API key secret lives (ARN, JSON key, source), not the key'),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.ApiKeyConfiguration.ApiKeySecretOutput.ApiKeySecretArn',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.ApiKeyConfiguration.ApiKeySecretOutput.ApiKeySecretJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.ApiKeyConfiguration.ApiKeySecretOutput.ApiKeySecretSource',
      not(SOURCE),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.EncryptionConfiguration.CustomerManaged.KmsKeyIdentifier',
      not(ID),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.AtlassianConfiguration.ClientAuthenticationConfiguration',
      not(
        'a struct naming where the client secret lives (ARN, JSON key, source) and the auth method, not the secret'
      ),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.AtlassianConfiguration.ClientAuthenticationConfiguration.ClientAuthenticationMethod',
      not(ENUM),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.AtlassianConfiguration.ClientAuthenticationConfiguration.ClientSecretArn',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.AtlassianConfiguration.ClientAuthenticationConfiguration.ClientSecretJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.AtlassianConfiguration.ClientAuthenticationConfiguration.ClientSecretSource',
      not(SOURCE),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.AtlassianConfiguration.OauthDiscovery',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.AtlassianConfiguration.OauthDiscovery.AuthorizationServerMetadata',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.AtlassianConfiguration.OauthDiscovery.AuthorizationServerMetadata.AuthorizationEndpoint',
      not("the provider's public authorize endpoint URL"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.AtlassianConfiguration.OauthDiscovery.AuthorizationServerMetadata.TokenEndpoint',
      not("the provider's public token endpoint URL"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.ClientAuthenticationConfiguration',
      not(
        'a struct naming where the client secret lives (ARN, JSON key, source) and the auth method, not the secret'
      ),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.ClientAuthenticationConfiguration.ClientAuthenticationMethod',
      not(ENUM),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.ClientAuthenticationConfiguration.ClientSecretArn',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.ClientAuthenticationConfiguration.ClientSecretJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.ClientAuthenticationConfiguration.ClientSecretSource',
      not(SOURCE),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.OauthDiscovery',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.OauthDiscovery.AuthorizationServerMetadata',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.OauthDiscovery.AuthorizationServerMetadata.AuthorizationEndpoint',
      not("the provider's public authorize endpoint URL"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.OauthDiscovery.AuthorizationServerMetadata.TokenEndpoint',
      not("the provider's public token endpoint URL"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.OnBehalfOfTokenExchangeConfiguration',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource.CredentialProvider',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource.CredentialProviderSelf',
      not(SELECTOR),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeActorConfiguration',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeActorConfiguration.ActorTokenContent',
      not('which token kind the exchange sends as the actor token, not a token'),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeActorConfiguration.ActorTokenScopes',
      not('OAuth scope names'),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration',
      not(
        'a struct naming where the client secret lives (ARN, JSON key, source) and the auth method, not the secret'
      ),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration.ClientAuthenticationMethod',
      not(ENUM),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration.ClientSecretArn',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration.ClientSecretJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration.ClientSecretSource',
      not(SOURCE),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.ClientAuthenticationConfiguration',
      not(
        'a struct naming where the client secret lives (ARN, JSON key, source) and the auth method, not the secret'
      ),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.ClientAuthenticationConfiguration.ClientAuthenticationMethod',
      not(ENUM),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.ClientAuthenticationConfiguration.ClientSecretArn',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.ClientAuthenticationConfiguration.ClientSecretJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.ClientAuthenticationConfiguration.ClientSecretSource',
      not(SOURCE),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.OauthDiscovery',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.OauthDiscovery.AuthorizationServerMetadata',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.OauthDiscovery.AuthorizationServerMetadata.AuthorizationEndpoint',
      not("the provider's public authorize endpoint URL"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.OauthDiscovery.AuthorizationServerMetadata.TokenEndpoint',
      not("the provider's public token endpoint URL"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.OnBehalfOfTokenExchangeConfiguration',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource.CredentialProvider',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource.CredentialProviderSelf',
      not(SELECTOR),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeActorConfiguration',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeActorConfiguration.ActorTokenContent',
      not('which token kind the exchange sends as the actor token, not a token'),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeActorConfiguration.ActorTokenScopes',
      not('OAuth scope names'),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration',
      not(
        'a struct naming where the client secret lives (ARN, JSON key, source) and the auth method, not the secret'
      ),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration.ClientAuthenticationMethod',
      not(ENUM),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration.ClientSecretArn',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration.ClientSecretJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration.ClientSecretSource',
      not(SOURCE),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.GithubConfiguration.ClientAuthenticationConfiguration',
      not(
        'a struct naming where the client secret lives (ARN, JSON key, source) and the auth method, not the secret'
      ),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.GithubConfiguration.ClientAuthenticationConfiguration.ClientAuthenticationMethod',
      not(ENUM),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.GithubConfiguration.ClientAuthenticationConfiguration.ClientSecretArn',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.GithubConfiguration.ClientAuthenticationConfiguration.ClientSecretJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.GithubConfiguration.ClientAuthenticationConfiguration.ClientSecretSource',
      not(SOURCE),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.GithubConfiguration.OauthDiscovery',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.GithubConfiguration.OauthDiscovery.AuthorizationServerMetadata',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.GithubConfiguration.OauthDiscovery.AuthorizationServerMetadata.AuthorizationEndpoint',
      not("the provider's public authorize endpoint URL"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.GithubConfiguration.OauthDiscovery.AuthorizationServerMetadata.TokenEndpoint',
      not("the provider's public token endpoint URL"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.GoogleConfiguration.ClientAuthenticationConfiguration',
      not(
        'a struct naming where the client secret lives (ARN, JSON key, source) and the auth method, not the secret'
      ),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.GoogleConfiguration.ClientAuthenticationConfiguration.ClientAuthenticationMethod',
      not(ENUM),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.GoogleConfiguration.ClientAuthenticationConfiguration.ClientSecretArn',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.GoogleConfiguration.ClientAuthenticationConfiguration.ClientSecretJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.GoogleConfiguration.ClientAuthenticationConfiguration.ClientSecretSource',
      not(SOURCE),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.GoogleConfiguration.OauthDiscovery',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.GoogleConfiguration.OauthDiscovery.AuthorizationServerMetadata',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.GoogleConfiguration.OauthDiscovery.AuthorizationServerMetadata.AuthorizationEndpoint',
      not("the provider's public authorize endpoint URL"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.GoogleConfiguration.OauthDiscovery.AuthorizationServerMetadata.TokenEndpoint',
      not("the provider's public token endpoint URL"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.LinkedinConfiguration.ClientAuthenticationConfiguration',
      not(
        'a struct naming where the client secret lives (ARN, JSON key, source) and the auth method, not the secret'
      ),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.LinkedinConfiguration.ClientAuthenticationConfiguration.ClientAuthenticationMethod',
      not(ENUM),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.LinkedinConfiguration.ClientAuthenticationConfiguration.ClientSecretArn',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.LinkedinConfiguration.ClientAuthenticationConfiguration.ClientSecretJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.LinkedinConfiguration.ClientAuthenticationConfiguration.ClientSecretSource',
      not(SOURCE),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.LinkedinConfiguration.OauthDiscovery',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.LinkedinConfiguration.OauthDiscovery.AuthorizationServerMetadata',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.LinkedinConfiguration.OauthDiscovery.AuthorizationServerMetadata.AuthorizationEndpoint',
      not("the provider's public authorize endpoint URL"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.LinkedinConfiguration.OauthDiscovery.AuthorizationServerMetadata.TokenEndpoint',
      not("the provider's public token endpoint URL"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.ClientAuthenticationConfiguration',
      not(
        'a struct naming where the client secret lives (ARN, JSON key, source) and the auth method, not the secret'
      ),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.ClientAuthenticationConfiguration.ClientAuthenticationMethod',
      not(ENUM),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.ClientAuthenticationConfiguration.ClientSecretArn',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.ClientAuthenticationConfiguration.ClientSecretJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.ClientAuthenticationConfiguration.ClientSecretSource',
      not(SOURCE),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.OauthDiscovery',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.OauthDiscovery.AuthorizationServerMetadata',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.OauthDiscovery.AuthorizationServerMetadata.AuthorizationEndpoint',
      not("the provider's public authorize endpoint URL"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.OauthDiscovery.AuthorizationServerMetadata.TokenEndpoint',
      not("the provider's public token endpoint URL"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.OnBehalfOfTokenExchangeConfiguration',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource.CredentialProvider',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource.CredentialProviderSelf',
      not(SELECTOR),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeActorConfiguration',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeActorConfiguration.ActorTokenContent',
      not('which token kind the exchange sends as the actor token, not a token'),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeActorConfiguration.ActorTokenScopes',
      not('OAuth scope names'),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration',
      not(
        'a struct naming where the client secret lives (ARN, JSON key, source) and the auth method, not the secret'
      ),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration.ClientAuthenticationMethod',
      not(ENUM),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration.ClientSecretArn',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration.ClientSecretJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration.ClientSecretSource',
      not(SOURCE),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.ClientAuthenticationConfiguration',
      not(
        'a struct naming where the client secret lives (ARN, JSON key, source) and the auth method, not the secret'
      ),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.ClientAuthenticationConfiguration.ClientAuthenticationMethod',
      not(ENUM),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.ClientAuthenticationConfiguration.ClientSecretArn',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.ClientAuthenticationConfiguration.ClientSecretJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.ClientAuthenticationConfiguration.ClientSecretSource',
      not(SOURCE),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.OauthDiscovery',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.OauthDiscovery.AuthorizationServerMetadata',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.OauthDiscovery.AuthorizationServerMetadata.AuthorizationEndpoint',
      not("the provider's public authorize endpoint URL"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.OauthDiscovery.AuthorizationServerMetadata.TokenEndpoint',
      not("the provider's public token endpoint URL"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.OnBehalfOfTokenExchangeConfiguration',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource.CredentialProvider',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource.CredentialProviderSelf',
      not(SELECTOR),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeActorConfiguration',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeActorConfiguration.ActorTokenContent',
      not('which token kind the exchange sends as the actor token, not a token'),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeActorConfiguration.ActorTokenScopes',
      not('OAuth scope names'),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration',
      not(
        'a struct naming where the client secret lives (ARN, JSON key, source) and the auth method, not the secret'
      ),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration.ClientAuthenticationMethod',
      not(ENUM),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration.ClientSecretArn',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration.ClientSecretJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration.ClientSecretSource',
      not(SOURCE),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.ClientAuthenticationConfiguration',
      not(
        'a struct naming where the client secret lives (ARN, JSON key, source) and the auth method, not the secret'
      ),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.ClientAuthenticationConfiguration.ClientAuthenticationMethod',
      not(ENUM),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.ClientAuthenticationConfiguration.ClientSecretArn',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.ClientAuthenticationConfiguration.ClientSecretJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.ClientAuthenticationConfiguration.ClientSecretSource',
      not(SOURCE),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.OauthDiscovery',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.OauthDiscovery.AuthorizationServerMetadata',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.OauthDiscovery.AuthorizationServerMetadata.AuthorizationEndpoint',
      not("the provider's public authorize endpoint URL"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.OauthDiscovery.AuthorizationServerMetadata.TokenEndpoint',
      not("the provider's public token endpoint URL"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.OnBehalfOfTokenExchangeConfiguration',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource.CredentialProvider',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource.CredentialProviderSelf',
      not(SELECTOR),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeActorConfiguration',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeActorConfiguration.ActorTokenContent',
      not('which token kind the exchange sends as the actor token, not a token'),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeActorConfiguration.ActorTokenScopes',
      not('OAuth scope names'),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration',
      not(STRUCT),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration',
      not(
        'a struct naming where the client secret lives (ARN, JSON key, source) and the auth method, not the secret'
      ),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration.ClientAuthenticationMethod',
      not(ENUM),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration.ClientSecretArn',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration.ClientSecretJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.RequesterClientAuthenticationConfiguration.ClientSecretSource',
      not(SOURCE),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SlackConfiguration.ClientAuthenticationConfiguration',
      not(
        'a struct naming where the client secret lives (ARN, JSON key, source) and the auth method, not the secret'
      ),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SlackConfiguration.ClientAuthenticationConfiguration.ClientAuthenticationMethod',
      not(ENUM),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SlackConfiguration.ClientAuthenticationConfiguration.ClientSecretArn',
      not(ARN),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SlackConfiguration.ClientAuthenticationConfiguration.ClientSecretJsonKey',
      not(JSONKEY),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SlackConfiguration.ClientAuthenticationConfiguration.ClientSecretSource',
      not(SOURCE),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SlackConfiguration.OauthDiscovery',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SlackConfiguration.OauthDiscovery.AuthorizationServerMetadata',
      not("the provider's public OAuth discovery metadata"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SlackConfiguration.OauthDiscovery.AuthorizationServerMetadata.AuthorizationEndpoint',
      not("the provider's public authorize endpoint URL"),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SlackConfiguration.OauthDiscovery.AuthorizationServerMetadata.TokenEndpoint',
      not("the provider's public token endpoint URL"),
    ],
    ['AWS::CredentialBroker::CredentialProviderPool.CredentialProviderPoolArn', not(ARN)],
    ['AWS::CredentialBroker::CredentialProviderPool.CredentialProviderPoolIdentifier', not(ID)],
    [
      'AWS::CustomerProfiles::Recommender.LatestRecommenderUpdate.RecommenderConfig.EventsConfig.EventParametersList[].EventValueThreshold',
      not(NUMBER),
    ],
    ['AWS::DataSync::LocationAzureBlob.CmkSecretConfig.SecretArn', not(ARN)],
    ['AWS::DataSync::LocationAzureBlob.ManagedSecretConfig', not(SECRETSTRUCT)],
    ['AWS::DataSync::LocationAzureBlob.ManagedSecretConfig.SecretArn', not(ARN)],
    ['AWS::DataSync::LocationFSxONTAP.Protocol.SMB.CmkSecretConfig.SecretArn', not(ARN)],
    ['AWS::DataSync::LocationFSxONTAP.Protocol.SMB.ManagedSecretConfig', not(SECRETSTRUCT)],
    ['AWS::DataSync::LocationFSxONTAP.Protocol.SMB.ManagedSecretConfig.SecretArn', not(ARN)],
    ['AWS::DataSync::LocationFSxWindows.CmkSecretConfig.SecretArn', not(ARN)],
    ['AWS::DataSync::LocationFSxWindows.ManagedSecretConfig', not(SECRETSTRUCT)],
    ['AWS::DataSync::LocationFSxWindows.ManagedSecretConfig.SecretArn', not(ARN)],
    ['AWS::DataSync::LocationHDFS.CmkSecretConfig.SecretArn', not(ARN)],
    ['AWS::DataSync::LocationHDFS.ManagedSecretConfig', not(SECRETSTRUCT)],
    ['AWS::DataSync::LocationHDFS.ManagedSecretConfig.SecretArn', not(ARN)],
    ['AWS::DataSync::LocationObjectStorage.CmkSecretConfig.SecretArn', not(ARN)],
    ['AWS::DataSync::LocationObjectStorage.ManagedSecretConfig', not(SECRETSTRUCT)],
    ['AWS::DataSync::LocationObjectStorage.ManagedSecretConfig.SecretArn', not(ARN)],
    ['AWS::DataSync::LocationSMB.CmkSecretConfig.SecretArn', not(ARN)],
    ['AWS::DataSync::LocationSMB.ManagedSecretConfig', not(SECRETSTRUCT)],
    ['AWS::DataSync::LocationSMB.ManagedSecretConfig.SecretArn', not(ARN)],
    ['AWS::DataZone::Connection.ConnectionId', not(ID)],
    ['AWS::DataZone::DataSource.ConnectionId', not(ID)],
    [
      'AWS::Deadline::Fleet.Capabilities.Attributes[].Values',
      not('fleet capability attribute values'),
    ],
    ['AWS::DevOpsAgent::PrivateConnection.CertificateExpiryTime', not(TIME)],
    [
      'AWS::DevOpsAgent::Service.AdditionalServiceDetails.AzureIdentity.WebIdentityTokenAudiences',
      not('the audience strings a web identity token is issued for, not a token'),
    ],
    ['AWS::DevOpsAgent::Service.AdditionalServiceDetails.GitHub.AuthMode', not(ENUM)],
    ['AWS::DevOpsAgent::Service.AdditionalServiceDetails.GitLab.TokenType', not(ENUM)],
    ['AWS::DevOpsAgent::Service.AdditionalServiceDetails.MCPServer.ApiKeyHeader', not(HEADER)],
    ['AWS::DevOpsAgent::Service.AdditionalServiceDetails.MCPServer.AuthorizationMethod', not(ENUM)],
    [
      'AWS::DevOpsAgent::Service.AdditionalServiceDetails.MCPServerGrafana.AuthorizationMethod',
      not(ENUM),
    ],
    [
      'AWS::DevOpsAgent::Service.AdditionalServiceDetails.MCPServerSplunk.ApiKeyHeader',
      not(HEADER),
    ],
    [
      'AWS::DevOpsAgent::Service.AdditionalServiceDetails.MCPServerSplunk.AuthorizationMethod',
      not(ENUM),
    ],
    ['AWS::DirectConnect::Connection.ConnectionArn', not(ARN)],
    ['AWS::DirectConnect::Connection.ConnectionId', not(ID)],
    ['AWS::DirectConnect::Connection.ConnectionState', not(STATUS)],
    ['AWS::DMS::Certificate.CertificateArn', not(ARN)],
    ['AWS::DMS::ReplicationInstance.ReplicationInstancePrivateIpAddresses', not(IP)],
    ['AWS::DocDBElastic::ClusterSnapshot.KmsKeyId', not(ID)],
    ['AWS::DSQL::Cluster.EncryptionDetails.KmsKeyArn', not(ARN)],
    ['AWS::EC2::EnclaveCertificateIamRoleAssociation.CertificateS3BucketName', not(NAME)],
    [
      'AWS::EC2::EnclaveCertificateIamRoleAssociation.CertificateS3ObjectKey',
      not('the S3 object key (a path) the certificate bundle is stored under, not the bundle'),
    ],
    ['AWS::EC2::EnclaveCertificateIamRoleAssociation.EncryptionKmsKeyId', not(ID)],
    ['AWS::EC2::Instance.PrivateDnsName', not(IP)],
    ['AWS::EC2::Instance.PrivateIp', not(IP)],
    ['AWS::EC2::IPAM.PrivateDefaultScopeId', not(ID)],
    [
      'AWS::EC2::IpamExternalResourceVerificationToken.IpamExternalResourceVerificationTokenArn',
      not(ARN),
    ],
    [
      'AWS::EC2::IpamExternalResourceVerificationToken.IpamExternalResourceVerificationTokenId',
      not("the token resource's id; the token is TokenValue"),
    ],
    [
      'AWS::EC2::IpamExternalResourceVerificationToken.TokenName',
      not("the token's record name, not its value"),
    ],
    ['AWS::EC2::IpamExternalResourceVerificationToken.TokenValue', credential(VERIFY)],
    [
      'AWS::EC2::KeyPair.KeyFingerprint',
      not('a digest of the key, from which the key cannot be recovered'),
    ],
    ['AWS::EC2::KeyPair.KeyPairId', not(ID)],
    [
      'AWS::EC2::LocalGatewayRouteTableVirtualInterfaceGroupAssociation.LocalGatewayRouteTableVirtualInterfaceGroupAssociationId',
      not(ID),
    ],
    ['AWS::EC2::NetworkInsightsAnalysis.Explanations[].LoadBalancerTarget', not(NIA)],
    ['AWS::EC2::NetworkInsightsAnalysis.Explanations[].LoadBalancerTargetGroup', not(NIA)],
    ['AWS::EC2::NetworkInsightsAnalysis.Explanations[].LoadBalancerTargetGroups', not(NIA)],
    ['AWS::EC2::NetworkInsightsAnalysis.Explanations[].LoadBalancerTargetPort', not(NUMBER)],
    [
      'AWS::EC2::NetworkInsightsAnalysis.Explanations[].RouteTableRoute.VpcPeeringConnectionId',
      not(ID),
    ],
    ['AWS::EC2::NetworkInsightsAnalysis.Explanations[].VpcPeeringConnection', not(NIA)],
    ['AWS::EC2::NetworkInsightsAnalysis.Explanations[].VpnConnection', not(NIA)],
    [
      'AWS::EC2::NetworkInsightsAnalysis.ForwardPathComponents[].Explanations[].LoadBalancerTarget',
      not(NIA),
    ],
    [
      'AWS::EC2::NetworkInsightsAnalysis.ForwardPathComponents[].Explanations[].LoadBalancerTargetGroup',
      not(NIA),
    ],
    [
      'AWS::EC2::NetworkInsightsAnalysis.ForwardPathComponents[].Explanations[].LoadBalancerTargetGroups',
      not(NIA),
    ],
    [
      'AWS::EC2::NetworkInsightsAnalysis.ForwardPathComponents[].Explanations[].LoadBalancerTargetPort',
      not(NUMBER),
    ],
    [
      'AWS::EC2::NetworkInsightsAnalysis.ForwardPathComponents[].Explanations[].RouteTableRoute.VpcPeeringConnectionId',
      not(ID),
    ],
    [
      'AWS::EC2::NetworkInsightsAnalysis.ForwardPathComponents[].Explanations[].VpcPeeringConnection',
      not(NIA),
    ],
    [
      'AWS::EC2::NetworkInsightsAnalysis.ForwardPathComponents[].Explanations[].VpnConnection',
      not(NIA),
    ],
    [
      'AWS::EC2::NetworkInsightsAnalysis.ForwardPathComponents[].RouteTableRoute.VpcPeeringConnectionId',
      not(ID),
    ],
    [
      'AWS::EC2::NetworkInsightsAnalysis.ReturnPathComponents[].Explanations[].LoadBalancerTarget',
      not(NIA),
    ],
    [
      'AWS::EC2::NetworkInsightsAnalysis.ReturnPathComponents[].Explanations[].LoadBalancerTargetGroup',
      not(NIA),
    ],
    [
      'AWS::EC2::NetworkInsightsAnalysis.ReturnPathComponents[].Explanations[].LoadBalancerTargetGroups',
      not(NIA),
    ],
    [
      'AWS::EC2::NetworkInsightsAnalysis.ReturnPathComponents[].Explanations[].LoadBalancerTargetPort',
      not(NUMBER),
    ],
    [
      'AWS::EC2::NetworkInsightsAnalysis.ReturnPathComponents[].Explanations[].RouteTableRoute.VpcPeeringConnectionId',
      not(ID),
    ],
    [
      'AWS::EC2::NetworkInsightsAnalysis.ReturnPathComponents[].Explanations[].VpcPeeringConnection',
      not(NIA),
    ],
    [
      'AWS::EC2::NetworkInsightsAnalysis.ReturnPathComponents[].Explanations[].VpnConnection',
      not(NIA),
    ],
    [
      'AWS::EC2::NetworkInsightsAnalysis.ReturnPathComponents[].RouteTableRoute.VpcPeeringConnectionId',
      not(ID),
    ],
    ['AWS::EC2::NetworkInterface.PrimaryPrivateIpAddress', not(IP)],
    ['AWS::EC2::NetworkInterface.SecondaryPrivateIpAddresses', not(IP)],
    ['AWS::EC2::Snapshot.KmsKeyId', not(ID)],
    [
      'AWS::EC2::VPC.VpcEncryptionControl.ResourceExclusions.VirtualPrivateGateway',
      not('an encryption-control exclusion setting'),
    ],
    [
      'AWS::EC2::VPCEncryptionControl.ResourceExclusions.VirtualPrivateGateway',
      not('an encryption-control exclusion setting'),
    ],
    ['AWS::EC2::VPCEndpointConnectionNotification.VPCEndpointConnectionNotificationId', not(ID)],
    ['AWS::EC2::VPCEndpointService.PrivateDnsNameConfiguration.Value', credential(VERIFY)],
    ['AWS::EC2::VPNConnection.VpnConnectionId', not(ID)],
    [
      'AWS::ECS::ExpressGatewayService.ActiveConfigurations[].PrimaryContainer.Environment[].Value',
      not(
        'a plaintext environment value the template declares; secrets go through Secrets[].ValueFrom'
      ),
    ],
    [
      'AWS::ECS::ExpressGatewayService.ActiveConfigurations[].PrimaryContainer.RepositoryCredentials',
      not("a struct holding only the registry secret's ARN"),
    ],
    [
      'AWS::ECS::ExpressGatewayService.ActiveConfigurations[].PrimaryContainer.RepositoryCredentials.CredentialsParameter',
      not("the registry credentials secret's ARN"),
    ],
    [
      'AWS::ECS::ExpressGatewayService.ActiveConfigurations[].PrimaryContainer.Secrets',
      not('name / ARN pairs pointing at secrets, not their values'),
    ],
    [
      'AWS::ECS::ExpressGatewayService.ActiveConfigurations[].PrimaryContainer.Secrets[].ValueFrom',
      not('the ARN of the secret or parameter, not its value'),
    ],
    [
      'AWS::ECS::ExpressGatewayService.ActiveConfigurations[].ScalingTarget.AutoScalingTargetValue',
      not(NUMBER),
    ],
    ['AWS::ECS::ExpressGatewayService.ECSManagedResourceArns.IngressPath.CertificateArn', not(ARN)],
    [
      'AWS::EKS::Cluster.CertificateAuthorityData',
      not("the cluster CA's public certificate (kubeconfig certificate-authority-data)"),
    ],
    ['AWS::EKS::Cluster.EncryptionConfigKeyArn', not(ARN)],
    ['AWS::ElasticLoadBalancingProxy::CertificateAssociation.CertificateId', not(ID)],
    ['AWS::ElasticLoadBalancingV2::TrustStore.NumberOfCaCertificates', not(NUMBER)],
    ['AWS::EMRContainers::Endpoint.AuthProxyUrl', not("the managed endpoint's proxy URL")],
    [
      'AWS::EMRContainers::Endpoint.CertificateAuthority',
      not("a struct of the endpoint's CA certificate ARN and public certificate data"),
    ],
    ['AWS::EMRContainers::Endpoint.CertificateAuthority.CertificateArn', not(ARN)],
    ['AWS::EMRContainers::Endpoint.CertificateAuthority.CertificateData', not(CERT)],
    ['AWS::Events::Connection.SecretArn', not(ARN)],
    ['AWS::EventsV2::EventSource.Details.WebhookDetails.SecretArn', not(ARN)],
    [
      'AWS::EVS::Environment.Credentials',
      not("a list of secret ARNs for the environment's credentials, not the credentials"),
    ],
    [
      'AWS::FSx::ClusterPeer.AuthenticationStatus',
      not('a struct of the authentication state and method in use'),
    ],
    ['AWS::EVS::Environment.Credentials[].SecretArn', not(ARN)],
    ['AWS::Glue::ConnectionType.ConnectionTypeArn', not(ARN)],
    ['AWS::Glue::Partition.IdentifierPartitionInputValues', not("the partition's key values")],
    [
      'AWS::GroundStation::DataflowEndpointGroupV2.EndpointDetails[].DownlinkAwsGroundStationAgentEndpoint.DataflowDetails.AgentConnectionDetails',
      not('agent addresses and port ranges'),
    ],
    [
      'AWS::GroundStation::DataflowEndpointGroupV2.EndpointDetails[].UplinkAwsGroundStationAgentEndpoint.DataflowDetails.AgentConnectionDetails',
      not('agent addresses and port ranges'),
    ],
    ['AWS::IAM::AccessKey.SecretAccessKey', credential('the IAM secret access key')],
    ['AWS::InspectorV2::CodeSecurityIntegration.AuthorizationUrl', credential(AUTHURL)],
    ['AWS::Interconnect::Connection.ConnectionId', not(ID)],
    [
      'AWS::IoT::DomainConfiguration.ServerCertificates',
      not('server certificate ARNs and statuses'),
    ],
    ['AWS::IoT::DomainConfiguration.ServerCertificates[].ServerCertificateArn', not(ARN)],
    ['AWS::IoT::DomainConfiguration.ServerCertificates[].ServerCertificateStatus', not(STATUS)],
    [
      'AWS::IoT::DomainConfiguration.ServerCertificates[].ServerCertificateStatusDetail',
      not(STATUS),
    ],
    [
      'AWS::IVS::IngestConfiguration.StreamKey',
      credential('the RTMP(S) ingest stream key; whoever holds it can broadcast to the stage'),
    ],
    [
      'AWS::IVS::StreamKey.Value',
      credential('the stream key itself; whoever holds it can broadcast to the channel'),
    ],
    [
      'AWS::KinesisAnalyticsV2::Snapshot.SnapshotSourceDescription.S3PrefixLocation.KeyPrefix',
      not(S3PREFIX),
    ],
    ['AWS::KMS::Key.KeyId', not(ID)],
    ['AWS::KMS::ReplicaKey.KeyId', not(ID)],
    ['AWS::Lambda::WebFunctionEndpoint.RegionalEndpoints{}.AuthType', not(ENUM)],
    ['AWS::LicenseManager::ReportGenerator.S3Location.KeyPrefix', not(S3PREFIX)],
    ['AWS::Lightsail::Certificate.CertificateArn', not(ARN)],
    ['AWS::Lightsail::Instance.PrivateIpAddress', not(IP)],
    ['AWS::Lightsail::Instance.SshKeyName', not(NAME)],
    ['AWS::Lightsail::KeyPair.KeyPairArn', not(ARN)],
    ['AWS::Lightsail::LoadBalancerTlsCertificate.LoadBalancerTlsCertificateArn', not(ARN)],
    ['AWS::Location::APIKey.KeyArn', not(ARN)],
    [
      'AWS::ManagedBlockchain::Accessor.BillingToken',
      credential('the accessor token that authenticates Ethereum API calls to the node'),
    ],
    ['AWS::MediaConnect::DestinationEndpoint.ConnectionState', not(STATUS)],
    ['AWS::MediaConnect::SourceEndpoint.ConnectionState', not(STATUS)],
    ['AWS::MediaLive::Node.ConnectionState', not(STATUS)],
    ['AWS::NeptuneGraph::GraphSnapshot.KmsKeyIdentifier', not(ID)],
    ['AWS::NeptuneGraph::PrivateGraphEndpoint.PrivateGraphEndpointIdentifier', not(ID)],
    ['AWS::NetworkManager::Connection.ConnectionArn', not(ARN)],
    ['AWS::NetworkManager::Connection.ConnectionId', not(ID)],
    ['AWS::NimbleStudio::StreamingImage.EncryptionConfiguration.KeyArn', not(ARN)],
    ['AWS::NimbleStudio::StreamingImage.EncryptionConfiguration.KeyType', not(ENUM)],
    [
      'AWS::ODB::AutonomousDatabase.ConnectionStringDetails',
      not(
        'Oracle connect descriptors (host, port, service name, TLS settings); no user or password'
      ),
    ],
    [
      'AWS::ODB::AutonomousDatabase.ConnectionUrls',
      not(
        'Autonomous Database tool URLs (APEX, ORDS, SQL Developer Web, ...); no embedded credential'
      ),
    ],
    ['AWS::ODB::AutonomousDatabase.PrivateEndpoint', not(IP)],
    ['AWS::ODB::CloudAutonomousVmCluster.ExadataStorageInTBsLowestScaledValue', not(NUMBER)],
    ['AWS::ODB::CloudAutonomousVmCluster.MaxAcdsLowestScaledValue', not(NUMBER)],
    ['AWS::ODB::OdbPeeringConnection.OdbPeeringConnectionArn', not(ARN)],
    ['AWS::ODB::OdbPeeringConnection.OdbPeeringConnectionId', not(ID)],
    ['AWS::OpenSearchServerless::Collection.KmsKeyArn', not(ARN)],
    ['AWS::OpenSearchService::Domain.AdvancedSecurityOptions.AnonymousAuthDisableDate', not(TIME)],
    ['AWS::OpsWorks::Instance.PrivateDnsName', not(IP)],
    ['AWS::OpsWorks::Instance.PrivateIp', not(IP)],
    ['AWS::PaymentCryptography::Key.KeyIdentifier', not(ID)],
    ['AWS::PaymentCryptography::Key.KeyOrigin', not(ENUM)],
    ['AWS::PaymentCryptography::Key.KeyState', not(STATUS)],
    ['AWS::PaymentCryptography::Key.ReplicationStatus{}.KmsEncryptionKeyArn', not(ARN)],
    ['AWS::PaymentCryptography::Key.ReplicationStatus{}.KmsEncryptionKeyId', not(ID)],
    ['AWS::PCS::Cluster.Endpoints[].PrivateIpAddress', not(IP)],
    ['AWS::PinpointEmail::Identity.IdentityDNSRecordValue1', not(DKIM)],
    ['AWS::PinpointEmail::Identity.IdentityDNSRecordValue2', not(DKIM)],
    ['AWS::PinpointEmail::Identity.IdentityDNSRecordValue3', not(DKIM)],
    [
      'AWS::QuickSight::Theme.Version.Configuration.Typography.LegendValueFontConfiguration',
      not('a font setting'),
    ],
    ['AWS::RDS::ClusterSnapshot.IAMDatabaseAuthenticationEnabled', not(FLAG)],
    ['AWS::RDS::ClusterSnapshot.KmsKeyId', not(ID)],
    ['AWS::RDS::DBCluster.MasterUserSecret.SecretArn', not(ARN)],
    ['AWS::RDS::DBInstance.CertificateDetails', not("the server CA's identifier and expiry")],
    ['AWS::RDS::DBInstance.MasterUserSecret.SecretArn', not(ARN)],
    ['AWS::RDS::DBSnapshot.IAMDatabaseAuthenticationEnabled', not(FLAG)],
    ['AWS::RDS::DBSnapshot.KmsKeyId', not(ID)],
    ['AWS::Redshift::Cluster.MasterPasswordSecretArn', not(ARN)],
    ['AWS::Redshift::EndpointAccess.VpcEndpoint.NetworkInterfaces[].PrivateIpAddress', not(IP)],
    ['AWS::Redshift::EndpointAuthorization.AuthorizeTime', not(TIME)],
    ['AWS::Redshift::Snapshot.KmsKeyId', not(ID)],
    ['AWS::RedshiftServerless::Namespace.Namespace.AdminPasswordSecretArn', not(ARN)],
    ['AWS::RedshiftServerless::Namespace.Namespace.AdminPasswordSecretKmsKeyId', not(ID)],
    ['AWS::RedshiftServerless::Namespace.Namespace.KmsKeyId', not(ID)],
    ['AWS::RedshiftServerless::Snapshot.Snapshot.KmsKeyId', not(ID)],
    [
      'AWS::RedshiftServerless::Workgroup.Workgroup.ConfigParameters[].ParameterKey',
      not('a session setting name'),
    ],
    [
      'AWS::RedshiftServerless::Workgroup.Workgroup.ConfigParameters[].ParameterValue',
      not('a session setting value'),
    ],
    [
      'AWS::RedshiftServerless::Workgroup.Workgroup.Endpoint.VpcEndpoints[].NetworkInterfaces[].PrivateIpAddress',
      not(IP),
    ],
    ['AWS::ResilienceHubV2::Service.EffectivePolicyValues', not(POLICY)],
    ['AWS::ResilienceHubV2::Service.EffectivePolicyValues.AvailabilitySlo.Value', not(POLICY)],
    ['AWS::ResilienceHubV2::Service.EffectivePolicyValues.MultiAzDrApproach.Value', not(POLICY)],
    ['AWS::ResilienceHubV2::Service.EffectivePolicyValues.MultiAzRpo.Value', not(POLICY)],
    ['AWS::ResilienceHubV2::Service.EffectivePolicyValues.MultiAzRto.Value', not(POLICY)],
    [
      'AWS::ResilienceHubV2::Service.EffectivePolicyValues.MultiRegionDrApproach.Value',
      not(POLICY),
    ],
    ['AWS::ResilienceHubV2::Service.EffectivePolicyValues.MultiRegionRpo.Value', not(POLICY)],
    ['AWS::ResilienceHubV2::Service.EffectivePolicyValues.MultiRegionRto.Value', not(POLICY)],
    [
      'AWS::Route53GlobalResolver::AccessToken.AccessTokenId',
      not("the access token's id; the token is the Value attribute"),
    ],
    [
      'AWS::Route53GlobalResolver::AccessToken.Value',
      credential('the DNS resolver access token clients present to use the resolver'),
    ],
    [
      'AWS::Route53Profiles::Profile.ClientToken',
      not("the create call's idempotency token, which authorizes nothing"),
    ],
    ['AWS::RTBFabric::ResponderGateway.CertificateAssociationStatus', not(STATUS)],
    [
      'AWS::S3ObjectLambda::AccessPoint.Alias.Value',
      not('the access point alias, a bucket-style name'),
    ],
    [
      'AWS::S3Tables::Table.VersionToken',
      not('an optimistic-concurrency version marker, which authorizes nothing'),
    ],
    ['AWS::SecurityAgent::PrivateConnection.CertificateExpiryTime', not(TIME)],
    ['AWS::SecurityAgent::TargetDomain.VerificationDetails.DnsTxt.Token', credential(VERIFY)],
    ['AWS::SecurityAgent::TargetDomain.VerificationDetails.HttpRoute.Token', credential(VERIFY)],
    ['AWS::ServerlessRepo::Application.IsVerifiedAuthor', not(FLAG)],
    [
      'AWS::ServiceCatalogAppRegistry::Application.ApplicationTagKey',
      not("the application tag's key"),
    ],
    [
      'AWS::ServiceCatalogAppRegistry::Application.ApplicationTagValue',
      not("the application tag's value"),
    ],
    ['AWS::SES::EmailIdentity.DkimDNSTokenName1', not(DKIM)],
    ['AWS::SES::EmailIdentity.DkimDNSTokenName2', not(DKIM)],
    ['AWS::SES::EmailIdentity.DkimDNSTokenName3', not(DKIM)],
    ['AWS::SES::EmailIdentity.DkimDNSTokenValue1', not(DKIM)],
    ['AWS::SES::EmailIdentity.DkimDNSTokenValue2', not(DKIM)],
    ['AWS::SES::EmailIdentity.DkimDNSTokenValue3', not(DKIM)],
    [
      'AWS::SSM::Parameter.Value',
      not(
        "a String / StringList parameter's value (CloudFormation creates no SecureString). The provider records the RESOLVED value, so a secret reaches it only from a NoEcho parameter, a dynamic reference or another credential, whose own masking covers it"
      ),
    ],
    ['AWS::SSO::TrustedTokenIssuer.TrustedTokenIssuerArn', not(ARN)],
    ['AWS::Timestream::InfluxDBBackup.InfluxAuthParametersSecretArn', not(ARN)],
    ['AWS::Timestream::InfluxDBBackup.KmsKeyId', not(ID)],
    ['AWS::Timestream::InfluxDBCluster.InfluxAuthParametersSecretArn', not(ARN)],
    ['AWS::Timestream::InfluxDBInstance.InfluxAuthParametersSecretArn', not(ARN)],
    ['AWS::Timestream::ScheduledQuery.SQKmsKeyId', not(ID)],
    ['AWS::Transfer::Certificate.CertificateId', not(ID)],
    ['AWS::Transfer::HostKey.HostKeyFingerprint', not("the public host key's fingerprint")],
    ['AWS::Transfer::HostKey.HostKeyId', not(ID)],
    [
      'AWS::Transfer::HostKey.SecretId',
      not('the ARN of the secret that holds the host key, not the key'),
    ],
    [
      'AWS::VerifiedPermissions::PolicyStore.EncryptionState.KmsEncryptionState.Key',
      not('the KMS key ARN, not key material'),
    ],
    ['AWS::VpcLattice::DomainVerification.TxtMethodConfig.value', credential(VERIFY)],
    ['AWS::WorkSpaces::ConnectionAlias.Associations[].ConnectionIdentifier', not(ID)],
    ['AWS::WorkSpaces::ConnectionAlias.ConnectionAliasState', not(STATUS)],
    // Free-form map / json values (`<map>@path` / `<json>@path`): keys no name
    // check can see, so each one is judged as a whole.
    ['AWS::ARCRegionSwitch::Plan.<map>@HealthChecksForPlan', not('health check ids by plan step')],
    [
      'AWS::Bedrock::FlowVersion.<json>@Definition.Nodes[].Configuration.Collector',
      not(OPAQUE_MODEL),
    ],
    ['AWS::Bedrock::FlowVersion.<json>@Definition.Nodes[].Configuration.Input', not(OPAQUE_MODEL)],
    [
      'AWS::Bedrock::FlowVersion.<json>@Definition.Nodes[].Configuration.Iterator',
      not(OPAQUE_MODEL),
    ],
    [
      'AWS::Bedrock::FlowVersion.<json>@Definition.Nodes[].Configuration.KnowledgeBase.OrchestrationConfiguration.AdditionalModelRequestFields',
      not(OPAQUE_MODEL),
    ],
    [
      'AWS::Bedrock::FlowVersion.<json>@Definition.Nodes[].Configuration.KnowledgeBase.RerankingConfiguration.BedrockRerankingConfiguration.ModelConfiguration.AdditionalModelRequestFields',
      not(OPAQUE_MODEL),
    ],
    [
      'AWS::Bedrock::FlowVersion.<json>@Definition.Nodes[].Configuration.LoopInput',
      not(OPAQUE_MODEL),
    ],
    ['AWS::Bedrock::FlowVersion.<json>@Definition.Nodes[].Configuration.Output', not(OPAQUE_MODEL)],
    [
      'AWS::Bedrock::PromptVersion.<json>@Variants[].AdditionalModelRequestFields',
      not(OPAQUE_MODEL),
    ],
    [
      'AWS::Bedrock::PromptVersion.<json>@Variants[].TemplateConfiguration.Chat.ToolConfiguration.ToolChoice.Any',
      not(OPAQUE_MODEL),
    ],
    [
      'AWS::Bedrock::PromptVersion.<json>@Variants[].TemplateConfiguration.Chat.ToolConfiguration.ToolChoice.Auto',
      not(OPAQUE_MODEL),
    ],
    [
      'AWS::Bedrock::PromptVersion.<json>@Variants[].TemplateConfiguration.Chat.ToolConfiguration.Tools[].ToolSpec.InputSchema.Json',
      not(OPAQUE_MODEL),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.<map>@Oauth2ProviderConfigOutput.PrivateEndpoint.ManagedVpcResource.Tags',
      not(OPAQUE_TAGS),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.<map>@Oauth2ProviderConfigOutput.PrivateEndpointOverrides[].PrivateEndpoint.ManagedVpcResource.Tags',
      not(OPAQUE_TAGS),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.<map>@Oauth2ProviderConfigOutput.PrivateKeyJwtConfig.AdditionalHeaderClaims',
      not('extra JWT header claims (configuration); the signing key is held apart in KMS'),
    ],
    [
      'AWS::BedrockAgentCore::OAuth2CredentialProvider.<map>@Oauth2ProviderConfigOutput.PrivateKeyJwtConfig.AdditionalPayloadClaims',
      not('extra JWT payload claims (configuration); the signing key is held apart in KMS'),
    ],
    [
      'AWS::CleanRooms::IdNamespaceAssociation.<json>@InputReferenceProperties.IdMappingWorkflowsSupported[]',
      not('supported ID mapping workflow descriptors'),
    ],
    [
      'AWS::CloudFormation::WaitCondition.<json>@Data',
      credential("the signals' Data, free text a signaller chose; unsure, so held as a credential"),
    ],
    ['AWS::CloudHSM::Cluster.<map>@SubnetMapping', not('Availability Zone to subnet id map')],
    [
      'AWS::CredentialBroker::CredentialProvider.<json>@ProviderConfiguration.OauthConfiguration.EncryptionConfiguration.ServiceManaged',
      not(SELECTOR),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.<json>@ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource.CredentialProviderSelf',
      not(SELECTOR),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.<json>@ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource.IamIdentityCenter',
      not(SELECTOR),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.<json>@ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CognitoConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.NoClient',
      not(SELECTOR),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.<json>@ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource.CredentialProviderSelf',
      not(SELECTOR),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.<json>@ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource.IamIdentityCenter',
      not(SELECTOR),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.<json>@ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.CustomConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.NoClient',
      not(SELECTOR),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.<json>@ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource.CredentialProviderSelf',
      not(SELECTOR),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.<json>@ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource.IamIdentityCenter',
      not(SELECTOR),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.<json>@ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.MicrosoftConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.NoClient',
      not(SELECTOR),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.<json>@ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource.CredentialProviderSelf',
      not(SELECTOR),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.<json>@ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource.IamIdentityCenter',
      not(SELECTOR),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.<json>@ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.OktaConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.NoClient',
      not(SELECTOR),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.<json>@ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource.CredentialProviderSelf',
      not(SELECTOR),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.<json>@ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.OnBehalfOfTokenExchangeConfiguration.SubjectTokenSource.IamIdentityCenter',
      not(SELECTOR),
    ],
    [
      'AWS::CredentialBroker::CredentialProvider.<json>@ProviderConfiguration.OauthConfiguration.VendorConfigurationOutput.SalesforceConfiguration.OnBehalfOfTokenExchangeConfiguration.TokenExchangeRequesterConfiguration.NoClient',
      not(SELECTOR),
    ],
    [
      'AWS::DevOpsAgent::Service.<map>@AccessibleResources[]',
      not('resource identifiers the agent may access'),
    ],
    [
      'AWS::DevOpsAgent::Service.<map>@AdditionalServiceDetails.MCPServerSigV4.CustomHeaders',
      credential('custom HTTP headers sent to the MCP server, which can carry an auth header'),
    ],
    [
      'AWS::Glue::Catalog.<map>@CatalogProperties.CustomProperties',
      not('catalog configuration properties'),
    ],
    ['AWS::IoTTwinMaker::ComponentType.<json>@Status.Error', not(OPAQUE_STATUS)],
    ['AWS::IoTTwinMaker::Entity.<json>@Status.Error', not(OPAQUE_STATUS)],
    [
      'AWS::IoTTwinMaker::Scene.<map>@GeneratedSceneMetadata',
      not('scene metadata the service generates'),
    ],
    [
      'AWS::IoTWireless::ServiceProfile.<map>@LoRaWANResponse',
      not('LoRaWAN service profile settings'),
    ],
    [
      'AWS::Lambda::WebFunctionEndpoint.<map>@RegionalEndpoints',
      not('regional endpoint URLs and auth type, no secret'),
    ],
    [
      'AWS::Macie::FindingsFilter.<json>@FindingsFilterListItems[]',
      not('findings filter summaries (ids, names, tags)'),
    ],
    [
      'AWS::MediaConnect::DestinationEndpoint.<json>@AssociatedResourceDetails.Standard',
      not('associated resource identifiers'),
    ],
    [
      'AWS::MediaConnect::RouterInput.<json>@StreamDetails.DestinationEndpoint',
      not('stream routing details (identifiers, addresses)'),
    ],
    [
      'AWS::MediaConnect::RouterInput.<json>@StreamDetails.MediaConnectFlow',
      not('stream routing details (identifiers, addresses)'),
    ],
    [
      'AWS::MediaConnect::RouterInput.<json>@StreamDetails.MediaLiveChannel',
      not('stream routing details (identifiers, addresses)'),
    ],
    [
      'AWS::MediaConnect::SourceEndpoint.<json>@AssociatedResourceDetails.Standard',
      not('associated resource identifiers'),
    ],
    ['AWS::MediaLive::SignalMap.<map>@FailedMediaResourceMap', not(OPAQUE_STATUS)],
    [
      'AWS::MediaLive::SignalMap.<map>@MediaResourceMap',
      not('discovered media resource names and ARNs'),
    ],
    ['AWS::Notifications::EventRule.<map>@StatusSummaryByRegion', not(OPAQUE_STATUS)],
    [
      'AWS::OpenSearchService::Domain.<map>@DomainEndpoints',
      not('domain endpoint host names by network type'),
    ],
    ['AWS::PaymentCryptography::Key.<map>@ReplicationStatus', not(OPAQUE_STATUS)],
    [
      'AWS::ServiceCatalog::CloudFormationProvisionedProduct.<map>@Outputs',
      credential(
        "the provisioned product's stack outputs, any of which may carry a secret; unsure, so held as a credential"
      ),
    ],
    [
      'AWS::SSMQuickSetup::ConfigurationManager.<map>@StatusSummaries[].StatusDetails',
      not(OPAQUE_STATUS),
    ],
    [
      'AWS::VerifiedPermissions::PolicyStore.<json>@EncryptionState.Default',
      not('a marker that the default (AWS-owned) key is used'),
    ],
    [
      'AWS::VerifiedPermissions::PolicyStore.<map>@EncryptionState.KmsEncryptionState.EncryptionContext',
      not('the KMS encryption context, non-secret by KMS design'),
    ],
  ]);
