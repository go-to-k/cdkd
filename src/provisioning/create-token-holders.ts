/** What AWS holds for a create that this stack's create-token ledger names. */
import { sentCreatesOf, type SentCreateToken } from '../state/create-token-ledger.js';
import type { RolledBackCreate } from '../state/name-generation.js';
import type { ResourceProvider } from '../types/resource.js';
import { storedRecordsOf, type StackState } from '../types/state.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { safeMsg } from '../utils/display-safe.js';
import { getLogger } from '../utils/logger.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import type { ProviderRegistry } from './provider-registry.js';
import {
  boundCreateTokenLedger,
  CREATE_BY_NAME_BASE,
  type CreateTokenLedger,
  forgetRecordedCreateTokens,
  isNameIntentBase,
  LEDGER_TOKEN_RESOURCE_TYPES,
  type SentCreateRef,
  warnCreatesNotForgotten,
} from './providers/create-token-ledger.js';
import { displayPhysicalId } from './secret-physical-id.js';

export type ProviderSource = (resourceType: string) => ResourceProvider | Promise<ResourceProvider>;

export const sdkProviders =
  (registry: Pick<ProviderRegistry, 'getProviderFor'>): ProviderSource =>
  (resourceType) =>
    registry.getProviderFor({ resourceType, provisionedBy: 'sdk' }).provider;

interface TokenLookup {
  findByCreateToken(resourceType: string, token: string): Promise<string[]>;
}

/** For a service that never reports a resource's create token. */
interface TokenlessLookup {
  createdResourceExists(resourceType: string, physicalId: string): Promise<boolean>;
  findCreatedSince(
    resourceType: string,
    sentAt: number
  ): Promise<Array<{ id: string; afterSend: boolean }>>;
}

const has = <T>(provider: unknown, method: keyof T): provider is T =>
  typeof provider === 'object' &&
  provider !== null &&
  typeof (provider as Partial<T>)[method] === 'function';

/** Physical ids of two types can be equal, so a copy is a type and an id. */
export class TrackedCopies {
  private readonly keys = new Set<string>();

  static of(state: Parameters<typeof storedRecordsOf>[0]): TrackedCopies {
    const copies = new TrackedCopies();
    for (const record of storedRecordsOf(state)) {
      // `?.`: a rollback also replays over a malformed record.
      const row = record as { resourceType?: unknown; physicalId?: unknown } | null | undefined;
      copies.add(row?.resourceType, row?.physicalId);
    }
    return copies;
  }

  /** A row with no type counts as any type. */
  add(resourceType: unknown, physicalId: unknown): void {
    if (typeof physicalId !== 'string' || physicalId === '') return;
    this.keys.add(this.key(typeof resourceType === 'string' ? resourceType : '*', physicalId));
  }

  has(resourceType: string, physicalId: string): boolean {
    return this.keys.has(this.key(resourceType, physicalId)) || this.keys.has(`*\n${physicalId}`);
  }

  private key(resourceType: string, physicalId: string): string {
    return `${resourceType}\n${physicalId}`;
  }
}

export interface TokenHolders {
  resourceType: string;
  /** Live and not tracked. */
  ids: string[];
  /** False: each id is only young enough to be the one the token made. */
  exact: boolean;
}

export interface TokenHolderQuery {
  tracked: TrackedCopies;
  providerFor: ProviderSource;
  /** What the state record names under the logical id. */
  recorded?: { resourceType: string; physicalId: string } | undefined;
  /** Types the record, the template or the journal names, for an entry that records none. */
  namedTypes?: readonly string[];
  /**
   * For an entry that records no type, once the resource of these types that the record named is
   * deleted: AWS can no longer show that it was the one the token made. An inexact answer is told
   * to `warn` and holds nothing.
   */
  deleted?: { types: readonly string[]; warn: (holders: TokenHolders) => void };
}

