import { isLegacyAnomalyDetectorIdAttribute } from '../../provisioning/anomaly-detector-id.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { getLogger } from '../../utils/logger.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { canonicalizeRegion, derivePartitionAndUrlSuffix } from '../../utils/aws-partition.js';
import { drainDeadlines } from '../drain-budget.js';
import { markNonRetryable } from '../retryable-errors.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { withPasteableAwsProfile } from '../../utils/pasteable-aws-profile.js';
import { safeMsg } from '../../utils/display-safe.js';
import { AccountIdUnavailableError } from '../../utils/error-handler.js';
import { awsEndpointOverrideUrl } from '../../utils/aws-client-defaults.js';
import { knownAccountIdOf } from '../../utils/expected-bucket-owner.js';
import { clearRecoverableMaskedOutputs } from '../secret-redaction.js';
import {
  ambientCredentialConfig,
  credentialFingerprint,
  type CredentialConfig,
} from '../../utils/ambient-client-defaults.js';
import { injectiveKey } from '../../state/record-keys.js';
import {
  type CachedAccountIdentity,
  type AwsAccountInfo,
  cachedAccountIdentities,
  cachedAvailabilityZones,
  recordedSecretExpressions,
  cachedEc2InstanceAttributes,
  cachedVpcDefaultSecurityGroups,
  cachedCloudFrontDomainNames,
  cachedSecurityGroupVpcIds,
} from './context.js';

/**
 * Fold case here: AWS rejects non-canonical regions, and ARNs built from a raw AWS::Region match
 * no IAM policy.
 */
export function effectiveAccountInfoRegion(overrideRegion?: string): string {
  return canonicalizeRegion(overrideRegion || process.env['AWS_REGION']) || 'us-east-1';
}

/** Derive partition per call, never cache it: the cached account is shared across regions. */
export function accountInfoFor(
  identity: CachedAccountIdentity,
  overrideRegion?: string
): AwsAccountInfo {
  const region = effectiveAccountInfoRegion(overrideRegion);
  return {
    accountId: identity.accountId,
    region,
    partition: derivePartitionAndUrlSuffix(region).partition,
  };
}

export const MAX_DYNAMIC_REFERENCE_THROTTLE_RETRIES = 4;

export const MAX_LISTED_AVAILABLE_OUTPUTS = 10;

export const dynamicReferenceRetryDelays: { sleep?: (ms: number) => Promise<void> } = {};

/**
 * Wait budget shared by nested drains of one resolve(); a looping caller shares it only via
 * withSharedDrainBudget.
 */
export const DRAIN_AFTER_REJECTION_MS = 60_000;

export const CAP_EXPIRED = Symbol('drain-cap-expired');

export const concurrentDrainCap: { ms?: number } = {};

export const abandonReported = new WeakSet<object>();

/** A counter, not Date.now(): two rejections in the same millisecond must still order. */
export let rejectionClock = 0;

/**
 * One map per parent drain, not per error: a memoized error can be in flight in two resolutions at
 * once.
 */
export const nestedCaptureOrders = new AsyncLocalStorage<WeakMap<object, number>>();

/**
 * Promise.all's result and error choice, but waits (capped) for all parts: a late secret recording
 * would escape masking and redaction.
 */
