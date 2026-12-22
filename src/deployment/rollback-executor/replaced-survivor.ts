/**
 * go-to-k/cdkd#2631: whether the OLD resource of a replacement whose cleanup
 * delete was not confirmed (`CompletedOperation.oldResourceMaySurvive`) still
 * exists, read before the reverse replacement re-creates it.
 *
 * The read is the provider's `readCurrentState` — the drift read, which
 * answers `RESOURCE_NOT_FOUND` on AWS's not-found — through the provider the
 * re-create would take. Only that sentinel proves the resource gone. Only a
 * NON-EMPTY property bag proves it there: a few providers answer `{}` without
 * reading AWS at all. The replay refuses anything else rather than guess:
 * `'unreadable'` (no such read for the type, or the empty bag — a re-run
 * meets the same answer) and `'unknown'` (an error, no usable old id, or a
 * read that did not answer in time — a re-run reads again).
 */
import { isDeleteStarted, isRefusedByName } from '../../provisioning/delete-started.js';
import { RESOURCE_NOT_FOUND, type SurvivorIdentityRead } from '../../types/resource.js';
import type { ProviderRegistry } from '../../provisioning/provider-registry.js';
import { withReplayDeletePrinting, type ReplayOpScope } from './replay-scope.js';
import { resolveReplacementOldType } from './plan/classify.js';
import type { CompletedOperation, RollbackExecutorContext } from './types.js';
import {
  physicalIdIsIdentity,
  SURVIVOR_IDENTITY_ATTRIBUTES,
} from '../recorded-identity-attributes.js';
import { recordedIdentityId } from '../../provisioning/recorded-identity.js';
import { withGuardReadRetry } from '../guard-read-retry.js';

/**
 * go-to-k/cdkd#2631: whether a replaced resource's failed delete was refused
 * by AWS outright (`'kept'`), by NAME (`isRefusedByName`). Anything else is
 * `'unconfirmed'`: the delete may have been accepted and still be running.
 * So is a refusal from a delete that had already stripped the resource
 * (`markDeleteStarted`, go-to-k/cdkd#4946): what survives is not what the
 * old record describes, so it is never re-adopted.
 */
export function replacedDeleteFailureVerdict(error: unknown): 'kept' | 'unconfirmed' {
  if (isDeleteStarted(error)) return 'unconfirmed';
  return isRefusedByName(error) ? 'kept' : 'unconfirmed';
}

/** How long the read may take; no SDK client here sets a request timeout. */
export const REPLACED_SURVIVOR_PROBE_TIMEOUT_MS = 30_000;

export type ReplacedSurvivorVerdict =
  | 'exists'
  | 'gone'
  | 'unreadable'
  | 'unknown'
  | 'interrupted'
  /**
   * go-to-k/cdkd#8076: AWS answers a read of a parent-slot record, but which
   * value the parent's slot holds could not be read (a missing permission,
   * a read that kept failing). Never re-adopted: the slot may hold the
   * replacement's value, which the new record's delete then empties.
   */
  | 'slot-unread'
  /**
   * go-to-k/cdkd#6393: AWS reports a resource under the old physical id, but
   * an AWS-minted identity the old record carries differs from it: another
   * resource took the name after the stack's was deleted. Never re-adopted.
   */
  | 'foreign'
  /**
   * go-to-k/cdkd#6621, {@link SURVIVOR_LIVE_READ_TYPES}: what else proves a
   * holder not the stack's: not this account's, in another region than the
   * stack's, a generation other than the journaled one where only a
   * re-create changes it, or absent when the rollback started.
   */
  | 'foreign-account'
  | 'foreign-region'
  | 'foreign-recreated'
  | 'foreign-appeared'
  /**
   * go-to-k/cdkd#6621: this account's resource under the old id, but its
   * generation differs from the journaled one where a configuration write
   * moves it too (an S3 bucket outside us-east-1): modified or re-created,
   * undecidable. Never re-adopted.
   */
  | 'modified'
  /**
   * go-to-k/cdkd#6621: who holds the id could not be read (no
   * `s3:ListAllMyBuckets`, a throttle). `exists-unverified`: AWS reports it,
   * so it re-adopts as `'exists'` with a warning; `owner-unverified`: the
   * existence read did not answer either, so it is refused.
   */
  | 'exists-unverified'
  | 'owner-unverified'
  /**
   * go-to-k/cdkd#6655 (D5): AWS reports a resource under the old id, and
   * nothing can prove it the one cdkd created: the type records no
   * AWS-minted id, the old record holds none, or the type's provider has no
   * read for it ({@link unverifiedIdentityCause}). Re-adopted as `'exists'`,
   * with a warning naming the `cdkd state orphan` way out.
   */
  | 'identity-unverified'
  /**
   * go-to-k/cdkd#6655 (D5): AWS reports a resource under the old id and the
   * old record carries an identity id, but it could not be compared:
   * `identity-uncompared` when that holds on every run (a redacted recorded
   * value, a read that cannot name the resource), `identity-unread` when the
   * identity read failed (a re-run reads it again). Both take the `'unknown'`
   * rule (go-to-k/cdkd#6399), with their own wording.
   */
  | 'identity-uncompared'
  | 'identity-unread'
  /**
   * go-to-k/cdkd#6621: refused, never re-adopted. `free-unreadable`: nothing
   * held the id when the rollback started and its state now cannot be read;
   * `vacated`: the probe's confirmation read found the id free after the
   * existence read reported it.
   */
  | 'free-unreadable'
  | 'vacated';

