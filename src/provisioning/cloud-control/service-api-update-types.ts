/** The types whose whole update cdkd can send to the service itself, as CloudFormation's calls do. */
import { isDeepStrictEqual } from 'node:util';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { pascalToCamelCaseKeys } from '../providers/agentcore-case-convert.js';
import { ENVIRONMENT_UPDATE } from './assurance-environment-update.js';
import type { ServiceField, ServiceUpdate } from './service-api-update.js';

type Model = Record<string, unknown>;

const isObject = (value: unknown): value is Model =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The algorithms a certificate authority limits to: `[]` for no limit, undefined for another shape. */
function keyAlgorithms(authority: unknown): readonly unknown[] | undefined {
  if (!isObject(authority)) return undefined;
  const { PublicCertificateAuthority: open, ...others } = authority;
  if (!isObject(open) || Object.keys(others).length > 0) return undefined;
  const { AllowedKeyAlgorithms: allowed = [], ...rest } = open;
  return Array.isArray(allowed) && Object.keys(rest).length === 0 ? allowed : undefined;
}

const ACME_ENDPOINT_UPDATE: ServiceUpdate = {
  resourceType: 'AWS::CertificateManager::AcmeEndpoint',
  noun: 'ACME endpoint',
  service: 'Certificate Manager',
  fields: new Map<string, ServiceField>([
    [
      'CertificateAuthority',
      {
        input: 'CertificateAuthority',
        removalFails: true,
        shape: (value) => (keyAlgorithms(value) === undefined ? undefined : value),
      },
    ],
    ['Contact', { input: 'Contact' }],
  ]),
  shows: (name, desired, live) => {
    if (name !== 'CertificateAuthority') return desired === live;
    const wanted = keyAlgorithms(desired) ?? [];
    // AWS keeps the limit a template drops, and reads an endpoint that never had one back without it.
    if (wanted.length === 0) return true;
    return isDeepStrictEqual([...wanted].sort(), [...(keyAlgorithms(live) ?? [])].sort());
  },
  open: async (region, AcmeEndpointArn) => {
    const { ACMClient, UpdateAcmeEndpointCommand } = await import('@aws-sdk/client-acm');
    const client = new ACMClient({ ...ambientClientDefaults(), region });
    return {
      client,
      send: (fields) => client.send(new UpdateAcmeEndpointCommand({ AcmeEndpointArn, ...fields })),
    };
  },
};

/**
 * The members each structure may hold. The SDK drops one it does not know there, so an update that
 * names one keeps the refusal.
 */
export const PROVIDER_CONFIGURATION_MEMBERS: Readonly<Record<string, string>> = {
  ProviderConfigurationInput: 'ApiKeyConfiguration OauthConfiguration',
  ApiKeyConfiguration: 'ApiKeySecretInput',
  ApiKeySecretInput: 'ApiKey ApiKeySecretReference',
  ApiKeySecretReference: 'JsonKey SecretId',
  OauthConfiguration:
    'AllowedGrantTypes AllowedSessionBindingUrls ProviderEncryptionConfiguration VendorConfigurationInput',
  ProviderEncryptionConfiguration: 'CustomerManaged InheritFromPool',
  CustomerManaged: 'KmsKeyIdentifier',
  VendorConfigurationInput:
    'AtlassianConfiguration CognitoConfiguration CustomConfiguration GithubConfiguration GoogleConfiguration LinkedinConfiguration MicrosoftConfiguration OktaConfiguration SalesforceConfiguration SlackConfiguration',
  AtlassianConfiguration: 'ClientAuthenticationConfiguration',
  CognitoConfiguration:
    'ClientAuthenticationConfiguration CognitoRegion OnBehalfOfTokenExchangeConfiguration UserPoolId',
  CustomConfiguration:
    'ClientAuthenticationConfiguration OauthDiscovery OnBehalfOfTokenExchangeConfiguration',
  GithubConfiguration: 'ClientAuthenticationConfiguration',
  GoogleConfiguration: 'ClientAuthenticationConfiguration',
  LinkedinConfiguration: 'ClientAuthenticationConfiguration',
  MicrosoftConfiguration:
    'ClientAuthenticationConfiguration OnBehalfOfTokenExchangeConfiguration TenantId',
  OktaConfiguration:
    'ClientAuthenticationConfiguration OktaDomain OnBehalfOfTokenExchangeConfiguration',
  SalesforceConfiguration:
    'ClientAuthenticationConfiguration InstanceUrl OnBehalfOfTokenExchangeConfiguration',
  SlackConfiguration: 'ClientAuthenticationConfiguration',
  ClientAuthenticationConfiguration: 'ClientAuthenticationMethod ClientId ClientSecret',
  ClientSecret: 'ClientSecret ClientSecretReference',
  ClientSecretReference: 'JsonKey SecretId',
  OauthDiscovery: 'AuthorizationServerMetadata DiscoveryUrl',
  AuthorizationServerMetadata: 'AuthorizationEndpoint Issuer TokenEndpoint',
  OnBehalfOfTokenExchangeConfiguration:
    'SubjectTokenSource TokenExchangeActorConfiguration TokenExchangeRequesterConfiguration',
  SubjectTokenSource: 'CredentialProvider CredentialProviderSelf IamIdentityCenter',
  TokenExchangeActorConfiguration: 'ActorTokenContent ActorTokenScopes',
  TokenExchangeRequesterConfiguration: 'NoClient RequesterClientAuthenticationConfiguration',
  RequesterClientAuthenticationConfiguration: 'ClientAuthenticationMethod ClientId ClientSecret',
  CredentialProviderSelf: '',
  IamIdentityCenter: '',
  InheritFromPool: '',
  NoClient: '',
};
/** The members that hold a list of scalars. Each other one not above holds one scalar. */
export const PROVIDER_CONFIGURATION_LISTS: readonly string[] = [
  'ActorTokenScopes',
  'AllowedGrantTypes',
  'AllowedSessionBindingUrls',
];

