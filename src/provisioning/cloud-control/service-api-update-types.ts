/** The types whose whole update cdkd can send to the service itself, as CloudFormation's calls do. */
import { isDeepStrictEqual } from 'node:util';
import type { ModuleConfiguration } from '@aws-sdk/client-rtbfabric';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import {
  camelToPascalCaseKeys,
  pascalToCamelCaseKeys,
} from '../providers/agentcore-case-convert.js';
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

/** A scalar, a list of one shape, or the members a structure may hold. */
export type LinkShape = 'scalar' | readonly [LinkShape] | { readonly [member: string]: LinkShape };

/** The SDK drops a member it does not know, so an update that names one keeps the refusal. */
export const LINK_MODULE_SHAPE: LinkShape = {
  Name: 'scalar',
  Version: 'scalar',
  DependsOn: ['scalar'],
  ModuleParameters: {
    NoBid: { Reason: 'scalar', ReasonCode: 'scalar', PassThroughPercentage: 'scalar' },
    OpenRtbAttribute: {
      FilterType: 'scalar',
      FilterConfiguration: [{ Criteria: [{ Path: 'scalar', Values: ['scalar'] }] }],
      Action: {
        NoBid: { NoBidReasonCode: 'scalar' },
        HeaderTag: { Name: 'scalar', Value: 'scalar' },
      },
      HoldbackPercentage: 'scalar',
    },
  },
};

function fits(shape: LinkShape, value: unknown): boolean {
  if (shape === 'scalar') return value !== null && value !== undefined && typeof value !== 'object';
  if (Array.isArray(shape)) {
    return Array.isArray(value) && value.every((item) => fits(shape[0] as LinkShape, item));
  }
  const members = shape as Readonly<Record<string, LinkShape>>;
  return (
    isObject(value) &&
    Object.entries(value).every(
      ([name, below]) => Object.hasOwn(members, name) && fits(members[name]!, below)
    )
  );
}

/** The two sampling rates; undefined for another shape. */
function logSampling(value: unknown): Model | undefined {
  const rates: LinkShape = { ErrorLog: 'scalar', FilterLog: 'scalar' };
  const whole = { ApplicationLogs: { LinkApplicationLogSampling: rates } };
  if (!fits(whole, value)) return undefined;
  const { ApplicationLogs: logs } = value as { ApplicationLogs?: Model };
  return logs?.['LinkApplicationLogSampling'] as Model | undefined;
}

/** Nothing, or what AWS can show for a member nobody set. */
function isBlank(value: unknown): boolean {
  if (typeof value === 'object' && value !== null) return Object.values(value).every(isBlank);
  return [undefined, null, '', 0, false].includes(value as undefined);
}

/**
 * Whether AWS holds every sent member; it adds others, keeps rates as 32-bit floats. A member of
 * `was` that `sent` drops must be blank.
 */
function holds(sent: unknown, live: unknown, was?: unknown): boolean {
  if (typeof sent === 'number' && typeof live === 'number') {
    return Math.fround(sent) === Math.fround(live);
  }
  if (Array.isArray(sent)) {
    const held: unknown[] = Array.isArray(live) ? live : [];
    return sent.length === held.length && sent.every((item, i) => holds(item, held[i], Array.isArray(was) ? (was as unknown[])[i] : undefined)); // prettier-ignore
  }
  if (isObject(sent)) {
    if (!isObject(live)) return false;
    const old = isObject(was) ? was : {};
    return (
      Object.entries(sent).every(([name, item]) => holds(item, live[name], old[name])) &&
      Object.keys(old).every((name) => Object.hasOwn(sent, name) || isBlank(live[name]))
    );
  }
  return sent === live;
}

const LINK_ARN = /:gateway\/([^/]+)\/link\/([^/]+)$/;

function linkIds(arn: string): { gatewayId: string | undefined; linkId: string | undefined } {
  const [, gatewayId, linkId] = LINK_ARN.exec(arn) ?? [];
  return { gatewayId, linkId };
}

const LINK_UPDATE: ServiceUpdate = {
  resourceType: 'AWS::RTBFabric::Link',
  noun: 'link',
  service: 'RTB Fabric',
  fields: new Map<string, ServiceField>([
    [
      'LinkLogSettings',
      {
        input: 'logSettings',
        removalFails: true,
        shape: (value) => {
          const sampling = logSampling(value);
          return sampling && { applicationLogs: { sampling: pascalToCamelCaseKeys(sampling) } };
        },
      },
    ],
    [
      'ModuleConfigurationList',
      {
        input: 'modules',
        cleared: [],
        skipUnchanged: true,
        shape: (value) =>
          fits([LINK_MODULE_SHAPE], value) ? pascalToCamelCaseKeys(value) : undefined,
      },
    ],
  ]),
  fixed: ['GatewayId', 'HttpResponderAllowed', 'LinkAttributes', 'PeerGatewayId'],
  namedList: 'ModuleConfigurationList',
  // Without a list the link has no modules.
  shows: (_name, desired, live, previous) => {
    const before = Array.isArray(previous) ? (previous as Model[]) : [];
    const paired = Array.isArray(desired)
      ? (desired as Model[]).map(({ Name }) => before.find((module) => module['Name'] === Name))
      : previous;
    return holds(desired ?? [], live, paired);
  },
  progress: ({ LinkStatus }) =>
    LinkStatus === 'FAILED' ? 'failed' : LinkStatus === 'PENDING_UPDATE' ? 'running' : 'done',
  open: async (region, arn) => {
    const { RTBFabricClient, UpdateLinkCommand, UpdateLinkModuleFlowCommand } =
      await import('@aws-sdk/client-rtbfabric');
    const client = new RTBFabricClient({ ...ambientClientDefaults(), region });
    const ids = linkIds(arn);
    return {
      client,
      send: (fields) =>
        Object.hasOwn(fields, 'modules')
          ? client.send(
              new UpdateLinkModuleFlowCommand({
                ...ids,
                modules: fields['modules'] as ModuleConfiguration[],
              })
            )
          : client.send(new UpdateLinkCommand({ ...ids, ...fields })),
    };
  },
  openRead: async (region, arn) => {
    const { RTBFabricClient, GetLinkCommand } = await import('@aws-sdk/client-rtbfabric');
    const client = new RTBFabricClient({ ...ambientClientDefaults(), region });
    return {
      client,
      read: async () => {
        const link = await client.send(new GetLinkCommand(linkIds(arn)));
        const sampling = link.logSettings?.applicationLogs?.sampling;
        return {
          LinkStatus: link.status,
          LinkLogSettings: {
            ApplicationLogs: { LinkApplicationLogSampling: camelToPascalCaseKeys(sampling) },
          },
          ModuleConfigurationList: camelToPascalCaseKeys(link.flowModules ?? []),
        };
      },
    };
  },
};

export const SERVICE_UPDATES: ReadonlyMap<string, ServiceUpdate> = new Map(
  [
    ENVIRONMENT_UPDATE,
    ACME_ENDPOINT_UPDATE,
    CREDENTIAL_PROVIDER_UPDATE,
    DATASET_UPDATE,
    LINK_UPDATE,
  ].map((update) => [update.resourceType, update])
);
