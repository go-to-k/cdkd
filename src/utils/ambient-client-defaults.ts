/**
 * Spread first at SDK client sites outside AwsClients: adds the active profile/credentials; a
 * cached client keeps its first identity.
 */

import { awsClientDefaults, type AwsClientDefaults } from './aws-client-defaults.js';
import { getAwsClients, type AwsClientConfig } from './aws-clients.js';

export type CredentialConfig = Omit<AwsClientConfig, 'region'>;

export type AmbientClientDefaults = Omit<AwsClientDefaults, 'credentials'> & {
  profile?: string;
  credentials?:
    | NonNullable<AwsClientDefaults['credentials']>
    | NonNullable<AwsClientConfig['credentials']>;
};

export function ambientCredentialConfig(): CredentialConfig {
  const active = getAwsClients() as { credentialConfig?: CredentialConfig } | undefined;
  return active?.credentialConfig ?? {};
}

export function clientDefaultsFor(
  credentialConfig: CredentialConfig,
  ignoreAssumedRole?: boolean
): AmbientClientDefaults {
  return {
    ...awsClientDefaults({
      profile: credentialConfig.profile,
      ...(ignoreAssumedRole !== undefined && { ignoreAssumedRole }),
    }),
    ...(credentialConfig.profile && { profile: credentialConfig.profile }),
    ...(credentialConfig.credentials && { credentials: { ...credentialConfig.credentials } }),
  };
}

export function ambientClientDefaults(): AmbientClientDefaults {
  return clientDefaultsFor(ambientCredentialConfig());
}

/** Cache key for an identity: never include the secret key or session token, and do not log it. */
export function credentialFingerprint(credentialConfig: CredentialConfig): string {
  return JSON.stringify([
    credentialConfig.profile ?? null,
    credentialConfig.credentials?.accessKeyId ?? null,
  ]);
}