/** `undefined`: AWS holds nothing, untracked, of this type that the token made. Throws when AWS cannot tell. */
async function holdersOfType(
  resourceType: string,
  entry: SentCreateToken,
  { tracked, providerFor, recorded }: TokenHolderQuery
): Promise<{ holders?: TokenHolders; typeKnown: boolean }> {
  const provider: unknown = await providerFor(resourceType);
  if (has<TokenLookup>(provider, 'findByCreateToken')) {
    const all = await provider.findByCreateToken(resourceType, entry.token);
    const ids = all.filter((id) => !tracked.has(resourceType, id));
    return {
      ...(ids.length > 0 && { holders: { resourceType, ids, exact: true } }),
      typeKnown: all.length > 0,
    };
  }
  if (!has<TokenlessLookup>(provider, 'findCreatedSince')) {
    throw new Error(`cdkd cannot look up an ${resourceType} by its create token`);
  }
  if (entry.createdId !== undefined) {
    return (await provider.createdResourceExists(resourceType, entry.createdId))
      ? { holders: { resourceType, ids: [entry.createdId], exact: true }, typeKnown: true }
      : { typeKnown: true };
  }
  const since = await provider.findCreatedSince(resourceType, entry.firstSentAt);
  // One token makes one resource, so the recorded one accounts for the whole entry, unless a later
  // create made it.
  if (
    entry.superseded !== true &&
    recorded?.resourceType === resourceType &&
    since.some(({ id, afterSend }) => afterSend && id === recorded.physicalId)
  ) {
    return { typeKnown: true };
  }
  const ids = since.map(({ id }) => id).filter((id) => !tracked.has(resourceType, id));
  return {
    ...(ids.length > 0 && { holders: { resourceType, ids, exact: false } }),
    typeKnown: false,
  };
}

/**
 * What the token made and `tracked` does not name; `undefined` proves there is nothing. Throws when
 * AWS cannot tell. An entry an older cdkd wrote names no type, so it can be of any token type. Where
 * `namedTypes` has a token type, only an exact answer counts for another one: a role may lack that
 * service's permissions, and any FSx file system can be a stranger's.
 */
export async function untrackedHolders(
  entry: SentCreateToken,
  query: TokenHolderQuery
): Promise<TokenHolders | undefined> {
  if (entry.resourceType !== undefined) {
    if (entry.createdId !== undefined && query.tracked.has(entry.resourceType, entry.createdId)) {
      return undefined;
    }
    return (await holdersOfType(entry.resourceType, entry, query)).holders;
  }
  const named = (query.namedTypes ?? []).filter((type) => LEDGER_TOKEN_RESOURCE_TYPES.has(type));
  const strict = named.length > 0 ? new Set(named) : LEDGER_TOKEN_RESOURCE_TYPES;
  const deletedInexactly = async (type: string): Promise<boolean> =>
    query.deleted?.types.includes(type) === true &&
    !has<TokenLookup>(await query.providerFor(type), 'findByCreateToken');
  let possible: TokenHolders | undefined;
  let left: TokenHolders | undefined;
  for (const resourceType of LEDGER_TOKEN_RESOURCE_TYPES) {
    let answer: Awaited<ReturnType<typeof holdersOfType>>;
    try {
      answer = await holdersOfType(resourceType, entry, query);
    } catch (error) {
      if (strict.has(resourceType) && !(await deletedInexactly(resourceType))) throw error;
      continue;
    }
    if (answer.typeKnown) return answer.holders;
    if (!strict.has(resourceType)) continue;
    if (await deletedInexactly(resourceType)) left ??= answer.holders;
    else possible ??= answer.holders;
  }
  if (possible === undefined && left !== undefined) query.deleted?.warn(left);
  return possible;
}

export function warnLeftUnheld(logicalId: string, holders: TokenHolders): void {
  getLogger().warn(
    safeMsg`${logicalId}: an earlier deploy may have left a resource behind: ${describeHolders(holders)}. cdkd no longer tracks it: delete it in AWS if this stack made it and you do not need it.`
  );
}

/**
 * Must run BEFORE a destroy or a rollback deletes what the records name: a service that reports no
 * token shows only while the resource lives that the entry's create made it. Saved at once, for a
 * run that deletes the resource and then fails. Never throws: what it cannot tell stays unsettled.
 */