/** Every verdict naming a holder that is not the stack's resource. */
export function isForeignSurvivor(
  verdict: ReplacedSurvivorVerdict
): verdict is ForeignSurvivorVerdict {
  return verdict.startsWith('foreign');
}
export type ForeignSurvivorVerdict = Extract<ReplacedSurvivorVerdict, `foreign${string}`>;

/**
 * go-to-k/cdkd#6621: types whose old id is a global, AWS-unminted name, so
 * the rollback asks the provider's `replacedSurvivorIdentity` who holds it
 * rather than trusting existence, and the deploy journals the generation it
 * read when it deferred the delete (`oldResourceIdentity`). The value is the
 * region whose generation token only a re-create changes (measured for
 * #6621: an S3 bucket's CreationDate moves on configuration writes
 * elsewhere).
 */
export const SURVIVOR_LIVE_READ_TYPES: Readonly<Record<string, string>> = {
  'AWS::S3::Bucket': 'us-east-1',
};

/** The bound on the deploy's one generation read at a deferral. */
export const DEFERRAL_IDENTITY_TIMEOUT_MS = 10_000;

/**
 * go-to-k/cdkd#6621: the generation to journal beside a `'deferred'` old
 * resource, or `undefined` (a type outside {@link SURVIVOR_LIVE_READ_TYPES},
 * an unanswered or slow read). Never throws.
 */
export async function readDeferralIdentity(
  registry: Pick<ProviderRegistry, 'getProvider'>,
  oldType: string,
  physicalId: string,
  region: string
): Promise<string | undefined> {
  if (SURVIVOR_LIVE_READ_TYPES[oldType] === undefined) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const provider = registry.getProvider(oldType);
    if (typeof provider.replacedSurvivorIdentity !== 'function') return undefined;
    const read = await Promise.race([
      provider.replacedSurvivorIdentity(physicalId, oldType, { expectedRegion: region }),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), DEFERRAL_IDENTITY_TIMEOUT_MS);
      }),
    ]);
    return read?.kind === 'owned' ? read.identity : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * go-to-k/cdkd#8842: what a rollback records of a new copy it leaves live, so
 * a later run's delete can tell it from another owner's of the same name:
 * `verifiable: false` when a {@link SURVIVOR_LIVE_READ_TYPES} copy's
 * generation could not be read, and no later run may delete it by name.
 */
export async function keptCopyIdentity(
  ctx: Pick<RollbackExecutorContext, 'providerRegistry' | 'region'>,
  type: string,
  physicalId: string
): Promise<{ verifiable: boolean; recorded: { identity?: string } }> {
  const identity = await readDeferralIdentity(ctx.providerRegistry, type, physicalId, ctx.region);
  if (identity !== undefined) return { verifiable: true, recorded: { identity } };
  return { verifiable: SURVIVOR_LIVE_READ_TYPES[type] === undefined, recorded: {} };
}

