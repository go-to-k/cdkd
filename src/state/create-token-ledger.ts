/**
 * FSx/EFS/OAI create tokens bind for the resource's life: replace `nonce` exactly when cdkd lets
 * go of resources; record `sent` before each create.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

export const CREATE_TOKEN_LEDGER_VERSION = 1;

export interface SentCreateToken {
  base: string;
  token: string;
  /** Local epoch ms. */
  firstSentAt: number;
  /** Absent in an entry an older cdkd wrote. */
  resourceType?: string;
  /** What the create returned; absent when the run did not learn or could not write it. */
  createdId?: string;
  /**
   * A deploy succeeded without learning whether its record names what this token made: the token's
   * holder may be a resource this stack recorded and later let go of.
   */
  holderUnknown?: true;
  /** Local epoch ms of the first send after `holderUnknown`: an older holder is not taken. */
  resentAt?: number;
  /**
   * Another create of the logical id came after this one, so what the record names may be that
   * one's. Never cleared, also when this token is sent again.
   */
  superseded?: true;
  /**
   * Creates of the same logical id sent before this one and not settled yet, newest first. An older
   * cdkd drops them when it next writes the ledger, as it did before this field existed.
   */
  earlier?: SentCreateToken[];
  /**
   * Local epoch ms when a name-adopting create with unknown outcome (timeout, 5xx) came back
   * failed.
   */
  failedAt?: number;
}

export function emptyCreateTokenLedger(nonce: string): CreateTokenLedgerDoc {
  return {
    ledgerVersion: CREATE_TOKEN_LEDGER_VERSION,
    nonce,
    sent: Object.create(null) as Record<string, SentCreateToken>,
  };
}

export interface CreateTokenLedgerDoc {
  ledgerVersion: number;
  nonce: string;
  sent: Record<string, SentCreateToken>;
  /**
   * This flag with no state record means an older cdkd deleted only the record: start a fresh
   * ledger, do not resume.
   */
  stateRecorded?: boolean;
  /**
   * Epoch ms lease horizon (last renewal + interval) of an abandoned run; it created nothing after
   * this.
   */
  abandonedAt?: number;
}

export function sentCreatesOf(entry: SentCreateToken | undefined): SentCreateToken[] {
  return entry === undefined ? [] : [entry, ...(entry.earlier ?? [])];
}

/** `creates` newest first; none removes the logical id. */
export function setSentCreates(
  sent: Record<string, SentCreateToken>,
  logicalId: string,
  creates: readonly SentCreateToken[]
): void {
  const [latest, ...earlier] = creates.map(({ earlier: _nested, ...create }) => create);
  if (latest === undefined) delete sent[logicalId];
  else sent[logicalId] = { ...latest, ...(earlier.length > 0 && { earlier }) };
}

const isSent = (value: unknown): value is SentCreateToken => {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['base'] === 'string' &&
    typeof v['token'] === 'string' &&
    typeof v['firstSentAt'] === 'number' &&
    Number.isFinite(v['firstSentAt'])
  );
};

function parseSent(entry: SentCreateToken): SentCreateToken {
  const raw = entry as unknown as Record<string, unknown>;
  const earlier = Array.isArray(raw['earlier']) ? raw['earlier'].filter(isSent) : [];
  return {
    base: entry.base,
    token: entry.token,
    firstSentAt: entry.firstSentAt,
    ...(typeof raw['resourceType'] === 'string' && { resourceType: raw['resourceType'] }),
    ...(typeof raw['createdId'] === 'string' && { createdId: raw['createdId'] }),
    ...(raw['holderUnknown'] === true && { holderUnknown: true as const }),
    ...(raw['superseded'] === true && { superseded: true as const }),
    ...(typeof raw['resentAt'] === 'number' &&
      Number.isFinite(raw['resentAt']) && { resentAt: raw['resentAt'] }),
    ...(typeof raw['failedAt'] === 'number' &&
      Number.isFinite(raw['failedAt']) && { failedAt: raw['failedAt'] }),
    ...(earlier.length > 0 && {
      earlier: earlier.map((e) => {
        const { earlier: _nested, ...create } = parseSent(e);
        return create;
      }),
    }),
  };
}

/**
 * null means unreadable and the caller throws: never mint a fresh nonce over a body a newer binary
 * may have written.
 */
export function parseCreateTokenLedger(body: string): CreateTokenLedgerDoc | null {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const doc = raw as Record<string, unknown>;
  if (doc['ledgerVersion'] !== CREATE_TOKEN_LEDGER_VERSION) return null;
  if (typeof doc['nonce'] !== 'string' || doc['nonce'] === '') return null;
  // Null-prototype: unvalidated logical ids such as `__proto__` must stay ordinary keys.
  const sent: Record<string, SentCreateToken> = Object.create(null);
  const rawSent = doc['sent'];
  if (typeof rawSent === 'object' && rawSent !== null && !Array.isArray(rawSent)) {
    for (const [logicalId, entry] of Object.entries(rawSent)) {
      if (isSent(entry)) sent[logicalId] = parseSent(entry);
    }
  }
  return {
    ledgerVersion: CREATE_TOKEN_LEDGER_VERSION,
    nonce: doc['nonce'],
    sent,
    ...(doc['stateRecorded'] === true && { stateRecorded: true }),
    ...(typeof doc['abandonedAt'] === 'number' &&
      Number.isFinite(doc['abandonedAt']) && { abandonedAt: doc['abandonedAt'] }),
  };
}

/** Must never throw. */
export type StateSavedObserver = (stackName: string, region: string) => Promise<void>;

const stateSavedObserver = new AsyncLocalStorage<StateSavedObserver>();

export function withStateSavedObserver<T>(observer: StateSavedObserver, fn: () => T): T {
  return stateSavedObserver.run(observer, fn);
}

export async function notifyStateSaved(stackName: string, region: string): Promise<void> {
  await stateSavedObserver.getStore()?.(stackName, region);
}
