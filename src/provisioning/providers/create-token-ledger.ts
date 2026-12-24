import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  emptyCreateTokenLedger,
  withStateSavedObserver,
  type CreateTokenLedgerDoc,
  type SentCreateToken,
} from '../../state/create-token-ledger.js';
import { getLogger } from '../../utils/logger.js';
import { displayIdent, displayStackName, safeMsg } from '../../utils/display-safe.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { stackScopedCreateToken, type StackScopedCreateTokenOptions } from './idempotency-token.js';
import { keepRetainedAccessKeys } from '../../deployment/stack-access-keys.js';

export interface CreateTokenLedgerStore {
  load(): Promise<CreateTokenLedgerDoc | null>;
  save(ledger: CreateTokenLedgerDoc): Promise<void>;
}

export interface StackCreateToken {
  readonly value: string;
  readonly base: string;
  /**
   * Local epoch ms when this token was first sent for the logical id, possibly in an earlier
   * interrupted run; undefined if this is the first send.
   */
  readonly earlierFirstSentAt: number | undefined;
  readonly ledgerStartedThisDeploy: boolean;
}

export interface CreateTokenLedgerStack {
  readonly stackName: string;
  readonly region: string;
}

export class CreateTokenLedger {
  private doc: CreateTokenLedgerDoc | undefined;
  private loadedAbsent = false;
  private stale = false;
  private startedThisDeploy = false;
  private replaceRecordedLedger = false;
  private stateRecorded = false;
  private stateRecordedPersisted = false;
  /**
   * Rotation not persisted: the stored token still maps to the kept resource, so later creates of
   * these ids are refused.
   */
  private readonly unrecordedLetGo = new Map<string, unknown>();
  private chain: Promise<unknown> = Promise.resolve();
  private readonly logger = getLogger().child('CreateTokenLedger');

  private readonly store: CreateTokenLedgerStore;
  private readonly stack: CreateTokenLedgerStack | undefined;

  constructor(store: CreateTokenLedgerStore, stack?: CreateTokenLedgerStack) {
    this.store = store;
    this.stack = stack;
  }

  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  beginDeploy(exists: boolean): void {
    this.stateRecorded = exists;
    this.replaceRecordedLedger = !exists;
  }

  private async current(): Promise<CreateTokenLedgerDoc | null> {
    if (this.doc !== undefined && !this.stale) return this.doc;
    if (this.loadedAbsent && !this.stale) return null;
    const loaded = await this.store.load();
    this.stale = false;
    this.loadedAbsent = loaded === null;
    if (loaded !== null && this.replaceRecordedLedger && loaded.stateRecorded === true) {
      // No state record but `stateRecorded`: the ledger outlived its record, and resuming it could
      // take over resources a destroy kept.
      this.logger.info(
        'This stack has no state record but its create-token ledger outlived an earlier one; starting a fresh ledger, so this deploy does not take over resources that deployment left.'
      );
      this.doc = emptyCreateTokenLedger(randomUUID());
      this.startedThisDeploy = true;
      return this.doc;
    }
    this.doc = loaded ?? undefined;
    return loaded;
  }

  private async persist(doc: CreateTokenLedgerDoc): Promise<void> {
    if (this.stateRecorded) doc.stateRecorded = true;
    await this.store.save(doc);
    this.replaceRecordedLedger = false;
    if (doc.stateRecorded === true) this.stateRecordedPersisted = true;
  }