/** The way out for a copy {@link keptCopyIdentity} could not verify. */
export const UNVERIFIED_COPY_REMEDY =
  'cdkd could not read which resource holds that name, so state does not track it: ' +
  'delete it manually once nothing uses it';

/** Key of a survivor in `RollbackExecutorContext.survivorIdentities`. */
export function survivorKey(oldType: string, physicalId: string): string {
  return JSON.stringify([oldType, physicalId]);
}

/**
 * go-to-k/cdkd#6621: read who holds each {@link SURVIVOR_LIVE_READ_TYPES}
 * survivor among `ops` BEFORE the replay applies any op, into
 * `ctx.survivorIdentities`: a revert running earlier (a bucket policy put
 * back) would move an S3 bucket's CreationDate outside us-east-1 first. A
 * later snapshot of the same id replaces an earlier one (each segment's
 * before its own replay). Never throws; a probe without a snapshot reads
 * live.
 */
export async function snapshotSurvivorIdentities(
  ctx: RollbackExecutorContext,
  ops: readonly CompletedOperation[]
): Promise<void> {
  const reads: Array<Promise<void>> = [];
  for (const op of ops) {
    if (op.oldResourceMaySurvive === undefined) continue;
    const oldType = resolveReplacementOldType(op);
    const physicalId = op.previousState?.physicalId;
    if (!oldType.ok || SURVIVOR_LIVE_READ_TYPES[oldType.oldType] === undefined) continue;
    if (typeof physicalId !== 'string' || physicalId === '') continue;
    const type = oldType.oldType;
    reads.push(
      liveSurvivorRead(ctx, type, physicalId).then((read) => {
        (ctx.survivorIdentities ??= new Map()).set(survivorKey(type, physicalId), read);
      })
    );
  }
  await Promise.all(reads);
}

/** {@link snapshotSurvivorIdentities} over every segment of a journal. */
export function snapshotSegmentSurvivors(
  ctx: RollbackExecutorContext,
  segments: ReadonlyArray<{ operations: readonly CompletedOperation[] }>
): Promise<void> {
  return snapshotSurvivorIdentities(
    ctx,
    segments.flatMap((segment) => segment.operations)
  );
}

