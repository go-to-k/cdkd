/** Only RESOURCE_NOT_FOUND proves gone: some providers answer {} without reading AWS. */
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
 * A delete that already started stripping the resource is 'unconfirmed': never re-adopt what
 * survives.
 */
export function replacedDeleteFailureVerdict(error: unknown): 'kept' | 'unconfirmed' {
  if (isDeleteStarted(error)) return 'unconfirmed';
  return isRefusedByName(error) ? 'kept' : 'unconfirmed';
}

export const REPLACED_SURVIVOR_PROBE_TIMEOUT_MS = 30_000;

export type ReplacedSurvivorVerdict =
  | 'exists'
  | 'gone'
  | 'unreadable'
  | 'unknown'
  | 'interrupted'
  | 'slot-unread'
  | 'foreign'
  | 'foreign-account'
  | 'foreign-region'
  | 'foreign-recreated'
  | 'foreign-appeared'
  | 'modified'
  | 'exists-unverified'
  | 'owner-unverified'
  | 'identity-unverified'
  | 'identity-uncompared'
  | 'identity-unread'
  | 'free-unreadable'
  | 'vacated';

export function isForeignSurvivor(
  verdict: ReplacedSurvivorVerdict
): verdict is ForeignSurvivorVerdict {
  return verdict.startsWith('foreign');
}
export type ForeignSurvivorVerdict = Extract<ReplacedSurvivorVerdict, `foreign${string}`>;

/**
 * us-east-1 is the only region where a bucket's CreationDate changes solely on re-create;
 * elsewhere config writes move it.
 */
export const SURVIVOR_LIVE_READ_TYPES: Readonly<Record<string, string>> = {
  'AWS::S3::Bucket': 'us-east-1',
};

export const DEFERRAL_IDENTITY_TIMEOUT_MS = 10_000;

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
 * Never record a copy that is not `verifiable`: a later delete by name could hit another owner's
 * copy.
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

export const UNVERIFIED_COPY_REMEDY =
  'cdkd could not read which resource holds that name, so state does not track it: ' +
  'delete it manually once nothing uses it';

export function survivorKey(oldType: string, physicalId: string): string {
  return JSON.stringify([oldType, physicalId]);
}

/**
 * Must run before any op is applied: a revert (e.g. bucket policy) moves an S3 CreationDate
 * outside us-east-1.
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

export { SURVIVOR_IDENTITY_ATTRIBUTES };

const INTERRUPT_POLL_MS = 250;

export async function probeReplacedSurvivor(
  s: Pick<ReplayOpScope, 'op' | 'ctx' | 'secrets' | 'isInterrupted'>,
  oldType: string,
  timeoutMs: number = REPLACED_SURVIVOR_PROBE_TIMEOUT_MS
): Promise<ReplacedSurvivorVerdict> {
  if (s.isInterrupted?.() === true) return 'interrupted';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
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

const WHOLE_SURVIVOR_VERDICTS: ReadonlySet<ReplacedSurvivorVerdict> = new Set([
  'exists',
  'identity-unverified',
  'identity-uncompared',
  'identity-unread',
]);

/** True only when AWS answers every one of these ops' old copies; an unanswered read is false. */
export async function oldCopiesExist(
  s: Pick<ReplayOpScope, 'ctx' | 'secrets' | 'isInterrupted'>,
  ops: readonly CompletedOperation[]
): Promise<boolean> {
  const verdicts = await Promise.all(
    ops.map(async (op) => {
      const oldType = resolveReplacementOldType(op);
      return oldType.ok ? await probeReplacedSurvivor({ ...s, op }, oldType.oldType) : 'unknown';
    })
  );
  return verdicts.every((verdict) => WHOLE_SURVIVOR_VERDICTS.has(verdict));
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
    const read = await withReplayDeletePrinting(s, () =>
      withGuardReadRetry(
        () => provider.readCurrentState!(physicalId, s.op.logicalId, oldType, prev?.properties),
        oldType,
        { signal }
      )
    );
    if (read === RESOURCE_NOT_FOUND) return 'gone';
    if (read === undefined) return 'unreadable';
    if (typeof read !== 'object' || read === null || Array.isArray(read)) return 'unknown';
    if (Object.keys(read).length === 0) return 'unreadable';
    if (typeof provider.parentSlotMoved !== 'function') return 'exists';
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
  // Re-read before any verdict that may re-adopt: the holder may have changed since the snapshot.
  if (
    snapshot === undefined ||
    (verdict !== 'exists' && verdict !== 'unknown' && verdict !== 'unreadable')
  ) {
    return verdict;
  }
  const now = await live();
  if (now.kind === 'foreign') return foreignHolder(now);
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
  if (read.kind === 'gone') {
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

/** Use the type's provider, not the record's route: Cloud Control's has no resourceIdentity. */
async function identityVerdict(
  s: Pick<ReplayOpScope, 'op' | 'ctx' | 'secrets'>,
  physicalId: string,
  oldType: string,
  signal: AbortSignal
): Promise<
  'exists' | 'gone' | 'foreign' | 'identity-unverified' | 'identity-uncompared' | 'identity-unread'
> {
  if (physicalIdIsIdentity(oldType, physicalId, s.op.previousState?.provisionedBy)) return 'exists';
  const held = recordedIdentityValue(oldType, s.op.previousState?.attributes);
  if (held.kind === 'no-attribute' || held.kind === 'not-recorded') return 'identity-unverified';
  const recorded = recordedIdentityId(oldType, {
    recordedAttributes: s.op.previousState?.attributes,
  })?.value;
  if (recorded === undefined) return 'identity-uncompared';
  try {
    const provider = s.ctx.providerRegistry.getProvider(oldType);
    if (typeof provider.resourceIdentity !== 'function') return 'identity-unverified';
    const live = await withReplayDeletePrinting(s, () =>
      withGuardReadRetry(
        () => provider.resourceIdentity!(physicalId, oldType, { expectedRegion: s.ctx.region }),
        oldType,
        { signal }
      )
    );
    if (live === RESOURCE_NOT_FOUND) return 'gone';
    if (typeof live !== 'string' || live === '') return 'identity-uncompared';
    return live === recorded ? 'exists' : 'foreign';
  } catch {
    return 'identity-unread';
  }
}

function recordedIdentityValue(
  oldType: string,
  attributes: Readonly<Record<string, unknown>> | null | undefined
): { kind: 'no-attribute' | 'not-recorded' } | { kind: 'held'; key: string } {
  if (!Object.hasOwn(SURVIVOR_IDENTITY_ATTRIBUTES, oldType)) return { kind: 'no-attribute' };
  const key = SURVIVOR_IDENTITY_ATTRIBUTES[oldType]!;
  // A journal can carry `attributes: null`, and this runs outside the read's try.
  const value =
    typeof attributes === 'object' && attributes !== null && Object.hasOwn(attributes, key)
      ? attributes[key]
      : undefined;
  return value === undefined || value === null || value === ''
    ? { kind: 'not-recorded' }
    : { kind: 'held', key };
}

export function unverifiedIdentityCause(
  oldType: string,
  attributes: Readonly<Record<string, unknown>> | null | undefined,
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