export async function noteRecordedCreates(
  ledger: Pick<CreateTokenLedger, 'sentEntries' | 'noteCreated' | 'saveOutcomes'>,
  rows: Iterable<{ logicalId: unknown; resourceType?: unknown; physicalId?: unknown }>,
  providerFor: ProviderSource
): Promise<void> {
  let noted = false;
  try {
    for (const { logicalId, resourceType, physicalId } of rows) {
      if (typeof logicalId !== 'string' || typeof physicalId !== 'string') continue;
      if (typeof resourceType !== 'string' || !LEDGER_TOKEN_RESOURCE_TYPES.has(resourceType)) {
        continue;
      }
      const provider: unknown = await providerFor(resourceType);
      if (has<TokenLookup>(provider, 'findByCreateToken')) continue;
      if (!has<TokenlessLookup>(provider, 'findCreatedSince')) continue;
      const sent = await ledger.sentEntries();
      const creates = sentCreatesOf(Object.hasOwn(sent, logicalId) ? sent[logicalId] : undefined);
      for (const entry of creates) {
        if (isNameIntent(entry) || entry.superseded === true) continue;
        if (entry.createdId !== undefined) continue;
        if (entry.resourceType !== undefined && entry.resourceType !== resourceType) continue;
        const since = await provider.findCreatedSince(resourceType, entry.firstSentAt);
        if (since.some(({ id, afterSend }) => afterSend && id === physicalId)) {
          ledger.noteCreated(entry.token, resourceType, physicalId);
          noted = true;
        }
      }
    }
  } catch (error) {
    getLogger().debug(
      safeMsg`Could not tell which create made a recorded resource: ${describeAwsFailure(error).summary}`
    );
  }
  if (noted) await ledger.saveOutcomes();
}

export function describeHolders({ resourceType, ids, exact }: TokenHolders): string {
  const shown = ids.map((id) => displayPhysicalId(resourceType, id)).join(', ');
  return exact
    ? safeMsg`${resourceType} ${shown}, which its create made, still exists`
    : safeMsg`${resourceType} ${shown} was created about when its create was sent or later, and AWS does not report which create made it`;
}

export function strangerRemedy(): string {
  return `If this stack did not make it, ${proseQuoted(cdkdRemedy('cdkd state orphan'))} drops this record`;
}

const isNameIntent = (entry: SentCreateToken): boolean => isNameIntentBase(entry.base);

type Verdict = 'settled' | { holders: TokenHolders } | { failed: string };

async function judge(
  logicalId: string,
  entry: SentCreateToken,
  query: TokenHolderQuery
): Promise<Verdict> {
  try {
    const holders = await untrackedHolders(entry, query);
    return holders === undefined ? 'settled' : { holders };
  } catch (error) {
    const failed = describeAwsFailure(error).summary;
    getLogger().debug(
      safeMsg`Kept the create-token ledger entry of ${logicalId}: its lookup failed (${failed})`
    );
    return { failed };
  }
}

export interface UnsettledCreate {
  logicalId: string;
  why: string;
  exact: boolean;
  /** A create of a type that refuses a taken name: no token finds it. */
  byName: boolean;
}

/** Why the ledger still has to name each create, or no entry when none does. Never throws. */
export async function unsettledCreates(
  sent: Readonly<Record<string, SentCreateToken>>,
  query: TokenHolderQuery
): Promise<UnsettledCreate[]> {
  const left: UnsettledCreate[] = [];
  for (const [logicalId, latest] of Object.entries(sent)) {
    for (const entry of sentCreatesOf(latest)) {
      if (isNameIntent(entry)) {
        const byName = entry.base.startsWith(CREATE_BY_NAME_BASE);
        left.push({ logicalId, why: 'its create may have been sent', exact: true, byName });
        continue;
      }
      const verdict = await judge(logicalId, entry, query);
      if (verdict === 'settled') continue;
      left.push(
        'failed' in verdict
          ? { logicalId, why: `its lookup failed: ${verdict.failed}`, exact: true, byName: false }
          : {
              logicalId,
              why: describeHolders(verdict.holders),
              exact: verdict.holders.exact,
              byName: false,
            }
      );
    }
  }
  return left;
}

/**
 * After a successful deploy's final save. Looks AWS up only for an entry an earlier run left, which
 * can name a resource no record names: a killed replacement's, or one of a dropped logical id.
 */