  /**
   * Persist before returning. On ledger failure refuse: sending the nonce-free token would let a
   * re-run send another and leak the resource.
   */
  reserve(
    logicalId: string,
    base: string,
    derive: (nonce: string) => string,
    firstSentAt: number
  ): Promise<{
    value: string;
    earlierFirstSentAt: number | undefined;
    ledgerStartedThisDeploy: boolean;
  }> {
    return this.serialized(async () => {
      if (this.unrecordedLetGo.has(logicalId)) {
        throw this.wrapLedgerError(logicalId, this.unrecordedLetGo.get(logicalId));
      }
      const earlier = this.doc?.sent[logicalId];
      if (earlier !== undefined && earlier.base === base) {
        return {
          value: earlier.token,
          earlierFirstSentAt: earlier.firstSentAt,
          ledgerStartedThisDeploy: false,
        };
      }
      let doc: CreateTokenLedgerDoc;
      try {
        const loaded = await this.current();
        if (loaded === null) {
          doc = emptyCreateTokenLedger(randomUUID());
          this.doc = doc;
          this.startedThisDeploy = true;
        } else {
          doc = loaded;
          const recorded = doc.sent[logicalId];
          if (recorded !== undefined && recorded.base === base) {
            return {
              value: recorded.token,
              earlierFirstSentAt: recorded.firstSentAt,
              ledgerStartedThisDeploy: false,
            };
          }
        }
      } catch (error) {
        this.stale = true;
        throw this.wrapLedgerError(logicalId, error);
      }
      const value = derive(doc.nonce);
      const previous = doc.sent[logicalId];
      doc.sent[logicalId] = { base, token: value, firstSentAt };
      try {
        await this.persist(doc);
      } catch (error) {
        if (previous === undefined) delete doc.sent[logicalId];
        else doc.sent[logicalId] = previous;
        this.stale = true;
        throw this.wrapLedgerError(logicalId, error);
      }
      return {
        value,
        earlierFirstSentAt: undefined,
        ledgerStartedThisDeploy: this.startedThisDeploy,
      };
    });
  }

  private wrapLedgerError(logicalId: string, error: unknown): Error {
    const stack =
      this.stack === undefined
        ? 'this stack'
        : `stack ${displayStackName(this.stack.stackName)} (${displayIdent(this.stack.region)})`;
    return new Error(
      safeMsg`Could not read or write the create-token ledger of ${stack} (${
        describeAwsFailure(error).summary
      }), so the create of ${logicalId} was not sent: the token it would send without the ledger is not the one a later deploy would send, and the resource could leak. Re-run the deploy once the ledger can be read and written.`,
      { cause: error }
    );
  }

  rotate(logicalId: string): Promise<void> {
    return this.serialized(async () => {
      try {
        const doc = await this.current();
        if (doc === null) return;
        doc.nonce = randomUUID();
        delete doc.sent[logicalId];
        await this.persist(doc);
        this.unrecordedLetGo.delete(logicalId);
      } catch (error) {
        this.stale = true;
        this.unrecordedLetGo.set(logicalId, error);
        this.logger.warn(
          safeMsg`Could not record in this stack's create-token ledger that ${logicalId} was kept (${
            describeAwsFailure(error).summary
          }). A create of ${logicalId} in this deploy is refused; a later deploy's create of it may be handed the kept resource back, so check the resource it records against the one this deploy kept.`
        );
      }
    });
  }

  letGo(logicalIds: readonly string[]): Promise<boolean> {
    return this.serialized(async () => {
      try {
        const doc = await this.current();
        if (doc === null) return true;
        doc.nonce = randomUUID();
        for (const id of logicalIds) delete doc.sent[id];
        await this.persist(doc);
        for (const id of logicalIds) this.unrecordedLetGo.delete(id);
        return true;
      } catch {
        this.stale = true;
        return false;
      }
    });
  }

  sentEntries(): Promise<Record<string, SentCreateToken>> {
    return this.serialized(async () => {
      try {
        const doc = await this.current();
        return { ...(doc?.sent ?? {}) };
      } catch (error) {
        this.stale = true;
        throw error;
      }
    });
  }

