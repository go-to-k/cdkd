import { AsyncLocalStorage } from 'node:async_hooks';
import type { ResourceProvider } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import type { LeftAttempt } from '../../types/rollback-journal-left-attempts.js';
import type { ProviderRegistry } from '../../provisioning/provider-registry.js';
import { CdkdError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { markNonRetryable } from '../retryable-errors.js';
import { mentionsDynamicReference, mentionsMask } from '../secret-redaction/recorded-secrecy.js';
import { ccBaselineOf } from '../complete-live-read.js';
import {
  MERGE_SEMANTICS_KEYS,
  readLive,
  sentDesiredOf,
  sentValueComparator,
  sentValueUnheld,
  tagsHeld,
} from '../unsettled-convergence.js';
import { unsettledPropertiesOf } from '../../state/unsettled-properties.js';
import { shownLogicalId } from './messages.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource/read-state.js';

export const ROLLBACK_NEWER_ATTEMPT_HELD = 'ROLLBACK_NEWER_ATTEMPT_HELD';

/**
 * `update` and `delete` send to the target, `create` re-makes it under the id its record names;
 * `move` takes its record off the target's copy.
 */
export type AdmitKind = 'update' | 'delete' | 'create' | 'move';

export interface AdmitTarget {
  logicalId: string;
  physicalId: string | undefined;
  kind: AdmitKind;
}

/** `none`: no entry names the target; `admitted`: each one that did was dropped or retired. */
export type AdmitVerdict = 'none' | 'admitted';

export interface AttemptGuard {
  /** Throws a non-retryable hold unless the write may go: call it before the send. */
  admit(target: AdmitTarget): Promise<AdmitVerdict>;
  /** The entries not retired or dropped so far. */
  remaining(): LeftAttempt[];
}

const own = <T>(bag: Readonly<Record<string, T>>, id: string): T | undefined =>
  Object.hasOwn(bag, id) ? bag[id] : undefined;

/** Whether a write to `target` may change what `entry`'s copy holds or reads. */
function matches(
  entry: LeftAttempt,
  target: AdmitTarget,
  records: Readonly<Record<string, ResourceState>>
): boolean {
  // An entry left live names its copy in its record: a write under another id spelling still hits.
  if (target.logicalId === entry.logicalId) return true;
  if (target.physicalId !== undefined && target.physicalId === entry.physicalId) return true;
  // A move keeps the copy live: what a reader reads in AWS stays as it is.
  if (target.kind === 'move') return false;
  if (entry.reads === '*' || entry.reads.includes(target.logicalId)) return true;
  return (own(records, entry.logicalId)?.dependencies ?? []).includes(target.logicalId);
}

function routedProvider(
  record: ResourceState,
  registry: Pick<ProviderRegistry, 'getProviderFor'>
): ResourceProvider | undefined {
  const route = record.provisionedBy === 'cc-api' ? 'cc-api' : 'sdk';
  const routed = registry.getProviderFor({
    resourceType: record.resourceType,
    provisionedBy: record.provisionedBy,
    properties: record.properties,
    previousProperties: record.properties,
    quiet: true,
  });
  // A copy is read only through the route that made it.
  return routed.provisionedBy === route ? routed.provider : undefined;
}

/** `provider`, noting when a read of it answers that AWS holds no such resource. */
function notingGone(provider: ResourceProvider): {
  provider: ResourceProvider;
  gone: () => boolean;
} {
  let gone = false;
  const noted = Object.create(provider) as ResourceProvider;
  for (const method of ['readCurrentState', 'readUnsettled'] as const) {
    const read = provider[method] as ((...a: unknown[]) => Promise<unknown>) | undefined;
    if (read === undefined) continue;
    (noted as unknown as Record<string, unknown>)[method] = async (...a: unknown[]) => {
      const live = await read.apply(provider, a);
      if (live === RESOURCE_NOT_FOUND) gone = true;
      return live;
    };
  }
  return { provider: noted, gone: () => gone };
}

/**
 * Whether a read of AWS shows `record`'s copy holding what the record names on every key the
 * attempt may have sent, or the copy gone, which then holds nothing. An attempt of unknown keys, a
 * masked, dynamic-reference, unsettled or unrecorded key, a refused, failed or partial read proves
 * nothing.
 */
async function recordHeldOn(
  entry: LeftAttempt,
  record: ResourceState,
  registry: Pick<ProviderRegistry, 'getProviderFor'>
): Promise<boolean> {
  const recorded = record.properties ?? {};
  if (entry.keys === '*' || entry.keys.length === 0) return false;
  const keys = entry.keys;
  const unsettled = unsettledPropertiesOf(record);
  if (
    keys.some(
      (key) =>
        !Object.hasOwn(recorded, key) ||
        mentionsMask(recorded[key]) ||
        mentionsDynamicReference(JSON.stringify(recorded[key]) ?? '') ||
        unsettled.has(key)
    )
  ) {
    return false;
  }
  try {
    const routed = routedProvider(record, registry);
    if (routed === undefined) return false;
    const { provider, gone } = notingGone(routed);
    const live = await readLive(
      {
        provider,
        logicalId: entry.logicalId,
        physicalId: record.physicalId,
        resourceType: record.resourceType,
        recordedProperties: recorded,
        ccBaseline: ccBaselineOf(record),
      },
      new Set(keys)
    );
    if (live === 'unreadable' && gone()) return true;
    if (live === 'unreadable' || live === undefined) return false;
    const cmp = await sentValueComparator(
      provider,
      record.resourceType,
      record.physicalId,
      recorded
    );
    const sent = sentDesiredOf(cmp, recorded);
    return keys.every(
      (key) =>
        Object.hasOwn(live, key) &&
        !sentValueUnheld(cmp, key, recorded, sent, live, record.physicalId) &&
        // Tags compare as a subset; an attempt may have added one the record lacks.
        (!MERGE_SEMANTICS_KEYS.has(key) || tagsHeld(withoutAwsTags(live[key]), recorded[key]))
    );
  } catch {
    return false;
  }
}

/** `aws:` tags are AWS's own: no deploy sets them. */
function withoutAwsTags(tags: unknown): unknown {
  const own = (key: unknown): boolean => !(typeof key === 'string' && key.startsWith('aws:'));
  if (Array.isArray(tags)) return tags.filter((tag) => own((tag as { Key?: unknown } | null)?.Key));
  if (typeof tags === 'object' && tags !== null) {
    return Object.fromEntries(Object.entries(tags).filter(([key]) => own(key)));
  }
  return tags;
}

function holdError(
  entry: LeftAttempt,
  target: AdmitTarget,
  stackName: string,
  nestedChild: boolean,
  why: string
): CdkdError {
  const what =
    target.physicalId === entry.physicalId
      ? safeMsg`${shownLogicalId(entry.logicalId)}, whose copy may still hold part of a newer deploy's failed update`
      : safeMsg`${shownLogicalId(target.logicalId)}, which ${shownLogicalId(entry.logicalId)} reads while it may still hold part of a newer deploy's failed update`;
  return markNonRetryable(
    new CdkdError(
      `The rollback did not change ${what}: ${why}. ` +
        (nestedChild
          ? 'Re-deploy the top-level stack to converge it; its success sets the journal aside.'
          : safeMsg`Run ${proseQuoted(cdkdRemedy('cdkd deploy', stackName), '`')} to converge the stack, ` +
            safeMsg`or ${proseQuoted(cdkdRemedy('cdkd rollback', stackName, '--orphan', target.logicalId), '`')} to leave it as it is.`),
      ROLLBACK_NEWER_ATTEMPT_HELD
    )
  );
}

export const isAttemptHold = (error: unknown): boolean =>
  error instanceof CdkdError && error.code === ROLLBACK_NEWER_ATTEMPT_HELD;

/**
 * The replay's check before each write of one segment. Undefined when no entry is left: the
 * replay then reads and decides nothing more than without it.
 */
export function attemptGuard(args: {
  entries: readonly LeftAttempt[] | undefined;
  /** The run's records as the replay moves them. */
  records: Readonly<Record<string, ResourceState>>;
  registry: Pick<ProviderRegistry, 'getProviderFor'>;
  /** The logical ids a journaled Cloud Control request may still create: never retired. */
  pending: ReadonlySet<string>;
  /** Saves the entries left: it must land before the write a retirement lets go. */
  persist: (entries: LeftAttempt[]) => Promise<void>;
  stackName: string;
  nestedChild: boolean;
}): AttemptGuard | undefined {
  if ((args.entries ?? []).length === 0) return undefined;
  let entries = [...args.entries!];
  // State no longer names the copy the attempt went to: nothing the replay sends reaches it.
  const dead = (entry: LeftAttempt): boolean => {
    const record = own(args.records, entry.logicalId);
    return record?.physicalId !== entry.physicalId || record.resourceType !== entry.resourceType;
  };
  let queue: Promise<unknown> = Promise.resolve();
  const admitNow = async (target: AdmitTarget): Promise<AdmitVerdict> => {
    const hit = entries.filter((entry) => matches(entry, target, args.records));
    if (hit.length === 0) return 'none';
    for (const entry of hit) {
      const record = own(args.records, entry.logicalId);
      if (record === undefined || dead(entry)) {
        entries = entries.filter((e) => e !== entry);
        continue;
      }
      const hold = (why: string) => holdError(entry, target, args.stackName, args.nestedChild, why);
      if (args.pending.has(entry.logicalId)) {
        throw hold('a Cloud Control request for it may still be in progress');
      }
      if (!(await recordHeldOn(entry, record, args.registry))) {
        throw hold('a read of AWS did not show it holds what its record names');
      }
      const left = entries.filter((e) => e !== entry);
      try {
        await args.persist(left);
      } catch {
        throw hold('cdkd could not save that a read of AWS showed it holds what its record names');
      }
      entries = left;
    }
    return 'admitted';
  };
  return {
    admit: (target) => {
      // One at a time: each retirement is saved before the next decision reads the list.
      const next = queue.then(() => admitNow(target));
      queue = next.catch(() => undefined);
      return next;
    },
    remaining: () => entries.filter((entry) => !dead(entry)),
  };
}

const storage = new AsyncLocalStorage<{ guard: AttemptGuard | undefined }>();

/** Runs `fn` with `guard` as the replay's check, a nested child's replacing its parent's. */
export function withAttemptGuard<T>(guard: AttemptGuard | undefined, fn: () => T): T {
  return storage.run({ guard }, fn);
}

export function currentAttemptGuard(): AttemptGuard | undefined {
  return storage.getStore()?.guard;
}

/** Replaces the guard of the scope `withAttemptGuard` opened, for its next segment. */
export function setScopedAttemptGuard(guard: AttemptGuard | undefined): void {
  const store = storage.getStore();
  if (store !== undefined) store.guard = guard;
}
