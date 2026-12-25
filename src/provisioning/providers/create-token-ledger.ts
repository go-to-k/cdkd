import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  emptyCreateTokenLedger,
  sentCreatesOf,
  setSentCreates,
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

/**
 * One create of a logical id, or (as a bare logical id) every create of it. Name intents of two
 * types can hold the same name: `base` tells them apart.
 */
export type SentCreateRef =
  | string
  | { readonly logicalId: string; readonly token: string; readonly base?: string };

const isTokenCreate = (entry: SentCreateToken): boolean => !isNameIntentBase(entry.base);

/**
 * What stays of a logical id's creates beneath a newer one. A name-adopting intent goes: it would
 * license a later create to take the holder of its name.
 */
const demoted = (creates: readonly SentCreateToken[]): SentCreateToken[] =>
  creates
    .filter((entry) => !entry.base.startsWith(ADOPTING_CREATE_BASE))
    .map((entry) => (isTokenCreate(entry) ? { ...entry, superseded: true } : entry));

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
  private readonly unrecordedLetGo = new Map<
    string,
    { error: unknown; keptIds: readonly string[] }
  >();
  private readonly sentNow = new Set<string>();
  /** What this run's creates returned, by token; written with the next write of the ledger. */
  private readonly createdNow = new Map<string, { physicalId: string; resourceType: string }>();
  private createdUnsaved = false;
  /** Sends of a token that AWS did not provably refuse. One an earlier run left counts as one. */
  private readonly openSends = new Map<string, number>();
  private readonly refusedNow = new Set<string>();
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

  private withCreatedIds(doc: CreateTokenLedgerDoc): CreateTokenLedgerDoc {
    for (const entry of Object.values(doc.sent).flatMap(sentCreatesOf)) {
      const created = this.createdNow.get(entry.token);
      if (created === undefined) continue;
      entry.createdId = created.physicalId;
      entry.resourceType = created.resourceType;
    }
    return doc;
  }

  private async persist(doc: CreateTokenLedgerDoc): Promise<void> {
    if (this.stateRecorded) doc.stateRecorded = true;
    const unsaved = this.createdUnsaved;
    // Cleared first: a create can return while the write is on its way.
    this.createdUnsaved = false;
    try {
      await this.store.save(this.withCreatedIds(doc));
    } catch (error) {
      this.createdUnsaved ||= unsaved;
      throw error;
    }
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
    firstSentAt: number,
    resourceType?: string
  ): Promise<{
    value: string;
    earlierFirstSentAt: number | undefined;
    ledgerStartedThisDeploy: boolean;
  }> {
    return this.serialized(async () => {
      const refused = this.unrecordedLetGo.get(logicalId);
      if (refused !== undefined) throw this.wrapLedgerError(logicalId, refused.error);
      this.sentNow.add(logicalId);
      const cached = this.doc?.sent[logicalId];
      // Sending a token whose resource is known may make another one, so that id must go first.
      const resumable = (entry: SentCreateToken | undefined): entry is SentCreateToken =>
        entry?.base === base &&
        entry.createdId === undefined &&
        entry.holderUnknown === undefined &&
        !this.createdNow.has(entry.token);
      const resumed = (entry: SentCreateToken) => {
        this.noteSend(entry.token, true);
        return {
          value: entry.token,
          earlierFirstSentAt: entry.resentAt ?? entry.firstSentAt,
          ledgerStartedThisDeploy: false,
        };
      };
      if (resumable(cached)) return resumed(cached);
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
          if (resumable(recorded)) return resumed(recorded);
        }
      } catch (error) {
        this.stale = true;
        throw this.wrapLedgerError(logicalId, error);
      }
      const previous = doc.sent[logicalId];
      const sentBefore = sentCreatesOf(this.withCreatedIds(doc).sent[logicalId]);
      const same = sentBefore.find((entry) => entry.base === base);
      const value = same?.token ?? derive(doc.nonce);
      const created = this.createdNow.get(value);
      this.createdNow.delete(value);
      // An unknown holder may be one this stack let go of, so only one made from now on is taken.
      const unknown = same?.holderUnknown === true;
      const latest: SentCreateToken = {
        base,
        token: value,
        firstSentAt: same?.firstSentAt ?? firstSentAt,
        ...(unknown
          ? { resentAt: firstSentAt }
          : same?.resentAt !== undefined && { resentAt: same.resentAt }),
        ...(same?.superseded === true && { superseded: true }),
        ...(resourceType !== undefined && { resourceType }),
      };
      setSentCreates(doc.sent, logicalId, [
        latest,
        ...demoted(sentBefore.filter((e) => e !== same)),
      ]);
      try {
        await this.persist(doc);
      } catch (error) {
        if (previous === undefined) delete doc.sent[logicalId];
        else doc.sent[logicalId] = previous;
        if (created !== undefined) this.createdNow.set(value, created);
        this.stale = true;
        throw this.wrapLedgerError(logicalId, error);
      }
      if (same !== undefined && !unknown) return resumed(latest);
      this.noteSend(value, same !== undefined);
      return {
        value,
        earlierFirstSentAt: undefined,
        ledgerStartedThisDeploy: this.startedThisDeploy,
      };
    });
  }

  private noteSend(token: string, sentBefore: boolean): void {
    this.openSends.set(token, (this.openSends.get(token) ?? (sentBefore ? 1 : 0)) + 1);
    this.refusedNow.delete(token);
  }

  /** AWS refused the last send of `token`. Makes no call: `saveOutcomes` drops its entry. */
  noteRefused(token: string): void {
    const open = (this.openSends.get(token) ?? 0) - 1;
    if (open < 0) return;
    this.openSends.set(token, open);
    if (open === 0) this.refusedNow.add(token);
  }

  /** What the create of `token` returned. Makes no call: the next write of the ledger holds it. */
  noteCreated(token: string, resourceType: string, physicalId: string): void {
    this.createdNow.set(token, { physicalId, resourceType });
    this.createdUnsaved = true;
  }

  /**
   * What each create returned, and nothing for one AWS refused. For a run that ends without letting
   * go of its entries. Must run under the stack lock.
   */
  saveOutcomes(): Promise<void> {
    return this.serialized(async () => {
      if (!this.createdUnsaved && this.refusedNow.size === 0) return;
      try {
        const doc = await this.current();
        if (doc === null) return;
        const refused = [...this.refusedNow];
        const dropped = this.drop(
          doc,
          Object.keys(doc.sent).flatMap((logicalId) =>
            refused.map((token) => ({ logicalId, token }))
          )
        );
        if (dropped || this.createdUnsaved) await this.persist(doc);
        for (const token of refused) this.refusedNow.delete(token);
      } catch (error) {
        this.stale = true;
        this.logger.debug(
          safeMsg`Could not record in the create-token ledger what this run's creates made: ${describeAwsFailure(error).summary}`
        );
      }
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

  private async letGoOfKept(logicalId: string, keptIds: readonly string[]): Promise<void> {
    const doc = await this.current();
    if (doc === null) return;
    doc.nonce = randomUUID();
    const creates = sentCreatesOf(this.withCreatedIds(doc).sent[logicalId]);
    const madeKept = (e: SentCreateToken): boolean =>
      e.createdId !== undefined && keptIds.includes(e.createdId);
    // An entry with no id may be the kept resource's, unless another one is known to be.
    const known = creates.some(madeKept);
    setSentCreates(
      doc.sent,
      logicalId,
      creates.filter(
        (e) => isTokenCreate(e) && !madeKept(e) && (known || e.createdId !== undefined)
      )
    );
    await this.persist(doc);
    this.unrecordedLetGo.delete(logicalId);
  }

  rotate(logicalId: string, keptIds: readonly string[] = []): Promise<void> {
    return this.serialized(async () => {
      try {
        await this.letGoOfKept(logicalId, keptIds);
      } catch (error) {
        this.stale = true;
        this.unrecordedLetGo.set(logicalId, { error, keptIds });
        this.logger.warn(
          safeMsg`Could not record in this stack's create-token ledger that ${logicalId} was kept (${
            describeAwsFailure(error).summary
          }). A create of ${logicalId} in this deploy is refused; a later deploy's create of it may be handed the kept resource back, so check the resource it records against the one this deploy kept.`
        );
      }
    });
  }

  /** False when a `rotate` of this logical id failed and failed again; true otherwise. */
  retryLetGo(logicalId: string): Promise<boolean> {
    return this.serialized(async () => {
      const pending = this.unrecordedLetGo.get(logicalId);
      if (pending === undefined) return true;
      try {
        await this.letGoOfKept(logicalId, pending.keptIds);
        return true;
      } catch {
        this.stale = true;
        return false;
      }
    });
  }

  /** The record is about to name a resource under each logical id that no create of it made. */
  supersede(logicalIds: readonly string[]): Promise<void> {
    return this.serialized(async () => {
      try {
        const doc = await this.current();
        if (doc === null) return;
        const left = logicalIds.filter((id) =>
          sentCreatesOf(doc.sent[id]).some((e) => isTokenCreate(e) && e.superseded !== true)
        );
        if (left.length === 0) return;
        for (const id of left) {
          setSentCreates(
            doc.sent,
            id,
            sentCreatesOf(doc.sent[id]).map((e) =>
              isTokenCreate(e) ? { ...e, superseded: true } : e
            )
          );
        }
        await this.persist(doc);
      } catch (error) {
        this.stale = true;
        throw error;
      }
    });
  }

  private drop(doc: CreateTokenLedgerDoc, refs: readonly SentCreateRef[]): boolean {
    let dropped = false;
    for (const ref of refs) {
      const logicalId = typeof ref === 'string' ? ref : ref.logicalId;
      const creates = sentCreatesOf(doc.sent[logicalId]);
      const left =
        typeof ref === 'string'
          ? []
          : creates.filter(
              (e) => e.token !== ref.token || (ref.base !== undefined && e.base !== ref.base)
            );
      if (left.length === creates.length) continue;
      setSentCreates(doc.sent, logicalId, left);
      dropped = true;
    }
    return dropped;
  }

  letGo(refs: readonly SentCreateRef[]): Promise<boolean> {
    return this.serialized(async () => {
      try {
        const doc = await this.current();
        if (doc === null) return true;
        doc.nonce = randomUUID();
        this.drop(doc, refs);
        await this.persist(doc);
        for (const ref of refs) if (typeof ref === 'string') this.unrecordedLetGo.delete(ref);
        return true;
      } catch {
        this.stale = true;
        return false;
      }
    });
  }

  sentThisRun(logicalId: string): boolean {
    return this.sentNow.has(logicalId);
  }

  sentEntries(): Promise<Record<string, SentCreateToken>> {
    return this.serialized(async () => {
      try {
        const doc = await this.current();
        return doc === null ? {} : { ...this.withCreatedIds(doc).sent };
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
          // One killed create by name is enough to name: a second never replaces it.
          const before = sentCreatesOf(recorded);
          if (entry.onlyIfAbsent === true && !before.every(isTokenCreate)) continue;
          setSentCreates(doc.sent, entry.logicalId, [
            { base: entry.base, token: entry.token, firstSentAt },
            ...demoted(before),
          ]);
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
          setSentCreates(doc.sent, id, sentCreatesOf(doc.sent[id]).slice(1));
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

  /**
   * Only after the deploy has succeeded, and only for an id whose created resource its state record
   * names or AWS proved gone.
   */
  forget(
    refs: readonly SentCreateRef[],
    unknownHolder: ReadonlyArray<Exclude<SentCreateRef, string>> = []
  ): Promise<void> {
    return this.serialized(async () => {
      try {
        const doc = await this.current();
        if (doc === null) return;
        let changed = this.drop(doc, refs);
        for (const ref of unknownHolder) {
          for (const entry of sentCreatesOf(doc.sent[ref.logicalId])) {
            if (entry.token !== ref.token || entry.holderUnknown === true) continue;
            entry.holderUnknown = true;
            changed = true;
          }
        }
        if (changed) await this.persist(doc);
      } catch (error) {
        this.stale = true;
        warnCreatesNotForgotten(error);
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

export function warnCreatesNotForgotten(error: unknown): void {
  getLogger()
    .child('CreateTokenLedger')
    .warn(
      safeMsg`Could not clear recorded creates from this stack's create-token ledger (${
        describeAwsFailure(error).summary
      }); they stay until a later successful deploy clears them.`
    );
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

export function boundCreateTokenLedger(): CreateTokenLedger | undefined {
  return ledgerStore.getStore();
}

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
  for (const [logicalId, latest] of Object.entries(await ledger.sentEntries())) {
    const entry = sentCreatesOf(latest).find((e) => e.base.startsWith(CREATE_BY_NAME_BASE));
    if (entry === undefined) continue;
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

/** `unknownHolder`: recorded entries AWS could not be asked about. */
export async function forgetRecordedCreateTokens(
  refs: readonly SentCreateRef[],
  unknownHolder?: Parameters<CreateTokenLedger['forget']>[1]
): Promise<void> {
  await ledgerStore.getStore()?.forget(refs, unknownHolder);
}

/** A provider calls this once it knows that its create, not another stack's, made `physicalId`. */
export function noteTokenCreated(token: string, resourceType: string, physicalId: string): void {
  ledgerStore.getStore()?.noteCreated(token, resourceType, physicalId);
}

export function noteTokenRefused(token: string): void {
  ledgerStore.getStore()?.noteRefused(token);
}

export async function saveCreateOutcomes(): Promise<void> {
  await ledgerStore.getStore()?.saveOutcomes();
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
  // Only the intent: a token create under the same logical id is settled on its own.
  if (left.length > 0) {
    await forgetRecordedCreateTokens(
      left.map(([logicalId, i]) => ({
        logicalId,
        token: i.name,
        base: `${CREATE_BY_NAME_BASE}${i.resourceType}`,
      }))
    );
  }
}

/** Must list every type whose provider calls reserveStackCreateToken. */
export const LEDGER_TOKEN_RESOURCE_TYPES: ReadonlySet<string> = new Set([
  'AWS::EFS::FileSystem',
  'AWS::FSx::FileSystem',
  'AWS::CloudFront::CloudFrontOriginAccessIdentity',
]);

/**
 * Must run BEFORE the save of a record that takes on resources without a create (an import, a
 * refactor): else a killed create's entry is settled by a file system it did not make.
 */
export async function supersedeSentCreates(
  backend: CreateTokenLedgerBackend,
  stackName: string,
  region: string,
  logicalIds: readonly string[],
  resources: Readonly<Record<string, { resourceType?: unknown }>>
): Promise<void> {
  const taken = logicalIds.filter(
    (id) =>
      Object.hasOwn(resources, id) &&
      LEDGER_TOKEN_RESOURCE_TYPES.has(String(resources[id]?.resourceType))
  );
  if (taken.length === 0) return;
  try {
    await ledgerForStack(backend, stackName, region).supersede(taken);
  } catch (error) {
    throw new Error(
      safeMsg`Could not read or write the create-token ledger of stack ${displayStackName(stackName)} (${displayIdent(region)}) (${describeAwsFailure(error).summary}), so its state was not written. Re-run once the ledger can be read and written.`,
      { cause: error }
    );
  }
}

/** Every arm keeping a resource in AWS calls this, naming every id the kept resource may hold. */
export async function noteRetainedResource(
  resourceType: string,
  logicalId: string,
  physicalId: unknown,
  ...otherIds: unknown[]
): Promise<void> {
  await keepRetainedAccessKeys(resourceType, logicalId, physicalId, ...otherIds);
  if (resourceType === 'AWS::CloudFormation::Stack') {
    // A kept row's child records move to a stack of their own, or a re-added row adopts them.
    const { keepRetainedNestedChild } = await import('../../deployment/retained-nested-child.js');
    await keepRetainedNestedChild(resourceType, logicalId);
  }
  if (!LEDGER_TOKEN_RESOURCE_TYPES.has(resourceType)) return;
  await ledgerStore.getStore()?.rotate(
    logicalId,
    [physicalId, ...otherIds].filter((id): id is string => typeof id === 'string')
  );
}

export async function reserveStackCreateToken(
  options: StackScopedCreateTokenOptions & { resourceType?: string }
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
  const reserved = await ledger.reserve(
    options.logicalId,
    base,
    derive,
    Date.now(),
    options.resourceType
  );
  return { ...reserved, base };
}