  /** Must be written BEFORE any of these creates is sent. */
  recordSent(
    entries: ReadonlyArray<{
      logicalId: string;
      base: string;
      token: string;
      onlyIfAbsent?: boolean;
    }>,
    firstSentAt: number
  ): Promise<void> {
    return this.serialized(async () => {
      try {
        let doc = await this.current();
        if (doc === null) {
          doc = emptyCreateTokenLedger(randomUUID());
          this.doc = doc;
          this.startedThisDeploy = true;
        }
        let changed = false;
        for (const entry of entries) {
          const recorded = doc.sent[entry.logicalId];
          if (recorded?.base === entry.base && recorded.token === entry.token) continue;
          // A create-by-name intent never replaces another entry: that one may name a live leftover.
          if (entry.onlyIfAbsent === true && recorded !== undefined) continue;
          doc.sent[entry.logicalId] = { base: entry.base, token: entry.token, firstSentAt };
          changed = true;
        }
        if (changed) await this.persist(doc);
      } catch (error) {
        this.stale = true;
        throw error;
      }
    });
  }

  abandonedAt(): Promise<number | undefined> {
    return this.serialized(async () => (await this.current())?.abandonedAt);
  }

  noteAbandoned(at: number): Promise<void> {
    return this.serialized(async () => {
      try {
        const doc = await this.current();
        if (doc === null) return;
        const intents = Object.values(doc.sent).some((e) =>
          e.base.startsWith(ADOPTING_CREATE_BASE)
        );
        if (!intents || (doc.abandonedAt !== undefined && doc.abandonedAt >= at)) return;
        doc.abandonedAt = at;
        await this.persist(doc);
      } catch (error) {
        this.stale = true;
        throw error;
      }
    });
  }

  settleAdoptingCreates(
    drop: readonly string[],
    failedAt: ReadonlyMap<string, number>,
    wrote?: ReadonlyMap<string, { base: string; token: string }>
  ): Promise<void> {
    return this.serialized(async () => {
      try {
        const doc = await this.current();
        if (doc === null) return;
        // With `wrote`, only the entry this deploy wrote is settled: another may name a leftover.
        const adopting = (id: string): boolean => {
          const entry = doc.sent[id];
          if (!isNameIntentBase(entry?.base)) return false;
          const own = wrote?.get(id);
          return wrote === undefined || (own?.base === entry!.base && own.token === entry!.token);
        };
        let changed = false;
        for (const id of drop) {
          if (!adopting(id)) continue;
          delete doc.sent[id];
          changed = true;
        }
        for (const [id, at] of failedAt) {
          const entry = adopting(id) ? doc.sent[id] : undefined;
          if (entry === undefined || entry.failedAt !== undefined) continue;
          entry.failedAt = at;
          changed = true;
        }
        if (changed) await this.persist(doc);
      } catch (error) {
        this.stale = true;
        throw error;
      }
    });
  }

  /** Only call while holding the stack lock, after beginDeploy. */
  prefetch(): Promise<void> {
    return this.serialized(async () => {
      try {
        await this.current();
      } catch {
        this.stale = true;
      }
    });
  }

  /** Only after the deploy has succeeded and its state record names each id. */
  forget(logicalIds: readonly string[]): Promise<void> {
    return this.serialized(async () => {
      try {
        const doc = await this.current();
        if (doc === null) return;
        const present = logicalIds.filter((id) => doc.sent[id] !== undefined);
        if (present.length === 0) return;
        for (const id of present) delete doc.sent[id];
        await this.persist(doc);
      } catch (error) {
        this.stale = true;
        this.logger.warn(
          safeMsg`Could not clear recorded creates from this stack's create-token ledger (${
            describeAwsFailure(error).summary
          }); they stay until a later successful deploy clears them.`
        );
      }
    });
  }

  noteStateSaved(stackName: string, region: string): Promise<void> {
    if (
      this.stack === undefined ||
      this.stack.stackName !== stackName ||
      this.stack.region !== region
    ) {
      return Promise.resolve();
    }
    this.stateRecorded = true;
    if (this.stateRecordedPersisted) return Promise.resolve();
    return this.serialized(async () => {
      if (this.stateRecordedPersisted) return;
      try {
        const doc = await this.current();
        if (doc === null || doc.stateRecorded === true) {
          this.stateRecordedPersisted = true;
          return;
        }
        await this.persist(doc);
      } catch (error) {
        this.stale = true;
        this.logger.warn(
          safeMsg`Could not mark this stack's create-token ledger as recorded (${
            describeAwsFailure(error).summary
          }); the next state save tries again.`
        );
      }
    });
  }
}