function holdsOnlyKnownMembers(value: unknown, name: string, parent?: string): boolean {
  // Inside `ClientSecret`, the member of the same name is the text itself.
  const members = name === parent ? undefined : PROVIDER_CONFIGURATION_MEMBERS[name];
  if (members === undefined) {
    if (PROVIDER_CONFIGURATION_LISTS.includes(name) !== Array.isArray(value)) return false;
    return ![value].flat().some((item) => typeof item === 'object');
  }
  if (!isObject(value)) return false;
  const known = members === '' ? [] : members.split(' ');
  return Object.entries(value).every(
    ([member, below]) => known.includes(member) && holdsOnlyKnownMembers(below, member, name)
  );
}

const CREDENTIAL_PROVIDER_UPDATE: ServiceUpdate = {
  resourceType: 'AWS::CredentialBroker::CredentialProvider',
  noun: 'credential provider',
  service: 'Credential Broker',
  fields: new Map<string, ServiceField>([
    ['Name', { input: 'name', removalFails: true }],
    [
      // Write-only, so Cloud Control's patch adds it to every update, and CloudFormation sends it too.
      'ProviderConfigurationInput',
      {
        input: 'providerConfigurationInput',
        removalFails: true,
        secret: true,
        shape: (value) =>
          isObject(value) && holdsOnlyKnownMembers(value, 'ProviderConfigurationInput')
            ? pascalToCamelCaseKeys(value)
            : undefined,
        keptMembers: [['OauthConfiguration', 'AllowedGrantTypes']],
      },
    ],
  ]),
  // AWS never reads the configuration back; the provider's status answers for it.
  shows: (name, desired, live) => name === 'ProviderConfigurationInput' || desired === live,
  progress: ({ Status }) =>
    Status === 'FAILED' ? 'failed' : Status === 'READY' ? 'done' : 'running',
  answer: (response) => ({ Status: (response as { status?: unknown } | undefined)?.status }),
  open: async (region, arn) => {
    const { CredentialBrokerControlClient, UpdateCredentialProviderCommand } =
      await import('@aws-sdk/client-credentialbroker-control');
    const client = new CredentialBrokerControlClient({ ...ambientClientDefaults(), region });
    const ids = {
      // Each accepts the ARN; the pool's is the provider's without its last part.
      credentialProviderPoolIdentifier: arn.replace(/\/credentialprovider\/[^/]*$/, ''),
      credentialProviderIdentifier: arn,
    };
    return {
      client,
      send: (fields) => client.send(new UpdateCredentialProviderCommand({ ...ids, ...fields })),
    };
  },
};

const DATASET_ARN = /:instance\/([^/]+)\/namespaces\/([^/]+)\/datasets\/([^/]+)$/;

const DATASET_UPDATE: ServiceUpdate = {
  resourceType: 'AWS::SCN::Dataset',
  noun: 'dataset',
  service: 'Supply Chain',
  fields: new Map<string, ServiceField>([
    ['Description', { input: 'description', removalFails: true }],
  ]),
  shows: (_, desired, live) => desired === live,
  open: async (region, arn) => {
    const [, instanceId, namespace, name] = DATASET_ARN.exec(arn) ?? [];
    const { SupplyChainClient, UpdateDataLakeDatasetCommand } =
      await import('@aws-sdk/client-supplychain');
    const client = new SupplyChainClient({ ...ambientClientDefaults(), region });
    return {
      client,
      send: (fields) =>
        client.send(new UpdateDataLakeDatasetCommand({ instanceId, namespace, name, ...fields })),
    };
  },
};

export const SERVICE_UPDATES: ReadonlyMap<string, ServiceUpdate> = new Map(
  [ENVIRONMENT_UPDATE, ACME_ENDPOINT_UPDATE, CREDENTIAL_PROVIDER_UPDATE, DATASET_UPDATE].map(
    (update) => [update.resourceType, update]
  )
);
