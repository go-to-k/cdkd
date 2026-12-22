/**
 * Whether a resource reading a rotated create-only credential holds a given copy of it, by the
 * copy's journaled KMS keyed MAC. The plaintext read never outlives its MAC.
 */
import { matchCredentialMac, type CredentialMacBinding } from './rotated-credential-macs.js';
import { isMaskLeaf, mentionsMask } from './secret-redaction/recorded-secrecy.js';
import { maskAtCoordinates, valueAtCoordinate } from './secret-redaction.js';
import { withGuardReadRetry } from './guard-read-retry.js';
import { ambientClientDefaults } from '../utils/ambient-client-defaults.js';
import { RESOURCE_NOT_FOUND } from '../types/resource/read-state.js';
import type { ProviderRegistry } from '../provisioning/provider-registry.js';
import type { Logger } from '../types/config.js';

const READ_TIMEOUT_MS = 30_000;
let rereadDelayMs = 2_000;

/** Test hook: the wait before the second read that confirms a difference. */
export function setCredentialRereadDelayMs(ms: number): void {
  rereadDelayMs = ms;
}

const GONE = Symbol('gone');
type LiveRead = (
  physicalId: string,
  region: string,
  signal: AbortSignal
) => Promise<unknown | typeof GONE>;

interface ProviderRead {
  verbatim: (live: Record<string, unknown>) => boolean;
}

/** `readCurrentState` leaves a secret's value out; this read serves only the MAC compare. */
async function readSecretString(
  physicalId: string,
  region: string,
  signal: AbortSignal
): Promise<unknown | typeof GONE> {
  const { SecretsManagerClient, GetSecretValueCommand } =
    await import('@aws-sdk/client-secrets-manager');
  const client = new SecretsManagerClient({ ...ambientClientDefaults(), region });
  try {
    const out = await client.send(
      new GetSecretValueCommand({ SecretId: physicalId, VersionStage: 'AWSCURRENT' }),
      { abortSignal: signal }
    );
    return out.SecretString;
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === 'ResourceNotFoundException') return GONE;
    throw error;
  } finally {
    client.destroy();
  }
}

/**
 * The only (type, top-level property) pairs whose live read returns the value verbatim: anything
 * else (ciphertext, a service mask, a write-only stand-in) cannot prove a difference.
 */
const VERBATIM_READS: Readonly<Record<string, Readonly<Record<string, LiveRead | ProviderRead>>>> =
  {
    'AWS::SecretsManager::Secret': { SecretString: readSecretString },
    // A SecureString reads back as ciphertext.
    'AWS::SSM::Parameter': { Value: { verbatim: (live) => live['Type'] === 'String' } },
  };

function verbatimRead(
  resourceType: string,
  path: readonly string[]
): LiveRead | ProviderRead | undefined {
  if (path.length !== 1 || !Object.hasOwn(VERBATIM_READS, resourceType)) return undefined;
  const reads = VERBATIM_READS[resourceType]!;
  return Object.hasOwn(reads, path[0]!) ? reads[path[0]!] : undefined;
}

/** Whether a verbatim live read can prove `holder` off a held copy. */
export function provableByRead(holder: unknown): boolean {
  const { path, resourceType, tainted, mayStillApply } = (holder ?? {}) as Record<string, unknown>;
  return (
    typeof resourceType === 'string' &&
    Array.isArray(path) &&
    path.every((segment) => typeof segment === 'string') &&
    tainted !== true &&
    mayStillApply !== true &&
    verbatimRead(resourceType, path as string[]) !== undefined
  );
}