async function liveSurvivorRead(
  ctx: Pick<RollbackExecutorContext, 'providerRegistry' | 'region'>,
  oldType: string,
  physicalId: string
): Promise<SurvivorIdentityRead> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const provider = ctx.providerRegistry.getProvider(oldType);
    if (typeof provider.replacedSurvivorIdentity !== 'function') return { kind: 'unknown' };
    return await Promise.race([
      provider.replacedSurvivorIdentity(physicalId, oldType, { expectedRegion: ctx.region }),
      new Promise<SurvivorIdentityRead>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'unknown' }), REPLACED_SURVIVOR_PROBE_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return { kind: 'unknown' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * go-to-k/cdkd#6393 / #6655: the recorded identity attribute per type, read
 * by {@link identityVerdict}. The table lives in a leaf
 * (`../recorded-identity-attributes.ts`), whose JSDoc says, per type, why its
 * recorded value equals the `resourceIdentity` token: the provider deletes
 * and the deploy's attribute heal read it too.
 */
export { SURVIVOR_IDENTITY_ATTRIBUTES };

/** How often a running read checks for an interrupted rollback. */
const INTERRUPT_POLL_MS = 250;

/**
 * Read AWS for the replacement's old resource: `prev.physicalId` of `oldType`,
 * routed by the old record's `provisionedBy`. Never throws. An interrupted
 * rollback (`isInterrupted`) sends no read, and stops waiting for one: both
 * answer `'interrupted'`, which refuses the op with the journal kept.
 */
export async function probeReplacedSurvivor(
  s: Pick<ReplayOpScope, 'op' | 'ctx' | 'secrets' | 'isInterrupted'>,
  oldType: string,
  timeoutMs: number = REPLACED_SURVIVOR_PROBE_TIMEOUT_MS
): Promise<ReplacedSurvivorVerdict> {
  if (s.isInterrupted?.() === true) return 'interrupted';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  // go-to-k/cdkd#7269: ends the reads' throttle retry once this stops waiting.
  const done = new AbortController();
  const stopped = new Promise<'unknown' | 'interrupted'>((resolve) => {
    timer = setTimeout(() => resolve('unknown'), timeoutMs);
    if (s.isInterrupted !== undefined) {
      const interrupted = s.isInterrupted;
      poll = setInterval(() => {
        if (interrupted()) resolve('interrupted');
      }, INTERRUPT_POLL_MS);
    }
  });
  try {
    return await Promise.race([readSurvivor(s, oldType, done.signal), stopped]);
  } finally {
    done.abort();
    clearTimeout(timer);
    clearInterval(poll);
  }
}

async function readSurvivor(
  s: Pick<ReplayOpScope, 'op' | 'ctx' | 'secrets'>,
  oldType: string,
  signal: AbortSignal
): Promise<ReplacedSurvivorVerdict> {
  const prev = s.op.previousState;
  const physicalId = prev?.physicalId;
  if (typeof physicalId !== 'string' || physicalId === '') return 'unknown';
  const existence = await readExistence(s, physicalId, oldType, signal);
  if (existence === 'gone' || existence === 'slot-unread') return existence;
  if (SURVIVOR_LIVE_READ_TYPES[oldType] !== undefined) {
    return holderVerdict(s, physicalId, oldType, existence);
  }
  return existence === 'exists' ? identityVerdict(s, physicalId, oldType, signal) : existence;
}

async function readExistence(
  s: Pick<ReplayOpScope, 'op' | 'ctx' | 'secrets'>,
  physicalId: string,
  oldType: string,
  signal: AbortSignal
): Promise<'exists' | 'gone' | 'unreadable' | 'unknown' | 'slot-unread'> {
  const prev = s.op.previousState;
  try {
    const { provider } = s.ctx.providerRegistry.getProviderFor({
      resourceType: oldType,
      provisionedBy: prev?.provisionedBy,
    });
    if (typeof provider.readCurrentState !== 'function') return 'unreadable';
    // go-to-k/cdkd#7269: a throttle is re-asked, never `'unknown'` at once.
    const read = await withReplayDeletePrinting(s, () =>
      withGuardReadRetry(
        () => provider.readCurrentState!(physicalId, s.op.logicalId, oldType, prev?.properties),
        oldType,
        { signal }
      )
    );
    if (read === RESOURCE_NOT_FOUND) return 'gone';
    // `undefined` is the contract's "not implemented" for this type.
    if (read === undefined) return 'unreadable';
    if (typeof read !== 'object' || read === null || Array.isArray(read)) return 'unknown';
    if (Object.keys(read).length === 0) return 'unreadable';
    if (typeof provider.parentSlotMoved !== 'function') return 'exists';
    // go-to-k/cdkd#8076: a parent-slot record AWS still answers a read of,
    // while the slot holds another value (the replacement's new one): taking
    // it back would leave the slot on that value, so it is re-created, which
    // puts its value back. A slot that cannot be read refuses: the deferred
    // arm re-adopts on `'unknown'`, which is this bug.
    const parentSlotMoved = provider.parentSlotMoved.bind(provider);
    try {
      const moved = await withReplayDeletePrinting(s, () =>
        withGuardReadRetry(() => parentSlotMoved(physicalId, s.op.logicalId, oldType), oldType, {
          signal,
        })
      );
      return moved ? 'gone' : 'exists';
    } catch {
      return 'slot-unread';
    }
  } catch {
    return 'unknown';
  }
}

/**
 * go-to-k/cdkd#6621: a {@link SURVIVOR_LIVE_READ_TYPES} survivor, judged by
 * who holds its id: the read `snapshotSurvivorIdentities` took before the
 * replay applied any op, else a live one. What the holder read PROVES comes
 * before the existence read, which a transient failure (or another
 * account's 403) leaves unanswered: a holder not the stack's, one absent
 * when the rollback started, or this account's bucket under another
 * generation than the journaled one is refused whatever existence says.
 * Then the existence read decides. A holder that could not be read (no
 * `s3:ListAllMyBuckets`, a throttle) refuses unless existence answers, and
 * then re-adopts with a warning (`'exists-unverified'`). None journaled (an
 * older binary's journal, an unanswered read at the deferral) keeps the
 * re-adopt, as the IAM arm does for a record without its RoleId. In the
 * region whose generation only a re-create moves, an equal snapshot is
 * confirmed by a second read at the probe (a re-create in between);
 * elsewhere the rollback's own writes move it, so the snapshot decides.
 */
async function holderVerdict(
  s: Pick<ReplayOpScope, 'op' | 'ctx' | 'secrets'>,
  physicalId: string,
  oldType: string,
  existence: 'exists' | 'unreadable' | 'unknown'
): Promise<ReplacedSurvivorVerdict> {
  const live = () =>
    withReplayDeletePrinting(s, () => liveSurvivorRead(s.ctx, oldType, physicalId));
  const snapshot = s.ctx.survivorIdentities?.get(survivorKey(oldType, physicalId));
  const verdict = judgeHolder(s, oldType, existence, snapshot ?? (await live()), snapshot);
  // A confirmation read at the probe, in every region, before any verdict the
  // deferred arm may re-adopt on (`'unknown'` / `'unreadable'` too, while
  // state lists the old bucket): the holder may have changed since the
  // snapshot, and another account's 403 leaves existence unanswered. Who
  // holds it (account, region) and whether anything does are compared
  // everywhere; the generation only where the stack's own writes leave it
  // alone, and only for a verdict that read existence.
  if (
    snapshot === undefined ||
    (verdict !== 'exists' && verdict !== 'unknown' && verdict !== 'unreadable')
  ) {
    return verdict;
  }
  const now = await live();
  if (now.kind === 'foreign') return foreignHolder(now);
  // The name went free since the snapshot: re-adopting would delete the new
  // bucket for nothing.
  if (now.kind === 'gone') return 'vacated';
  if (verdict !== 'exists') return verdict;
  const journaled = s.op.oldResourceIdentity;
  const stable = journaled?.split('|')[0] === SURVIVOR_LIVE_READ_TYPES[oldType];
  if (stable && now.kind === 'owned' && now.identity !== undefined && now.identity !== journaled) {
    return 'foreign-recreated';
  }
  return 'exists';
}

function foreignHolder(read: { seen: 'other-account' | 'other-region' }): ReplacedSurvivorVerdict {
  return read.seen === 'other-account' ? 'foreign-account' : 'foreign-region';
}

function judgeHolder(
  s: Pick<ReplayOpScope, 'op'>,
  oldType: string,
  existence: 'exists' | 'unreadable' | 'unknown',
  read: SurvivorIdentityRead,
  snapshot: SurvivorIdentityRead | undefined
): ReplacedSurvivorVerdict {
  if (read.kind === 'foreign') return foreignHolder(read);
  // A live read finding it gone saw it go between the two reads.
  if (read.kind === 'gone') {
    // Absent at the snapshot and reported now: someone created it since.
    // Absent at the snapshot and unreadable now: nothing proves either, and
    // re-adopting what may be another owner's deletes the new bucket.
    if (snapshot !== undefined)
      return existence === 'exists' ? 'foreign-appeared' : 'free-unreadable';
    return existence === 'exists' ? 'gone' : existence;
  }
  if (read.kind === 'unknown')
    return existence === 'exists' ? 'exists-unverified' : 'owner-unverified';
  const journaled = s.op.oldResourceIdentity;
  if (journaled !== undefined && read.identity !== undefined && read.identity !== journaled) {
    return journaled.split('|')[0] === SURVIVOR_LIVE_READ_TYPES[oldType]
      ? 'foreign-recreated'
      : 'modified';
  }
  if (existence !== 'exists') return existence;
  if (journaled === undefined) return 'exists';
  return read.identity === undefined ? 'unknown' : 'exists';
}

/**
 * go-to-k/cdkd#6393 / #6655 (D5): the live resource under the old physical
 * id, judged against the identity the old record carries: `'foreign'` only
 * when both are known and differ, `'gone'` when the identity read finds
 * nothing (it went between the two reads). What cannot prove identity at
 * all (no table entry, nothing recorded, no `resourceIdentity`) answers
 * `'identity-unverified'`, which re-adopts with a warning. A recorded value
 * that is no id (masked, a secret reference) and a read that cannot name the
 * resource answer `'identity-uncompared'`, a read that fails
 * `'identity-unread'`: an id was recorded, so the proof exists and could not
 * be made.
 *
 * Read through the TYPE's provider, not the record's route: a Cloud Control
 * record's provider has no `resourceIdentity`, and the token is the type's.
 */
async function identityVerdict(
  s: Pick<ReplayOpScope, 'op' | 'ctx' | 'secrets'>,
  physicalId: string,
  oldType: string,
  signal: AbortSignal
): Promise<
  'exists' | 'gone' | 'foreign' | 'identity-unverified' | 'identity-uncompared' | 'identity-unread'
> {
  // go-to-k/cdkd#7378: the id the existence read found IS the identity.
  if (physicalIdIsIdentity(oldType, physicalId, s.op.previousState?.provisionedBy)) return 'exists';
  const held = recordedIdentityValue(oldType, s.op.previousState?.attributes);
  if (held.kind === 'no-attribute' || held.kind === 'not-recorded') return 'identity-unverified';
  // A masked or secret-reference value is no id (`recordedIdentityId`, the
  // delete's own reading of the record).
  const recorded = recordedIdentityId(oldType, {
    recordedAttributes: s.op.previousState?.attributes,
  })?.value;
  if (recorded === undefined) return 'identity-uncompared';
  try {
    const provider = s.ctx.providerRegistry.getProvider(oldType);
    if (typeof provider.resourceIdentity !== 'function') return 'identity-unverified';
    // go-to-k/cdkd#7269: a throttle is re-asked, never `'identity-unread'` at once.
    const live = await withReplayDeletePrinting(s, () =>
      withGuardReadRetry(
        () => provider.resourceIdentity!(physicalId, oldType, { expectedRegion: s.ctx.region }),
        oldType,
        { signal }
      )
    );
    if (live === RESOURCE_NOT_FOUND) return 'gone';
    // `undefined`: the read could not name the resource (the contract's answer).
    if (typeof live !== 'string' || live === '') return 'identity-uncompared';
    return live === recorded ? 'exists' : 'foreign';
  } catch {
    return 'identity-unread';
  }
}

/** Whether the old record carries the type's identity attribute at all. */
function recordedIdentityValue(
  oldType: string,
  attributes: Readonly<Record<string, unknown>> | null | undefined
): { kind: 'no-attribute' | 'not-recorded' } | { kind: 'held'; key: string } {
  if (!Object.hasOwn(SURVIVOR_IDENTITY_ATTRIBUTES, oldType)) return { kind: 'no-attribute' };
  const key = SURVIVOR_IDENTITY_ATTRIBUTES[oldType]!;
  // A journal can carry `attributes: null`; this runs outside the read's try.
  const value =
    typeof attributes === 'object' && attributes !== null && Object.hasOwn(attributes, key)
      ? attributes[key]
      : undefined;
  // Empty is nothing recorded, as `isUsableIdentityValue` reads it; a masked
  // or otherwise unusable value is a recorded id that could not be compared.
  return value === undefined || value === null || value === ''
    ? { kind: 'not-recorded' }
    : { kind: 'held', key };
}

/**
 * go-to-k/cdkd#6655 (D5): why an `'identity-unverified'` survivor could not be
 * proven the stack's, for its warning: the type and attribute named, never a
 * value.
 */
export function unverifiedIdentityCause(
  oldType: string,
  attributes: Readonly<Record<string, unknown>> | null | undefined,
  /** The type as the line may print it (plain, else described). */
  shownType: string
): string {
  const held = recordedIdentityValue(oldType, attributes);
  if (held.kind === 'no-attribute') {
    return `cdkd records no AWS-assigned id for ${shownType} to compare`;
  }
  const key = SURVIVOR_IDENTITY_ATTRIBUTES[oldType]!;
  return held.kind === 'not-recorded'
    ? `its state record holds no ${key}: it was written before cdkd recorded one`
    : `cdkd has no read of the ${key} for ${shownType}`;
}
