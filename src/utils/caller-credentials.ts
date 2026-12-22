/**
 * `--role-arn` overwrites the credential env vars; emulated containers must get the caller's
 * pre-assume credentials or none, never the role's.
 */

import {
  getAssumedRoleCredentials,
  getPreAssumeEnvCredentials,
  type CallerEnvCredentials,
} from './aws-client-defaults.js';

/** Every credential-forwarding site must spread this array, not a local copy. */
export const AWS_CREDENTIAL_ENV_KEYS = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
] as const;

export function readEnvCredentials(
  source: NodeJS.ProcessEnv = process.env
): CallerEnvCredentials | undefined {
  const accessKeyId = source['AWS_ACCESS_KEY_ID'];
  const secretAccessKey = source['AWS_SECRET_ACCESS_KEY'];
  if (!accessKeyId || !secretAccessKey) return undefined;
  const sessionToken = source['AWS_SESSION_TOKEN'];
  return {
    accessKeyId,
    secretAccessKey,
    ...(sessionToken ? { sessionToken } : {}),
  };
}

/**
 * Do not mutate the result: it can be the live pre-assume snapshot that opted-out clients resolve
 * their identity from.
 */
export function callerEnvCredentials(): CallerEnvCredentials | undefined {
  if (getAssumedRoleCredentials() === undefined) return readEnvCredentials();
  return getPreAssumeEnvCredentials();
}

export function envCredentialsAreAssumedRole(): boolean {
  return getAssumedRoleCredentials() !== undefined;
}

/** Call after copying `process.env` and before any `--profile` overlay, which must win. */
export function applyCallerIdentityCredentials(env: Record<string, string>): void {
  if (getAssumedRoleCredentials() === undefined) return;
  const caller = getPreAssumeEnvCredentials();
  if (!caller) {
    for (const key of AWS_CREDENTIAL_ENV_KEYS) delete env[key];
    return;
  }
  env['AWS_ACCESS_KEY_ID'] = caller.accessKeyId;
  env['AWS_SECRET_ACCESS_KEY'] = caller.secretAccessKey;
  if (caller.sessionToken) {
    env['AWS_SESSION_TOKEN'] = caller.sessionToken;
  } else {
    delete env['AWS_SESSION_TOKEN'];
  }
}