export interface CreateTokenLedgerBackend {
  loadCreateTokenLedger(stackName: string, region: string): Promise<CreateTokenLedgerDoc | null>;
  saveCreateTokenLedger(
    stackName: string,
    region: string,
    ledger: CreateTokenLedgerDoc
  ): Promise<void>;
}

export function ledgerForStack(
  backend: CreateTokenLedgerBackend,
  stackName: string,
  region: string
): CreateTokenLedger {
  return new CreateTokenLedger(
    {
      load: () => backend.loadCreateTokenLedger(stackName, region),
      save: (doc) => backend.saveCreateTokenLedger(stackName, region, doc),
    },
    { stackName, region }
  );
}

const ledgerStore = new AsyncLocalStorage<CreateTokenLedger>();

/** No token type's base may start with this prefix. */
export const ADOPTING_CREATE_BASE = 'adopt-by-name:';
/** A create of a type that refuses a taken name; never licenses taking a holder back. */
export const CREATE_BY_NAME_BASE = 'create-by-name:';

export function isNameIntentBase(base: string | undefined): boolean {
  return (
    base !== undefined &&
    (base.startsWith(ADOPTING_CREATE_BASE) || base.startsWith(CREATE_BY_NAME_BASE))
  );
}

export async function recordedCreatesByName(): Promise<
  ReadonlyMap<string, RecordedAdoptingCreate> | undefined
> {
  const ledger = ledgerStore.getStore();
  if (ledger === undefined) return undefined;
  const out = new Map<string, RecordedAdoptingCreate>();
  for (const [logicalId, entry] of Object.entries(await ledger.sentEntries())) {
    if (!entry.base.startsWith(CREATE_BY_NAME_BASE)) continue;
    out.set(logicalId, {
      resourceType: entry.base.slice(CREATE_BY_NAME_BASE.length),
      name: entry.token,
      firstSentAt: entry.firstSentAt,
      ...(entry.failedAt !== undefined && { failedAt: entry.failedAt }),
    });
  }
  return out;
}

export async function recordedAdoptingCreates(): Promise<
  ReadonlyMap<string, RecordedAdoptingCreate> | undefined
> {
  const ledger = ledgerStore.getStore();
  if (ledger === undefined) return undefined;
  const out = new Map<string, RecordedAdoptingCreate>();
  for (const [logicalId, entry] of Object.entries(await ledger.sentEntries())) {
    if (entry.base.startsWith(ADOPTING_CREATE_BASE)) {
      out.set(logicalId, {
        resourceType: entry.base.slice(ADOPTING_CREATE_BASE.length),
        name: entry.token,
        firstSentAt: entry.firstSentAt,
        ...(entry.failedAt !== undefined && { failedAt: entry.failedAt }),
      });
    }
  }
  return out;
}

export interface RecordedAdoptingCreate {
  resourceType: string;
  name: string;
  firstSentAt: number;
  failedAt?: number;
}

export async function recordAdoptingCreates(
  creates: ReadonlyArray<{
    logicalId: string;
    resourceType: string;
    name: string;
    refusesTakenName?: boolean;
  }>
): Promise<void> {
  const ledger = ledgerStore.getStore();
  if (ledger === undefined || creates.length === 0) return;
  await ledger.recordSent(
    creates.map((c) => ({
      logicalId: c.logicalId,
      base: `${c.refusesTakenName === true ? CREATE_BY_NAME_BASE : ADOPTING_CREATE_BASE}${c.resourceType}`,
      ...(c.refusesTakenName === true && { onlyIfAbsent: true }),
      token: c.name,
    })),
    Date.now()
  );
}

