/**
 * Bucket names are predictable: ExpectedBucketOwner makes S3 reject a squatted bucket even if its
 * policy allows this account.
 */

import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import type { S3Client } from '@aws-sdk/client-s3';
import { getLogger } from './logger.js';
import { safeStringify } from './aws-failure-text.js';
import { awsClientDefaults } from './aws-client-defaults.js';

interface ResolvedCredentials {
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
}

const clientCache = new WeakMap<object, Promise<string | undefined>>();

const credentialsCache = new Map<string, Promise<string | undefined>>();

function resolveAccountIdForCredentials(
  region: unknown,
  credentials: Required<Pick<ResolvedCredentials, 'accessKeyId' | 'secretAccessKey'>> &
    ResolvedCredentials
): Promise<string | undefined> {
  const key = credentials.accessKeyId;
  const cached = credentialsCache.get(key);
  if (cached) return cached;

  const promise = (async (): Promise<string | undefined> => {
    const sts = new STSClient({
      ...awsClientDefaults(),
      ...(typeof region === 'string' && region ? { region } : {}),
      credentials: {
        accessKeyId: credentials.accessKeyId,
        secretAccessKey: credentials.secretAccessKey,
        ...(credentials.sessionToken && { sessionToken: credentials.sessionToken }),
      },
    });
    try {
      const identity = await sts.send(new GetCallerIdentityCommand({}));
      return identity.Account;
    } finally {
      sts.destroy();
    }
  })();

  credentialsCache.set(key, promise);
  promise.catch(() => {
    if (credentialsCache.get(key) === promise) credentialsCache.delete(key);
  });
  return promise;
}

async function readClientIdentity(
  client: unknown
): Promise<{ region: unknown; credentials: ResolvedCredentials } | undefined> {
  const config = (
    client as {
      config?: { region?: unknown; credentials?: unknown };
    }
  ).config;
  if (!config || typeof config.region !== 'function' || typeof config.credentials !== 'function') {
    return undefined;
  }
  const region = await (config.region as () => Promise<unknown>)();
  const credentials = (await (config.credentials as () => Promise<unknown>)()) as
    | ResolvedCredentials
    | undefined;
  return { region, credentials: credentials ?? {} };
}

export function resolveExpectedBucketOwner(client: S3Client): Promise<string | undefined> {
  const cached = clientCache.get(client);
  if (cached) return cached;

  const promise = (async (): Promise<string | undefined> => {
    try {
      const identity = await readClientIdentity(client);
      if (!identity) {
        return undefined;
      }
      const { region, credentials } = identity;
      if (!credentials.accessKeyId || !credentials.secretAccessKey) {
        return undefined;
      }
      return await resolveAccountIdForCredentials(region, {
        ...credentials,
        accessKeyId: credentials.accessKeyId,
        secretAccessKey: credentials.secretAccessKey,
      });
    } catch (error) {
      getLogger().debug(
        `ExpectedBucketOwner resolution skipped (header omitted): ${safeStringify(error)}`
      );
      clientCache.delete(client);
      return undefined;
    }
  })();

  clientCache.set(client, promise);
  return promise;
}

/** `accountId` must come from a GetCallerIdentity made with `client`'s own credentials. */
export async function recordResolvedAccountId(
  client: unknown,
  accountId: string | undefined
): Promise<void> {
  if (!accountId) return;
  try {
    const identity = await readClientIdentity(client);
    const accessKeyId = identity?.credentials.accessKeyId;
    if (!accessKeyId || !identity.credentials.secretAccessKey) return;
    if (credentialsCache.has(accessKeyId)) return;
    credentialsCache.set(accessKeyId, Promise.resolve(accountId));
  } catch (error) {
    getLogger().debug(`ExpectedBucketOwner seed skipped: ${safeStringify(error)}`);
  }
}

export async function expectedOwnerParam(
  client: S3Client
): Promise<{ ExpectedBucketOwner?: string }> {
  const owner = await resolveExpectedBucketOwner(client);
  return owner ? { ExpectedBucketOwner: owner } : {};
}

export function clearExpectedBucketOwnerCache(): void {
  credentialsCache.clear();
}
