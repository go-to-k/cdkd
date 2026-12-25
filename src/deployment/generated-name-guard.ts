import { probeFoundSameId, replacementCreateAdoptsName } from './replacement-name-holder.js';
import { SENT_NAME_REWRITTEN } from './replacement-name-holder/name-keys.js';
import {
  derivedSdkCreateName,
  explicitNamePropertyFor,
  fallbackNameRuleTypes,
  withNameGeneration,
  withSkipPrefix,
} from '../provisioning/resource-name.js';
import { isAccessDeniedError } from '../provisioning/name-lookup.js';
import {
  ledgerAbandonedAt,
  noteAbandonedRun,
  recordAdoptingCreates,
  recordedAdoptingCreates,
  recordedCreatesByName,
  ADOPTING_CREATE_BASE,
  CREATE_BY_NAME_BASE,
  settleAdoptingCreates,
  type RecordedAdoptingCreate,
} from '../provisioning/providers/create-token-ledger.js';
import { displaySafe, safeMsg } from '../utils/display-safe.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { startInterruptWatch, type InterruptWatch } from '../provisioning/interrupt-watch.js';
import { createdBeforeFailure } from '../provisioning/auxiliary-failure.js';
import { isAmbiguousOutcomeError } from './retryable-errors/transient.js';
import { isThrottlingError } from './retryable-errors/marks.js';
import { isNameCollisionErrorFrom } from './retryable-errors/name-collision.js';
import type { ProvisionedBy } from '../provisioning/provider-registry.js';
import type { ResourceProvider } from '../types/resource.js';
import type { ResourceChange } from '../types/state.js';
import {
  DEFAULT_TIMING,
  GROUP_WINDOW_MS,
  KEPT_AT_SKEW_MS,
  STILL_LISTED_WHILE_DELETING,
  type Candidate,
  type GeneratedNameGuardInput,
  type GeneratedNameVerdict,
  type GuardTiming,
  type KeptInHistory,
  type LicenseSource,
} from './generated-name-guard/types.js';
import { loadEvidence, lookupAll, type Evidence } from './generated-name-guard/lookup.js';
import { withGuardReadRetry } from './guard-read-retry.js';

export { DEFAULT_TIMING } from './generated-name-guard/types.js';
export type {
  GeneratedNameVerdict,
  LicenseSource,
  KeptInHistory,
  GeneratedNameGuardInput,
  GuardTiming,
} from './generated-name-guard/types.js';

export class GeneratedNameMismatchError extends Error {
  readonly checked: string;
  readonly sent: string | undefined;

  constructor(checked: string, sent: string | undefined) {
    super(
      `the create would send ${sent === undefined ? 'no generated name' : `the name ${sent}`}, ` +
        `not ${checked}, which was checked before the deploy`
    );
    this.name = 'GeneratedNameMismatchError';
    this.checked = checked;
    this.sent = sent;
  }
}