export async function forgetSettledCreates(
  state: Pick<StackState, 'resources'> &
    Partial<Pick<StackState, 'orphans' | 'supersededResources'>>,
  providerFor: ProviderSource
): Promise<void> {
  const { resources } = state;
  const ledger = boundCreateTokenLedger();
  if (ledger === undefined) return;
  let sent: Record<string, SentCreateToken>;
  try {
    sent = await ledger.sentEntries();
  } catch (error) {
    warnCreatesNotForgotten(error);
    return;
  }
  const tracked = TrackedCopies.of(state);
  const settled: SentCreateRef[] = [];
  const unknown: Array<{ logicalId: string; token: string }> = [];
  await Promise.all(
    Object.entries(sent).map(async ([logicalId, latest]) => {
      const recorded = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
      for (const entry of sentCreatesOf(latest)) {
        const ref = { logicalId, token: entry.token };
        if (isNameIntent(entry) || (entry === latest && ledger.sentThisRun(logicalId))) {
          if (recorded !== undefined) settled.push(ref);
          continue;
        }
        const verdict = await judge(logicalId, entry, {
          tracked,
          providerFor,
          ...(recorded !== undefined && { recorded, namedTypes: [recorded.resourceType] }),
        });
        if (verdict === 'settled') {
          settled.push(ref);
        } else if ('failed' in verdict) {
          if (recorded !== undefined) unknown.push(ref);
        } else {
          const { resourceType, exact } = verdict.holders;
          const next =
            exact && recorded?.resourceType === resourceType
              ? safeMsg`Delete it in AWS if you do not need it: ${proseQuoted(cdkdRemedy('cdkd destroy'))} may delete it too. To keep it, set DeletionPolicy: Retain on ${logicalId} and deploy before any destroy; a destroy then keeps what the record names as well.`
              : exact
                ? safeMsg`Delete it in AWS if you do not need it: ${proseQuoted(cdkdRemedy('cdkd destroy'))} may delete it, or keep this stack's record.`
                : safeMsg`Delete it in AWS if this stack made it and you do not need it; until then ${proseQuoted(cdkdRemedy('cdkd destroy'))} may keep this stack's record.`;
          getLogger().warn(
            safeMsg`${logicalId}: an earlier deploy may have left a resource behind: ${describeHolders(verdict.holders)}. This stack does not track it. ${next}`
          );
        }
      }
    })
  );
  await forgetRecordedCreateTokens(settled, unknown);
}

/**
 * Use the replay's own ledger instance: its cached copy is persisted later and would undo a second
 * writer. A later deploy may have sent the logical id's create again, so an entry goes only once
 * AWS proves that nothing its token made is left.
 */
export async function letGoTakenBackCreates(
  ledger: Pick<CreateTokenLedger, 'letGo' | 'sentEntries' | 'retryLetGo'>,
  creates: readonly RolledBackCreate[],
  from: number,
  query: Omit<TokenHolderQuery, 'recorded' | 'namedTypes' | 'deleted'>
): Promise<number> {
  // Capture the length before the await, so a create noted meanwhile is handled next time.
  const through = creates.length;
  const takenBack = new Map<string, Set<string>>();
  for (const { logicalId, resourceType, record } of creates.slice(from, through)) {
    if (record === undefined) continue;
    const types = takenBack.get(logicalId) ?? new Set();
    if (resourceType !== undefined) types.add(resourceType);
    takenBack.set(logicalId, types);
  }
  if (takenBack.size === 0) return through;
  // A resource the user let go of stays in AWS, so no lookup may hold on to its entry.
  for (const logicalId of takenBack.keys()) if (!(await ledger.retryLetGo(logicalId))) return from;
  let sent: Record<string, SentCreateToken>;
  try {
    sent = await ledger.sentEntries();
  } catch {
    return from;
  }
  const letGo: SentCreateRef[] = [];
  for (const [logicalId, types] of takenBack) {
    const creates = sentCreatesOf(Object.hasOwn(sent, logicalId) ? sent[logicalId] : undefined);
    if (creates.length === 0) letGo.push(logicalId);
    for (const entry of creates) {
      if (
        isNameIntent(entry) ||
        (await judge(logicalId, entry, {
          ...query,
          namedTypes: [...types],
          deleted: { types: [...types], warn: (left) => warnLeftUnheld(logicalId, left) },
        })) === 'settled'
      ) {
        letGo.push({ logicalId, token: entry.token });
      }
    }
  }
  return letGo.length === 0 || (await ledger.letGo(letGo)) ? through : from;
}