export async function allSettledKeepingFirstRejection<T>(
  start: () => readonly Promise<T>[],
  onAbandoned: (pending: number) => void
): Promise<T[]> {
  let rejection: { readonly error: unknown; readonly at: number } | undefined;
  const nestedOrders = new WeakMap<object, number>();
  const parentOrders = nestedCaptureOrders.getStore();
  const promises = nestedCaptureOrders.run(nestedOrders, start);
  const shared = drainDeadlines.getStore();
  let armCap: (() => void) | undefined;
  let settled = 0;
  const guarded = promises.map((promise) =>
    promise.then(
      (value) => {
        settled += 1;
        return value;
      },
      (error: unknown) => {
        settled += 1;
        const recorded = nestedOrders.get(error as object);
        const at = recorded ?? (rejectionClock += 1);
        if (rejection === undefined) {
          rejection = { error, at };
          armCap?.();
        } else if (at < rejection.at) {
          rejection = { error, at };
        }
        return undefined as unknown as T;
      }
    )
  );
  let capTimer: ReturnType<typeof setTimeout> | undefined;
  let charged = false;
  const capped = new Promise<typeof CAP_EXPIRED>((resolve) => {
    armCap = () => {
      // A remaining wait budget, not a wall-clock deadline: clean work between drains must not
      // spend it.
      const budget = concurrentDrainCap.ms ?? DRAIN_AFTER_REJECTION_MS;
      let wait = budget;
      if (shared !== undefined) {
        shared.remaining ??= budget;
        // Subtract the already-open window, or staggered drains each arm the full remainder and
        // extend the bound.
        const openWindow = shared.since === undefined ? 0 : Date.now() - shared.since;
        wait = Math.max(0, shared.remaining - openWindow);
        if (shared.waiting === 0) shared.since = Date.now();
        shared.waiting += 1;
        charged = true;
      }
      capTimer = setTimeout(() => resolve(CAP_EXPIRED), wait);
      // Do not unref: Node could then exit 0 mid-deploy while a hung sibling holds nothing open.
    };
  });
  try {
    const outcome = await Promise.race([Promise.all(guarded), capped]);
    if (rejection !== undefined) {
      const pending = promises.length - settled;
      if (pending > 0) {
        if (shared === undefined) onAbandoned(pending);
        else if (!abandonReported.has(shared)) {
          abandonReported.add(shared);
          onAbandoned(pending);
        }
      }
      const { error, at } = rejection;
      if (parentOrders !== undefined && typeof error === 'object' && error !== null) {
        const earlier = parentOrders.get(error);
        parentOrders.set(error, earlier === undefined ? at : Math.min(earlier, at));
      }
      throw error;
    }
    if (outcome === CAP_EXPIRED) {
      throw markNonRetryable(new Error('drain cap expired with no rejection recorded'));
    }
    return outcome;
  } finally {
    if (capTimer !== undefined) clearTimeout(capTimer);
    if (charged && shared !== undefined) {
      shared.waiting -= 1;
      if (shared.waiting === 0 && shared.since !== undefined) {
        shared.remaining = Math.max(0, (shared.remaining ?? 0) - (Date.now() - shared.since));
        shared.since = undefined;
      }
    }
  }
}

export function clientCacheKey(region: string, credentialConfig: CredentialConfig): string {
  return injectiveKey(region, credentialFingerprint(credentialConfig));
}

/**
 * SECURITY: the SDK puts region into the hostname. Stay charset-based (no region list); callers
 * canonicalize first.
 */
export function isClientSafeRegion(region: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,30}$/.test(region);
}

export const accountInfoInFlight = new Map<string, Promise<CachedAccountIdentity>>();

/** Bumped on reset so an in-flight lookup cannot repopulate the cleared cache. */
export let accountInfoGeneration = 0;

/** The endpoint too: an emulator answers the same credentials with an account of its own. */
function ambientIdentityKey(): string {
  return injectiveKey(
    awsEndpointOverrideUrl() ?? '',
    credentialFingerprint(ambientCredentialConfig())
  );
}

/** Read identityKey before any await, so it matches the STS client that answers. Never log it. */
export async function getAccountInfo(overrideRegion?: string): Promise<AwsAccountInfo> {
  const identityKey = ambientIdentityKey();
  const cached = cachedAccountIdentities.get(identityKey);
  if (cached) return accountInfoFor(cached, overrideRegion);

  const pending = accountInfoInFlight.get(identityKey);
  if (pending) return accountInfoFor(await ownRefusal(pending), overrideRegion);

  const inFlight = resolveAccountIdentity(identityKey);
  accountInfoInFlight.set(identityKey, inFlight);
  try {
    return accountInfoFor(await ownRefusal(inFlight), overrideRegion);
  } finally {
    if (accountInfoInFlight.get(identityKey) === inFlight) accountInfoInFlight.delete(identityKey);
  }
}

const rereadAccountLookupRefused = new Set<string>();

/** Must never throw: a refused lookup leaves AWS::AccountId unbound. */
export async function accountIdForReread(overrideRegion?: string): Promise<string | undefined> {
  let identityKey: string;
  try {
    identityKey = ambientIdentityKey();
  } catch {
    return undefined;
  }
  const cached = cachedAccountIdentities.get(identityKey);
  if (cached) return cached.accountId;
  if (rereadAccountLookupRefused.has(identityKey)) return undefined;
  try {
    return (await getAccountInfo(overrideRegion)).accountId;
  } catch (error) {
    rereadAccountLookupRefused.add(identityKey);
    getLogger()
      .child('IntrinsicFunctionResolver')
      .debug(
        `AWS::AccountId stays unbound in the nested-stack parameter re-read: the account lookup ` +
          `failed (${error instanceof Error ? error.name : 'unknown'})`
      );
    return undefined;
  }
}

/**
 * Each caller needs its own error instance: catchers decorate it, and the rejected promise is
 * shared.
 */
async function ownRefusal(lookup: Promise<CachedAccountIdentity>): Promise<CachedAccountIdentity> {
  try {
    return await lookup;
  } catch (error) {
    if (error instanceof AccountIdUnavailableError) {
      throw new AccountIdUnavailableError(error.message);
    }
    throw error;
  }
}

/**
 * `reason` must be the failure summary, never detail: the message is persisted and AWS text can
 * include the role ARN.
 */
