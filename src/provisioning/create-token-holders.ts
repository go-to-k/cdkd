/** What AWS holds for a create that this stack's create-token ledger names. */
import type { SentCreateToken } from '../state/create-token-ledger.js';
import type { RolledBackCreate } from '../state/name-generation.js';
import type { ResourceProvider } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { safeMsg } from '../utils/display-safe.js';
import { getLogger } from '../utils/logger.js';
import type { ProviderRegistry } from './provider-registry.js';
import {
  ADOPTING_CREATE_BASE,
  boundCreateTokenLedger,
  type CreateTokenLedger,
  forgetRecordedCreateTokens,
  LEDGER_TOKEN_RESOURCE_TYPES,
  warnCreatesNotForgotten,
} from './providers/create-token-ledger.js';

export type ProviderSource = (resourceType: string) => ResourceProvider | Promise<ResourceProvider>;

export const sdkProviders =
  (registry: Pick<ProviderRegistry, 'getProviderFor'>): ProviderSource =>
  (resourceType) =>
    registry.getProviderFor({ resourceType, provisionedBy: 'sdk' }).provider;

interface TokenLookup {
  findByCreateToken(resourceType: string, token: string): Promise<string[]>;
}

/** For a service that never reports a resource's create token. */
interface CreatedSinceLookup {
  findCreatedSince(resourceType: string, sentAt: number): Promise<string[]>;
}

const has = <T>(provider: unknown, method: keyof T): provider is T =>
  typeof provider === 'object' &&
  provider !== null &&
  typeof (provider as Partial<T>)[method] === 'function';

export interface TokenHolders {
  ids: string[];
  /** False: each id is only young enough to be the one the token made. */
  exact: boolean;
}

/** Throws when AWS cannot tell. An empty `ids` proves that nothing the token made is left. */
export async function tokenHolders(
  resourceType: string,
  entry: SentCreateToken,
  providerFor: ProviderSource
): Promise<TokenHolders> {
  const provider: unknown = await providerFor(resourceType);
  if (has<TokenLookup>(provider, 'findByCreateToken')) {
    return { ids: await provider.findByCreateToken(resourceType, entry.token), exact: true };
  }
  if (has<CreatedSinceLookup>(provider, 'findCreatedSince')) {
    return { ids: await provider.findCreatedSince(resourceType, entry.firstSentAt), exact: false };
  }
  throw new Error(`cdkd cannot look up an ${resourceType} by its create token`);
}

/** An entry an older cdkd wrote names no type, so its resource can be of any token type. */
export function possibleTypes(entry: SentCreateToken, fallback?: string): string[] {
  const known = entry.resourceType ?? fallback;
  return known !== undefined && LEDGER_TOKEN_RESOURCE_TYPES.has(known)
    ? [known]
    : entry.resourceType !== undefined
      ? [entry.resourceType]
      : [...LEDGER_TOKEN_RESOURCE_TYPES];
}

/** True only when AWS proves that nothing the token made is left outside `tracked`. */
export async function nothingLeftOf(
  logicalId: string,
  entry: SentCreateToken,
  tracked: ReadonlySet<string>,
  providerFor: ProviderSource,
  fallbackType?: string
): Promise<boolean> {
  try {
    for (const resourceType of possibleTypes(entry, fallbackType)) {
      const { ids } = await tokenHolders(resourceType, entry, providerFor);
      if (ids.some((id) => !tracked.has(id))) return false;
    }
    return true;
  } catch (error) {
    getLogger().debug(
      safeMsg`Kept the create-token ledger entry of ${logicalId}: its lookup failed (${describeAwsFailure(error).summary})`
    );
    return false;
  }
}

export function physicalIdsOf(
  resources: Record<string, Pick<ResourceState, 'physicalId'> | null>
): Set<string> {
  // `?.`: a rollback also replays over a malformed record.
  return new Set(Object.values(resources).flatMap((r) => (r?.physicalId ? [r.physicalId] : [])));
}

/**
 * After a successful deploy's final save. Looks AWS up only for an entry an earlier run left, which
 * can name a resource no record names: a killed replacement's, or one of a dropped logical id.
 */
export async function forgetSettledCreates(
  resources: Record<string, ResourceState>,
  providerFor: ProviderSource
): Promise<void> {
  const ledger = boundCreateTokenLedger();
  if (ledger === undefined) return forgetRecordedCreateTokens(Object.keys(resources));
  let sent: Record<string, SentCreateToken>;
  try {
    sent = await ledger.sentEntries();
  } catch (error) {
    warnCreatesNotForgotten(error);
    return;
  }
  const tracked = physicalIdsOf(resources);
  const settled = new Set(Object.keys(resources));
  await Promise.all(
    Object.entries(sent).map(async ([logicalId, entry]) => {
      if (entry.base.startsWith(ADOPTING_CREATE_BASE) || ledger.sentThisRun(logicalId)) return;
      const recordedType = Object.hasOwn(resources, logicalId)
        ? resources[logicalId]?.resourceType
        : undefined;
      if (await nothingLeftOf(logicalId, entry, tracked, providerFor, recordedType)) {
        settled.add(logicalId);
      } else {
        settled.delete(logicalId);
      }
    })
  );
  await forgetRecordedCreateTokens([...settled]);
}

/**
 * Use the replay's own ledger instance: its cached copy is persisted later and would undo a second
 * writer. A later deploy may have sent the logical id's create again, so an entry goes only once
 * AWS proves that nothing its token made is left.
 */
export async function letGoTakenBackCreates(
  ledger: Pick<CreateTokenLedger, 'letGo' | 'sentEntries'>,
  creates: readonly RolledBackCreate[],
  from: number,
  aws: { tracked: ReadonlySet<string>; providerFor: ProviderSource }
): Promise<number> {
  // Capture the length before the await, so a create noted meanwhile is handled next time.
  const through = creates.length;
  const takenBack = creates.slice(from, through).filter((create) => create.record !== undefined);
  if (takenBack.length === 0) return through;
  let sent: Record<string, SentCreateToken>;
  try {
    sent = await ledger.sentEntries();
  } catch {
    return from;
  }
  const letGo: string[] = [];
  for (const { logicalId, resourceType } of takenBack) {
    const entry = Object.hasOwn(sent, logicalId) ? sent[logicalId] : undefined;
    if (
      entry === undefined ||
      entry.base.startsWith(ADOPTING_CREATE_BASE) ||
      (await nothingLeftOf(logicalId, entry, aws.tracked, aws.providerFor, resourceType))
    ) {
      letGo.push(logicalId);
    }
  }
  return letGo.length === 0 || (await ledger.letGo(letGo)) ? through : from;
}