/** A name collision proves nothing: a replayed create whose first response was lost gets one too. */
export function provenNothingCreated(
  error: unknown,
  logicalId: string,
  resourceType: string
): boolean {
  if (createdBeforeFailure(error, logicalId, resourceType) !== undefined) return false;
  if (isAmbiguousOutcomeError(error) || isThrottlingError(error)) return false;
  if (isNameCollisionErrorFrom(error, logicalId)) return false;
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== null && typeof current === 'object'; depth++) {
    const status = (current as { $metadata?: { httpStatusCode?: unknown } }).$metadata
      ?.httpStatusCode;
    if (typeof status === 'number') {
      return status >= 400 && status < 500 && status !== 408 && status !== 429;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export class GeneratedNameGuard {
  private readonly verdicts = new Map<string, Promise<GeneratedNameVerdict>>();
  private readonly decidedAt = new Map<string, number>();
  private readonly candidates = new Map<string, Candidate>();
  private readonly recorded = new Set<string>();
  private readonly sent = new Set<string>();
  private readonly returned = new Set<string>();
  private readonly rejected = new Set<string>();
  private readonly failedAt = new Map<string, number>();
  private readonly firstVerdicts = new Map<string, Promise<GeneratedNameVerdict>>();
  private plannedWrites: Map<string, Promise<void>> | undefined;
  private readonly plannedIds = new Set<string>();
  private groupPending: Candidate[] = [];
  private groupNext: Promise<void> | undefined;
  private groupInFlight: Promise<void> = Promise.resolve();
  private queued: Candidate[] = [];
  private flushing: Promise<void> | undefined;
  private readonly writes = new Set<Promise<void>>();
  private evidenceRead: Promise<Evidence> | undefined;
  private abandonedRead: Promise<number | undefined> | undefined;
  /** `null`: the read failed, so any id may hold an earlier run's intent. */
  private earlierCreatesByName: Promise<
    ReadonlyMap<string, RecordedAdoptingCreate> | undefined | null
  > = Promise.resolve(undefined);
  private historyRead: Promise<readonly KeptInHistory[]> | undefined;
  private recordedRead:
    | Promise<
        ReadonlyMap<string, { resourceType: string; name: string; firstSentAt: number }> | undefined
      >
    | undefined;

  private readonly input: GeneratedNameGuardInput;
  private readonly timing: GuardTiming;

  private constructor(input: GeneratedNameGuardInput) {
    this.input = input;
    this.timing = { ...DEFAULT_TIMING, ...input.timing };
  }

  static start(input: GeneratedNameGuardInput): GeneratedNameGuard | undefined {
    const candidates: Candidate[] = [];
    for (const change of input.changes) {
      const generation =
        change.changeType === 'UPDATE' ? input.replacementGeneration?.(change) : undefined;
      if (change.changeType !== 'CREATE' && generation === undefined) continue;
      const properties = (change.desiredProperties ?? {}) as Record<string, unknown>;
      let decision: { provider: ResourceProvider; provisionedBy: ProvisionedBy };
      let name: string | undefined;
      let deferred = false;
      try {
        decision = input.providerFor({ resourceType: change.resourceType, properties });
        if (!replacementCreateAdoptsName(change.resourceType, decision.provisionedBy)) {
          const refusing =
            generation === undefined ? refusingCreateCandidate(change, decision) : undefined;
          if (refusing !== undefined) candidates.push(refusing);
          continue;
        }
        // A malformed name property is the create's to report; never crash the whole deploy here.
        const derive = (): string | undefined =>
          decision.provider.generatedCreateName?.(
            change.resourceType,
            change.logicalId,
            properties
          );
        name =
          generation === undefined
            ? derive()
            : withNameGeneration({ logicalId: change.logicalId, generation }, derive);
        deferred =
          decision.provider.lookupNeedsResolvedProperties?.(change.resourceType, properties) ===
          true;
      } catch {
        continue;
      }
      if (typeof name !== 'string' || name === '') continue;
      candidates.push({
        logicalId: change.logicalId,
        resourceType: change.resourceType,
        name,
        property: explicitNamePropertyFor(change.resourceType),
        provider: decision.provider,
        properties,
        deferred,
        ...(generation !== undefined && { generation }),
      });
    }
    if (candidates.length === 0) return undefined;
    const guard = new GeneratedNameGuard(input);
    for (const c of candidates) guard.candidates.set(c.logicalId, c);
    // Read before this deploy records its own intents: only an earlier run's count.
    if (candidates.some((c) => c.refusesTakenName === true)) {
      guard.earlierCreatesByName = recordedCreatesByName().catch(() => null);
    }
    guard.ask(candidates.filter((c) => !c.deferred));
    return guard;
  }

  private ask(candidates: readonly Candidate[]): void {
    const free = Promise.resolve<GeneratedNameVerdict>({ kind: 'free' });
    for (const c of candidates) {
      if (c.refusesTakenName !== true) continue;
      this.verdicts.set(c.logicalId, free);
      this.firstVerdicts.set(c.logicalId, free);
    }
    const { verdicts, first } = this.resolve(candidates.filter((c) => c.refusesTakenName !== true));
    for (const [logicalId, verdict] of verdicts) this.verdicts.set(logicalId, verdict);
    for (const [logicalId, verdict] of first) this.firstVerdicts.set(logicalId, verdict);
  }

  private resolve(candidates: readonly Candidate[]): {
    verdicts: Map<string, Promise<GeneratedNameVerdict>>;
    first: Map<string, Promise<GeneratedNameVerdict>>;
  } {
    const out = new Map<string, Promise<GeneratedNameVerdict>>();
    const first = new Map<string, Promise<GeneratedNameVerdict>>();
    const byType = new Map<string, Candidate[]>();
    for (const c of candidates)
      byType.set(c.resourceType, [...(byType.get(c.resourceType) ?? []), c]);
    for (const group of byType.values()) {
      const decided = this.run(group).catch((error: unknown) => ({
        verdicts: new Map<string, GeneratedNameVerdict>(
          group.map((c) => [c.logicalId, { kind: 'failed', error }])
        ),
        deleting: [] as Candidate[],
      }));
      let waited: Promise<Map<string, GeneratedNameVerdict>> | undefined;
      for (const c of group) {
        first.set(
          c.logicalId,
          decided.then(({ verdicts }) => verdicts.get(c.logicalId) ?? { kind: 'free' })
        );
        out.set(
          c.logicalId,
          decided.then(async ({ verdicts, deleting }) => {
            let verdict = verdicts.get(c.logicalId) ?? { kind: 'free' };
            if (deleting.includes(c)) {
              waited ??= this.waitOutDeletion(deleting);
              verdict = (await waited).get(c.logicalId) ?? verdict;
            }
            this.decidedAt.set(c.logicalId, this.timing.now());
            return verdict;
          })
        );
      }
    }
    return { verdicts: out, first };
  }

  /**
   * A re-read that fails or gets 403 keeps the earlier verdict with a warning, never a mid-deploy
   * refusal.
   */
  noteApprovalPrompted(): void {
    const stale = [...this.decidedAt.keys()]
      .map((id) => this.candidates.get(id)!)
      .filter((c) => !c.deferred && !this.sent.has(c.logicalId));
    if (stale.length === 0) return;
    const previous = new Map(stale.map((c) => [c.logicalId, this.verdicts.get(c.logicalId)!]));
    const { verdicts, first } = this.resolve(stale);
    const keepEarlier = (id: string, fresh: Promise<GeneratedNameVerdict>, warn: boolean) =>
      fresh.then(async (v) => {
        if (v.kind !== 'failed' && v.kind !== 'unchecked') return v;
        const earlier = await previous.get(id)!;
        if (earlier.kind !== 'free' && earlier.kind !== 'licensed') return v;
        if (warn)
          this.input.warn?.(
            `${displaySafe(id)}: could not re-read whether a resource holds its generated name after the approval prompt; acting on the earlier lookup.`
          );
        return earlier;
      });
    for (const [id, fresh] of verdicts) this.verdicts.set(id, keepEarlier(id, fresh, true));
    for (const [id, fresh] of first) this.firstVerdicts.set(id, keepEarlier(id, fresh, false));
  }

  recordPlannedIntents(): void {
    if (this.plannedWrites !== undefined) return;
    this.plannedWrites = new Map();
    const byType = new Map<string, Candidate[]>();
    for (const c of this.candidates.values()) {
      if (c.deferred) continue;
      byType.set(c.resourceType, [...(byType.get(c.resourceType) ?? []), c]);
    }
    let typesWaiting = byType.size;
    let allArrived!: () => void;
    const arrived = new Promise<void>((resolve) => (allArrived = resolve));
    const window = new Promise<void>((resolve) => {
      setTimeout(resolve, GROUP_WINDOW_MS);
    });
    this.groupInFlight = Promise.race([arrived, window]);
    const arrive = (): void => {
      typesWaiting--;
      if (typesWaiting === 0) allArrived();
    };
    for (const [resourceType, group] of byType) {
      const write = (async () => {
        let verdicts: GeneratedNameVerdict[];
        try {
          verdicts = await Promise.all(
            group.map((c) => this.firstVerdicts.get(c.logicalId) ?? this.verdicts.get(c.logicalId)!)
          );
        } finally {
          arrive();
        }
        const batch = group.filter(
          (_c, i) => verdicts[i]!.kind === 'free' || verdicts[i]!.kind === 'licensed'
        );
        if (batch.length === 0) return;
        for (const c of batch) this.plannedIds.add(c.logicalId);
        await this.commitPlanned(batch);
      })();
      this.plannedWrites.set(resourceType, write);
      this.writes.add(write);
      write.catch(() => undefined);
    }
  }

  get size(): number {
    return this.candidates.size;
  }

  verdict(logicalId: string): Promise<GeneratedNameVerdict> | undefined {
    return this.verdicts.get(logicalId);
  }

  candidate(logicalId: string): { name: string; property: string | undefined } | undefined {
    const c = this.candidates.get(logicalId);
    return c === undefined ? undefined : { name: c.name, property: c.property };
  }

  async admit(
    logicalId: string,
    resolvedProperties: Record<string, unknown>
  ): Promise<GeneratedNameVerdict | undefined> {
    let c = this.candidates.get(logicalId);
    if (c === undefined) return undefined;
    // A name may depend on properties only the create resolves (FIFO `.fifo`), so re-derive it and
    // refuse a mismatch.
    let sent: string | undefined;
    try {
      sent = this.deriveName(c, resolvedProperties);
    } catch (error) {
      return { kind: 'failed', error };
    }
    // A create-time name differs only behind an intrinsic; the plan's intent stays as written.
    if (c.refusesTakenName === true && sent !== c.name) return undefined;
    if (c.deferred && !this.verdicts.has(logicalId)) {
      if (sent === undefined) return undefined;
      c = { ...c, name: sent, properties: resolvedProperties, deferred: false };
      this.candidates.set(logicalId, c);
      this.ask([c]);
    } else if (sent !== c.name) {
      return { kind: 'failed', error: new GeneratedNameMismatchError(c.name, sent) };
    }
    const verdict = await this.verdicts.get(logicalId)!;
    if (verdict.kind !== 'free' && verdict.kind !== 'licensed') return verdict;
    try {
      const planned = this.plannedWrites?.get(c.resourceType);
      if (planned !== undefined) {
        try {
          await planned;
        } catch (error) {
          if (this.plannedIds.has(logicalId)) throw error;
        }
      }
      await this.recordIntent(c);
    } catch (error) {
      if (c.refusesTakenName !== true) return { kind: 'failed', error };
      this.input.warn?.(
        safeMsg`${logicalId}: could not record its create in the stack's create-token ledger (${
          describeAwsFailure(error).summary
        }); creating it anyway. If this deploy is killed before the create returns, the next ` +
          `deploy cannot tell that this stack made the resource.`
      );
    }
    return verdict;
  }

  /** Whether an earlier deploy of this stack sent this create under this name and never recorded it. */
  async earlierUnfinishedCreate(logicalId: string): Promise<boolean> {
    const c = this.candidates.get(logicalId);
    if (c?.refusesTakenName !== true) return false;
    const earlier = (await this.earlierCreatesByName)?.get(logicalId);
    return earlier?.resourceType === c.resourceType && earlier.name === c.name;
  }

  private deriveName(c: Candidate, properties: Record<string, unknown>): string | undefined {
    if (c.refusesTakenName === true) {
      return derivedSdkCreateName(c.resourceType, c.logicalId, properties);
    }
    const derive = (): string | undefined =>
      c.provider.generatedCreateName?.(c.resourceType, c.logicalId, properties);
    const name =
      c.generation === undefined
        ? derive()
        : withNameGeneration({ logicalId: c.logicalId, generation: c.generation }, derive);
    return typeof name === 'string' && name !== '' ? name : undefined;
  }

  noteSent(logicalId: string): void {
    if (this.candidates.has(logicalId)) this.sent.add(logicalId);
  }

  noteReturned(logicalId: string): void {
    if (this.candidates.has(logicalId)) this.returned.add(logicalId);
  }

  noteFailed(logicalId: string, error: unknown): void {
    const c = this.candidates.get(logicalId);
    if (c === undefined) return;
    if (provenNothingCreated(error, logicalId, c.resourceType)) {
      this.rejected.add(logicalId);
    } else if (!this.failedAt.has(logicalId)) {
      this.failedAt.set(logicalId, this.timing.now());
    }
  }

  /**
   * Call under the deploy lock. Keep intents of unknown-outcome creates: they let a re-run take
   * the resource back.
   */
  async settle(): Promise<void> {
    await Promise.all([...this.writes].map((w) => w.catch(() => undefined)));
    const earlier = await this.earlierCreatesByName;
    // An earlier run's intent outlives this run unless this create returned: its resource may exist.
    const earlierHolds = (id: string): boolean =>
      this.candidates.get(id)?.refusesTakenName === true &&
      (earlier === null || earlier?.has(id) === true);
    const drop = [...this.recorded].filter(
      (id) =>
        (!this.sent.has(id) || this.returned.has(id) || this.rejected.has(id)) &&
        (this.returned.has(id) || !earlierHolds(id))
    );
    const failedAt = new Map(
      [...this.failedAt].filter(([id]) => this.recorded.has(id) && !drop.includes(id))
    );
    if (drop.length === 0 && failedAt.size === 0) return;
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await settleAdoptingCreates(drop, failedAt, this.wroteEntries());
        return;
      } catch (error) {
        lastError = error;
      }
    }
    // An adopting id's lost failedAt stamp leaves its license unbounded: bound it by the run's end.
    const adopting = [...drop, ...failedAt.keys()].some(
      (id) => this.candidates.get(id)?.refusesTakenName !== true
    );
    if (!adopting) {
      this.input.warn?.(
        safeMsg`Could not clear this deploy's settled creates from the stack's create-token ledger (${
          describeAwsFailure(lastError).summary
        }). A later deploy may warn of those resources by name; the next successful deploy clears them.`
      );
      return;
    }
    const bounded = await noteAbandonedRun(this.timing.now());
    this.input.warn?.(
      safeMsg`Could not clear this deploy's unsent name-adopting creates from the stack's create-token ledger (${
        describeAwsFailure(lastError).summary
      }). ` +
        (bounded
          ? 'They license only what existed by now; a later deploy may refuse a resource of those names, which `cdkd import` adopts.'
          : 'Nor could the ledger record when this deploy ended: a later deploy may take back a resource of those names that another deployment creates. They are cleared by the next successful deploy.')
    );
  }

  private wroteEntries(): Map<string, { base: string; token: string }> {
    const out = new Map<string, { base: string; token: string }>();
    for (const id of this.recorded) {
      const c = this.candidates.get(id);
      if (c === undefined) continue;
      const base = c.refusesTakenName === true ? CREATE_BY_NAME_BASE : ADOPTING_CREATE_BASE;
      out.set(id, { base: `${base}${c.resourceType}`, token: c.name });
    }
    return out;
  }

  async readoptedFromRetained(): Promise<string[]> {
    const out: string[] = [];
    for (const [logicalId, verdict] of this.verdicts) {
      if (!this.returned.has(logicalId)) continue;
      const v = await verdict;
      if (v.kind === 'licensed' && (v.via === 'retained' || v.via === 'history'))
        out.push(logicalId);
    }
    return out;
  }

  private recordIntent(c: Candidate): Promise<void> {
    if (this.recorded.has(c.logicalId)) return Promise.resolve();
    this.queued.push(c);
    if (this.flushing === undefined) {
      const flush: Promise<void> = new Promise<void>((resolve) => setImmediate(resolve)).then(
        async () => {
          const batch = this.queued;
          this.queued = [];
          if (this.flushing === flush) this.flushing = undefined;
          await this.writeIntents(batch);
        }
      );
      this.flushing = flush;
      this.writes.add(flush);
    }
    return this.flushing;
  }

  private commitPlanned(batch: readonly Candidate[]): Promise<void> {
    this.groupPending.push(...batch);
    if (this.groupNext === undefined) {
      const next = this.groupInFlight
        .then(
          () => undefined,
          () => undefined
        )
        .then(async () => {
          const carried = this.groupPending;
          this.groupPending = [];
          this.groupNext = undefined;
          await this.writeIntents(carried);
        });
      this.groupNext = next;
      this.groupInFlight = next;
    }
    return this.groupNext;
  }

  private async writeIntents(batch: readonly Candidate[]): Promise<void> {
    await recordAdoptingCreates(
      batch.map((b) => ({
        logicalId: b.logicalId,
        resourceType: b.resourceType,
        name: b.name,
        ...(b.refusesTakenName === true && { refusesTakenName: true }),
      }))
    );
    for (const b of batch) this.recorded.add(b.logicalId);
  }

  private recordedIntents(): Promise<
    ReadonlyMap<string, { resourceType: string; name: string; firstSentAt: number }> | undefined
  > {
    this.recordedRead ??= recordedAdoptingCreates();
    return this.recordedRead;
  }

  private async run(
    candidates: readonly Candidate[]
  ): Promise<{ verdicts: Map<string, GeneratedNameVerdict>; deleting: Candidate[] }> {
    const input = this.input;
    const out = new Map<string, GeneratedNameVerdict>();
    const recorded = this.recordedIntents().then(
      (r) => ({ ok: true as const, value: r }),
      (error: unknown) => ({ ok: false as const, error })
    );
    const { found, typeFailures } = await lookupAll(input, candidates);

    let evidence: Evidence | { error: unknown } | undefined;
    if (found.size > 0) {
      this.evidenceRead ??= loadEvidence(input);
      evidence = await this.evidenceRead.catch((error: unknown) => ({ error }));
    }
    const recordedResult = await recorded;

    const unlicensed: Candidate[] = [];
    for (const c of candidates) {
      const failure = typeFailures.get(c.resourceType);
      if (failure !== undefined) {
        out.set(
          c.logicalId,
          isAccessDeniedError(failure)
            ? { kind: 'unchecked', error: failure }
            : { kind: 'failed', error: failure }
        );
        continue;
      }
      const holder = found.get(c.logicalId);
      if (holder === undefined) {
        out.set(c.logicalId, { kind: 'free' });
        continue;
      }
      if (!recordedResult.ok) {
        out.set(c.logicalId, { kind: 'failed', error: recordedResult.error });
        continue;
      }
      const intent = recordedResult.value?.get(c.logicalId);
      let ownIntent: 'abandoned' | 'failed' | undefined;
      if (
        intent !== undefined &&
        intent.resourceType === c.resourceType &&
        intent.name === c.name
      ) {
        const abandonedAt = await this.abandonedRunAt();
        const byIntent = await this.licenseIfCreatedAfterIntent(
          c,
          holder,
          intent,
          abandonedAt !== undefined && intent.firstSentAt <= abandonedAt ? abandonedAt : undefined
        );
        if (byIntent.kind !== 'held') {
          out.set(c.logicalId, byIntent);
          continue;
        }
        ownIntent = byIntent.ownIntent;
      }
      if (evidence === undefined || 'error' in evidence) {
        out.set(c.logicalId, {
          kind: 'failed',
          error:
            evidence !== undefined && 'error' in evidence
              ? evidence.error
              : new Error('no evidence'),
        });
        continue;
      }
      const named = evidence.namedBy(c.resourceType, holder);
      if (named !== undefined) {
        out.set(c.logicalId, await this.licenseIfKeptBefore(c, holder, named));
        if (out.get(c.logicalId)!.kind === 'held') unlicensed.push(c);
        continue;
      }
      out.set(c.logicalId, { kind: 'held', holder, ...(ownIntent && { ownIntent }) });
      unlicensed.push(c);
    }

    if (
      unlicensed.length > 0 &&
      input.newScheme !== true &&
      input.loadKeptInHistory !== undefined &&
      evidence !== undefined &&
      !('error' in evidence) &&
      evidence.retainedAbsent
    ) {
      let kept: readonly KeptInHistory[];
      try {
        this.historyRead ??= input.loadKeptInHistory();
        kept = await this.historyRead;
      } catch {
        kept = [];
      }
      for (const c of [...unlicensed]) {
        const holder = found.get(c.logicalId)!;
        const match = kept.find(
          (k) =>
            k.logicalId === c.logicalId &&
            k.resourceType === c.resourceType &&
            probeFoundSameId(c.resourceType, k.physicalId, holder)
        );
        if (match === undefined) continue;
        const verdict = await this.licenseIfKeptBefore(c, holder, {
          via: 'history',
          ...(match.keptAt !== undefined && { keptAt: match.keptAt }),
        });
        out.set(c.logicalId, verdict);
        if (verdict.kind !== 'held') unlicensed.splice(unlicensed.indexOf(c), 1);
      }
    }

    const deleting = unlicensed.filter((c) => STILL_LISTED_WHILE_DELETING.has(c.resourceType));
    return { verdicts: out, deleting };
  }

  private async licenseIfKeptBefore(
    c: Candidate,
    holder: string,
    named: { via: LicenseSource; keptAt?: number }
  ): Promise<GeneratedNameVerdict> {
    const licensed: GeneratedNameVerdict = { kind: 'licensed', holder, via: named.via };
    if ((named.via !== 'retained' && named.via !== 'history') || named.keptAt === undefined) {
      return licensed;
    }
    if (c.provider.holderCreatedAt === undefined) return licensed;
    let createdAt: number | undefined;
    try {
      createdAt = await withSkipPrefix(true, () =>
        withGuardReadRetry(() => c.provider.holderCreatedAt!(c.resourceType, holder), c.logicalId)
      );
    } catch (error) {
      if (!isAccessDeniedError(error)) return { kind: 'failed', error };
      this.creationTimeDenied(c, holder, error);
      return licensed;
    }
    if (createdAt === undefined || createdAt <= named.keptAt + KEPT_AT_SKEW_MS) return licensed;
    return { kind: 'held', holder };
  }

  private async licenseIfCreatedAfterIntent(
    c: Candidate,
    holder: string,
    intent: Pick<RecordedAdoptingCreate, 'firstSentAt' | 'failedAt'>,
    abandonedAt: number | undefined
  ): Promise<GeneratedNameVerdict> {
    const licensed: GeneratedNameVerdict = { kind: 'licensed', holder, via: 'ledger' };
    const held: GeneratedNameVerdict = { kind: 'held', holder };
    // An abandoned or failed-create intent must not license by name; the safe direction is
    // refusing, with `cdkd import`.
    const byName: GeneratedNameVerdict =
      abandonedAt !== undefined
        ? { kind: 'held', holder, ownIntent: 'abandoned' }
        : intent.failedAt !== undefined
          ? { kind: 'held', holder, ownIntent: 'failed' }
          : licensed;
    if (c.provider.holderCreatedAt === undefined) return byName;
    let createdAt: number | undefined;
    try {
      createdAt = await withSkipPrefix(true, () =>
        withGuardReadRetry(() => c.provider.holderCreatedAt!(c.resourceType, holder), c.logicalId)
      );
    } catch (error) {
      if (!isAccessDeniedError(error)) return { kind: 'failed', error };
      this.creationTimeDenied(c, holder, error);
      return byName;
    }
    if (createdAt === undefined) return byName;
    const { firstSentAt, failedAt } = intent;
    if (Number.isFinite(firstSentAt) && createdAt < firstSentAt - KEPT_AT_SKEW_MS) return held;
    for (const until of [abandonedAt, failedAt]) {
      if (until !== undefined && createdAt > until + KEPT_AT_SKEW_MS) return held;
    }
    return licensed;
  }

  private creationTimeDenied(c: Candidate, holder: string, error: unknown): void {
    this.input.warn?.(
      safeMsg`${c.logicalId}: could not read when ${holder} was created (${describeAwsFailure(error).summary}); ` +
        `deciding by its name alone, as for a type that reports no creation time. Grant the type's ` +
        `Describe permission to narrow that.`
    );
  }

  private async abandonedRunAt(): Promise<number | undefined> {
    this.abandonedRead ??= ledgerAbandonedAt()
      .catch(() => undefined)
      .then((fromLedger) => {
        const at = [fromLedger, this.input.abandonedRunAt].filter(
          (v): v is number => typeof v === 'number' && Number.isFinite(v)
        );
        return at.length > 0 ? Math.max(...at) : undefined;
      });
    return this.abandonedRead;
  }

  private async waitOutDeletion(
    candidates: readonly Candidate[]
  ): Promise<Map<string, GeneratedNameVerdict>> {
    const out = new Map<string, GeneratedNameVerdict>();
    let pending = [...candidates];
    const until = this.timing.now() + this.timing.cooldownMs;
    const watch = startInterruptWatch('generated-name deletion cooldown');
    try {
      while (pending.length > 0 && this.timing.now() < until) {
        await this.sleepUnlessInterrupted(this.timing.cooldownStepMs, watch);
        if (watch.isInterrupted()) {
          for (const c of pending) {
            out.set(c.logicalId, { kind: 'failed', error: watch.onInterrupted() });
          }
          return out;
        }
        const { found, typeFailures } = await lookupAll(this.input, pending);
        pending = pending.filter((c) => {
          if (typeFailures.has(c.resourceType)) return true;
          if (found.has(c.logicalId)) return true;
          out.set(c.logicalId, { kind: 'free' });
          return false;
        });
      }
      return out;
    } finally {
      watch.dispose();
    }
  }

  private sleepUnlessInterrupted(ms: number, watch: InterruptWatch): Promise<void> {
    if (watch.isInterrupted()) return Promise.resolve();
    let timer: ReturnType<typeof setInterval> | undefined;
    const slept = new AbortController();
    const interrupted = new Promise<void>((resolve) => {
      timer = setInterval(() => {
        if (watch.isInterrupted()) resolve();
      }, 200);
    });
    return Promise.race([this.timing.sleep(ms, slept.signal), interrupted]).finally(() => {
      clearInterval(timer);
      slept.abort();
    });
  }
}