function accountIdUnavailableMessage(reason: string): string {
  return (
    // cdkd-profile-display: `withPasteableAwsProfile` prints the profile only
    // when it holds no shell-active character, else a quoted hole.
    `Cannot determine the AWS account id: ${reason}. cdkd does not substitute a ` +
    `placeholder account, because AWS::AccountId, AWS::StackId and every ARN built from ` +
    `it would look valid while naming a different account. Fix the AWS credentials ` +
    `(\`${withPasteableAwsProfile('aws sts get-caller-identity')}\` must succeed), or set ` +
    `AWS_ACCOUNT_ID to this deploy's 12-digit account id, and re-run.`
  );
}

/**
 * Never substitute a placeholder account (it yields valid-looking wrong ARNs), and never cache a
 * failure.
 */
export async function resolveAccountIdentity(identityKey: string): Promise<CachedAccountIdentity> {
  const generation = accountInfoGeneration;
  const stillCurrent = (): boolean => generation === accountInfoGeneration;
  const logger = getLogger().child('IntrinsicFunctionResolver');
  const awsClients = getAwsClients();
  const stsClient = awsClients.sts;

  const lookup = knownAccountIdOf(stsClient);
  const known = lookup && (await lookup);
  if (known) {
    const resolved: CachedAccountIdentity = { accountId: known };
    if (stillCurrent()) cachedAccountIdentities.set(identityKey, resolved);
    return resolved;
  }

  let reason: string;
  try {
    const response = await stsClient.send(new GetCallerIdentityCommand({}));
    if (response.Account) {
      const resolved: CachedAccountIdentity = { accountId: response.Account };
      if (stillCurrent()) cachedAccountIdentities.set(identityKey, resolved);
      // not-in-class(response.Account): an AWS account id from STS, never a resolved template
      // value.
      logger.debug(`Retrieved AWS account info: ${response.Account}`);
      return resolved;
    }
    reason = 'STS GetCallerIdentity returned no Account';
  } catch (error) {
    const described = describeAwsFailure(error);
    reason = `STS GetCallerIdentity failed (${described.summary})`;
    // not-in-class(described.detail): GetCallerIdentity takes no parameters, so its message cannot
    // echo a template value.
    logger.debug(`STS GetCallerIdentity failure detail: ${described.detail}`);
  }

  const operatorAccountId = process.env['AWS_ACCOUNT_ID'];
  if (operatorAccountId !== undefined && operatorAccountId !== '') {
    if (!/^\d{12}$/.test(operatorAccountId)) {
      throw new AccountIdUnavailableError(
        accountIdUnavailableMessage(`${reason}, and AWS_ACCOUNT_ID is not a 12-digit account id`)
      );
    }
    logger.warn(safeMsg`${reason}; using AWS_ACCOUNT_ID for the account id`);
    const fallback: CachedAccountIdentity = { accountId: operatorAccountId };
    if (stillCurrent()) cachedAccountIdentities.set(identityKey, fallback);
    return fallback;
  }
  throw new AccountIdUnavailableError(accountIdUnavailableMessage(reason));
}

/**
 * Match '' only where it is impossible for the attribute; elsewhere it can be a known answer (an
 * EC2 instance with no public address).
 */
export function isImpossibleEmptyStoredAttribute(
  resourceType: string,
  attributeName: string,
  storedValue: unknown,
  physicalId?: unknown
): boolean {
  return (
    (storedValue === '' &&
      resourceType === 'AWS::EC2::SecurityGroup' &&
      attributeName === 'VpcId') ||
    isLegacyAnomalyDetectorIdAttribute(resourceType, attributeName, storedValue, physicalId)
  );
}

export function resetAccountInfoCache(): void {
  cachedAccountIdentities.clear();
  accountInfoGeneration += 1;
  accountInfoInFlight.clear();
  rereadAccountLookupRefused.clear();
  cachedAvailabilityZones.clear();
  recordedSecretExpressions.clear();
  clearRecoverableMaskedOutputs();
  for (const key of Object.keys(cachedEc2InstanceAttributes)) {
    delete cachedEc2InstanceAttributes[key];
  }
  for (const key of Object.keys(cachedVpcDefaultSecurityGroups)) {
    delete cachedVpcDefaultSecurityGroups[key];
  }
  for (const key of Object.keys(cachedCloudFrontDomainNames)) {
    delete cachedCloudFrontDomainNames[key];
  }
  for (const key of Object.keys(cachedSecurityGroupVpcIds)) {
    delete cachedSecurityGroupVpcIds[key];
  }
}

export function embedsAccountId(value: unknown, accountId: string): boolean {
  if (typeof value === 'string') return value.includes(accountId);
  if (Array.isArray(value)) {
    return value.some((entry) => typeof entry === 'string' && entry.includes(accountId));
  }
  return false;
}