async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = new AbortController();
  try {
    return await Promise.race([
      work(done.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('read timed out')), READ_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    done.abort();
  }
}

export interface CredentialHolder {
  logicalId: string;
  resourceType: string;
  physicalId: string | undefined;
  provisionedBy?: 'sdk' | 'cc-api' | undefined;
  /** Handed to the provider's read, masked at `path`. */
  properties?: Record<string, unknown> | undefined;
  attribute: string;
  path?: readonly string[] | undefined;
}

export interface CredentialCopy {
  logicalId: string;
  physicalId: string;
  newCredentialMacs?: Record<string, string> | undefined;
  newCredentialMacBinding?: CredentialMacBinding | undefined;
}

export interface CredentialHolderScope {
  region: string;
  providerRegistry: Pick<ProviderRegistry, 'getProviderFor'>;
  logger: Logger;
}

/** The holder's live value at its path; `GONE` when AWS reports it gone, `undefined` for any doubt. */
async function readLiveLeaf(
  holder: CredentialHolder & { physicalId: string; path: readonly string[] },
  read: LiveRead | ProviderRead,
  scope: CredentialHolderScope
): Promise<string | typeof GONE | undefined> {
  let value: unknown;
  try {
    if (typeof read === 'function') {
      value = await withTimeout((signal) => read(holder.physicalId, scope.region, signal));
    } else {
      const { provider } = scope.providerRegistry.getProviderFor({
        resourceType: holder.resourceType,
        provisionedBy: holder.provisionedBy,
      });
      const readCurrentState = provider.readCurrentState?.bind(provider);
      if (readCurrentState === undefined) return undefined;
      // Handed masked at the read position, so an echoing provider cannot hand back a value.
      const handed = maskAtCoordinates(holder.properties ?? {}, [[...holder.path]]);
      const live = await withTimeout((signal) =>
        withGuardReadRetry(
          () => readCurrentState(holder.physicalId, holder.logicalId, holder.resourceType, handed),
          holder.logicalId,
          { signal, silent: true }
        )
      );
      // Another route's reader can answer NotFound for an id it does not own.
      if (live === RESOURCE_NOT_FOUND) {
        return holder.provisionedBy === 'sdk' || holder.provisionedBy === 'cc-api'
          ? GONE
          : undefined;
      }
      if (live === null || typeof live !== 'object' || !read.verbatim(live)) return undefined;
      value = valueAtCoordinate(live, [...holder.path]);
    }
  } catch {
    return undefined;
  }
  if (value === GONE) return GONE;
  return typeof value === 'string' && value !== '' && !isMaskLeaf(value) && !mentionsMask(value)
    ? value
    : undefined;
}

export type CredentialHolding = 'holds' | 'not-held' | 'unknown';

/**
 * `not-held` only when a verbatim read differs twice or AWS reports the holder gone; equal MACs
 * are `holds`; every other doubt is `unknown`.
 */
export async function credentialHolding(
  holder: CredentialHolder,
  copy: CredentialCopy,
  scope: CredentialHolderScope
): Promise<CredentialHolding> {
  const live =
    holder.path === undefined ? undefined : verbatimRead(holder.resourceType, holder.path);
  const physicalId = holder.physicalId;
  if (live === undefined || typeof physicalId !== 'string' || physicalId === '') return 'unknown';
  const target = { ...holder, physicalId, path: holder.path! };
  const match = async (): Promise<'equal' | 'differs' | 'unknown' | 'gone'> => {
    const value = await readLiveLeaf(target, live, scope);
    if (value === GONE) return 'gone';
    if (value === undefined) return 'unknown';
    return matchCredentialMac(copy, holder.attribute, value, { logger: scope.logger }).catch(
      () => 'unknown' as const
    );
  };
  const first = await match();
  if (first === 'equal') return 'holds';
  if (first !== 'differs' && first !== 'gone') return 'unknown';
  // A read right after a failed write may still be stale: the same answer must come twice.
  await new Promise((resolve) => setTimeout(resolve, rereadDelayMs));
  const second = await match();
  if (second === 'equal') return 'holds';
  return second === first ? 'not-held' : 'unknown';
}

/**
 * Whether AWS reports the resource gone on two reads of its recorded route: `false` for any doubt
 * (no route, no reader, an error, a timeout). A guard read: its `true` lets a held copy be deleted.
 */
export async function resourceGone(
  resource: {
    logicalId: string;
    resourceType: string;
    physicalId: string;
    provisionedBy?: 'sdk' | 'cc-api' | undefined;
    properties?: Record<string, unknown> | undefined;
  },
  scope: Pick<CredentialHolderScope, 'providerRegistry'>
): Promise<boolean> {
  // Another route's reader can answer NotFound for an id it does not own.
  if (resource.provisionedBy !== 'sdk' && resource.provisionedBy !== 'cc-api') return false;
  try {
    const { provider } = scope.providerRegistry.getProviderFor({
      resourceType: resource.resourceType,
      provisionedBy: resource.provisionedBy,
    });
    const readCurrentState = provider.readCurrentState?.bind(provider);
    if (readCurrentState === undefined) return false;
    const read = (): Promise<unknown> =>
      withTimeout((signal) =>
        withGuardReadRetry(
          () =>
            readCurrentState(
              resource.physicalId,
              resource.logicalId,
              resource.resourceType,
              resource.properties ?? {}
            ),
          resource.logicalId,
          { signal, silent: true }
        )
      );
    if ((await read()) !== RESOURCE_NOT_FOUND) return false;
    await new Promise((resolve) => setTimeout(resolve, rereadDelayMs));
    return (await read()) === RESOURCE_NOT_FOUND;
  } catch {
    return false;
  }
}