// Their create mints a new version or overwrites by name, so it never refuses a taken name.
const NEVER_REFUSES_TAKEN_NAME: ReadonlySet<string> = new Set([
  'AWS::ECS::TaskDefinition',
  'AWS::IAM::Policy',
  'AWS::Lambda::LayerVersion',
]);

/** Whether an SDK create of this type, naming nothing, records a create-by-name intent. */
export function recordsCreateByName(resourceType: string): boolean {
  if (replacementCreateAdoptsName(resourceType, 'sdk')) return false;
  if (NEVER_REFUSES_TAKEN_NAME.has(resourceType)) return false;
  // These providers rewrite the derived name (a prefix flag), so the intent would name another.
  if (Object.hasOwn(SENT_NAME_REWRITTEN, resourceType)) return false;
  return fallbackNameRuleTypes().includes(resourceType);
}

function refusingCreateCandidate(
  change: ResourceChange,
  decision: { provider: ResourceProvider; provisionedBy: ProvisionedBy }
): Candidate | undefined {
  if (change.changeType !== 'CREATE' || decision.provisionedBy === 'cc-api') return undefined;
  if (!recordsCreateByName(change.resourceType)) return undefined;
  const properties = (change.desiredProperties ?? {}) as Record<string, unknown>;
  const name = derivedSdkCreateName(change.resourceType, change.logicalId, properties);
  if (name === undefined || name === '') return undefined;
  return {
    logicalId: change.logicalId,
    resourceType: change.resourceType,
    name,
    property: explicitNamePropertyFor(change.resourceType),
    provider: decision.provider,
    properties,
    deferred: false,
    refusesTakenName: true,
  };
}