export async function noteAbandonedRun(at: number): Promise<boolean> {
  const ledger = ledgerStore.getStore();
  if (ledger === undefined) return true;
  return ledger.noteAbandoned(at).then(
    () => true,
    () => false
  );
}

export async function ledgerAbandonedAt(): Promise<number | undefined> {
  return ledgerStore.getStore()?.abandonedAt();
}

export async function settleAdoptingCreates(
  drop: readonly string[],
  failedAt: ReadonlyMap<string, number> = new Map(),
  wrote?: ReadonlyMap<string, { base: string; token: string }>
): Promise<void> {
  await ledgerStore.getStore()?.settleAdoptingCreates(drop, failedAt, wrote);
}

export function withCreateTokenLedger<T>(ledger: CreateTokenLedger, fn: () => T): T {
  return ledgerStore.run(ledger, () =>
    withStateSavedObserver((stackName, region) => ledger.noteStateSaved(stackName, region), fn)
  );
}

export function noteDeployStateRecord(exists: boolean): void {
  ledgerStore.getStore()?.beginDeploy(exists);
}

export function earliestDefined(...times: ReadonlyArray<number | undefined>): number | undefined {
  const defined = times.filter((t): t is number => t !== undefined);
  return defined.length === 0 ? undefined : Math.min(...defined);
}

export async function prefetchCreateTokenLedger(): Promise<void> {
  await ledgerStore.getStore()?.prefetch();
}

export async function forgetRecordedCreateTokens(logicalIds: readonly string[]): Promise<void> {
  await ledgerStore.getStore()?.forget(logicalIds);
}

/**
 * After a deploy succeeds: names each create-by-name intent whose resource no record holds, then
 * drops them. Warns before the drop, so a kill in between loses neither.
 */
export async function settleUnrecordedCreatesByName(
  isRecorded: (logicalId: string, name: string) => boolean,
  warn: (left: { logicalId: string; resourceType: string; name: string }) => void
): Promise<void> {
  let intents: ReadonlyMap<string, RecordedAdoptingCreate> | undefined;
  try {
    intents = await recordedCreatesByName();
  } catch {
    return;
  }
  const left = [...(intents ?? [])].filter(([logicalId, i]) => !isRecorded(logicalId, i.name));
  for (const [logicalId, i] of left)
    warn({ logicalId, resourceType: i.resourceType, name: i.name });
  if (left.length > 0) await forgetRecordedCreateTokens(left.map(([logicalId]) => logicalId));
}

/** Must list every type whose provider calls reserveStackCreateToken. */
export const LEDGER_TOKEN_RESOURCE_TYPES: ReadonlySet<string> = new Set([
  'AWS::EFS::FileSystem',
  'AWS::FSx::FileSystem',
  'AWS::CloudFront::CloudFrontOriginAccessIdentity',
]);

/** Every arm keeping a resource in AWS calls this, naming every id the kept resource may hold. */
export async function noteRetainedResource(
  resourceType: string,
  logicalId: string,
  physicalId: unknown,
  ...otherIds: unknown[]
): Promise<void> {
  await keepRetainedAccessKeys(resourceType, logicalId, physicalId, ...otherIds);
  if (!LEDGER_TOKEN_RESOURCE_TYPES.has(resourceType)) return;
  await ledgerStore.getStore()?.rotate(logicalId);
}

export async function reserveStackCreateToken(
  options: StackScopedCreateTokenOptions
): Promise<StackCreateToken> {
  const base = stackScopedCreateToken(options);
  const ledger = ledgerStore.getStore();
  if (ledger === undefined) {
    return { value: base, base, earlierFirstSentAt: undefined, ledgerStartedThisDeploy: false };
  }
  const derive = (nonce: string): string =>
    stackScopedCreateToken({
      ...options,
      immutableInputs: [...options.immutableInputs, { createTokenNonce: nonce }],
    });
  const reserved = await ledger.reserve(options.logicalId, base, derive, Date.now());
  return { ...reserved, base };
}
