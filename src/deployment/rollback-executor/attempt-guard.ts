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
import { unsettledMoving } from '../unsettled-moving.js';
import {
  unsettledItemsOf,
  unsettledItemsTopKey,
  unsettledPropertiesOf,
  unsettledReplacedKeysOf,
} from '../../state/unsettled-properties.js';
import { shownLogicalId } from './messages.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource/read-state.js';
import { CloudControlProvider } from '../../provisioning/cloud-control-provider.js';

export const ROLLBACK_NEWER_ATTEMPT_HELD = 'ROLLBACK_NEWER_ATTEMPT_HELD';

/**
 * `update` and `delete` send to the target, `create` re-makes it under the id its record names;
 * `move` takes its record off the target's copy.
 */
export type AdmitKind = 'update' | 'delete' | 'create' | 'move';

export interface AdmitTarget {
  logicalId: string;
  physicalId: string | undefined;
  resourceType: string;
  kind: AdmitKind;
  /** The bags an IAM policy write names its principals in, both sides of an update. */
  properties?: readonly (Record<string, unknown> | undefined)[];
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

/** IAM writes that change a principal's copy: the policy type, then its principal keys. */
const PRINCIPALS: Readonly<Record<string, readonly (readonly [key: string, type: string])[]>> = {
  'AWS::IAM::Policy': [
    ['Roles', 'AWS::IAM::Role'],
    ['Users', 'AWS::IAM::User'],
    ['Groups', 'AWS::IAM::Group'],
  ],
  'AWS::IAM::ManagedPolicy': [
    ['Roles', 'AWS::IAM::Role'],
    ['Users', 'AWS::IAM::User'],
    ['Groups', 'AWS::IAM::Group'],
  ],
  'AWS::IAM::RolePolicy': [['RoleName', 'AWS::IAM::Role']],
  'AWS::IAM::UserPolicy': [['UserName', 'AWS::IAM::User']],
  'AWS::IAM::GroupPolicy': [['GroupName', 'AWS::IAM::Group']],
  'AWS::IAM::UserToGroupAddition': [
    ['GroupName', 'AWS::IAM::Group'],
    ['Users', 'AWS::IAM::User'],
  ],
  'AWS::EC2::SecurityGroupIngress': [['GroupId', 'AWS::EC2::SecurityGroup']],
  'AWS::EC2::SecurityGroupEgress': [['GroupId', 'AWS::EC2::SecurityGroup']],
};

/** A principal's copy: a type holds no `|`, so the pair is injective. */
const principalKey = (type: string, name: string): string => [type, name].join('|');

/** The principals' copies a write to an IAM policy changes: `type|name`, `type|*` for a name it cannot see. */
function principalCopies(target: AdmitTarget): Set<string> {
  const out = new Set<string>();
  // Its delete detaches it from every principal, recorded or attached since.
  const everyone = target.kind === 'delete' && target.resourceType === 'AWS::IAM::ManagedPolicy';
  for (const [key, type] of PRINCIPALS[target.resourceType] ?? []) {
    if (everyone) out.add(principalKey(type, '*'));
    for (const bag of target.properties ?? []) {
      const named = bag?.[key];
      for (const name of Array.isArray(named) ? named : [named]) {
        if (name === undefined || name === '') continue;
        out.add(
          typeof name === 'string' && !mentionsMask(name)
            ? principalKey(type, name.toLowerCase())
            : principalKey(type, '*')
        );
      }
    }
  }
  return out;
}

/** Whether a write to `target` may change what `entry`'s copy holds or reads. */
function matches(
  entry: LeftAttempt,
  target: AdmitTarget,
  records: Readonly<Record<string, ResourceState>>
): boolean {
  // A copy is its type and id; the record under the entry's logical id names it under any spelling.
  if (target.resourceType === entry.resourceType) {
    if (target.logicalId === entry.logicalId) return true;
    if (target.physicalId !== undefined && target.physicalId === entry.physicalId) return true;
  }
  const principals = principalCopies(target);
  if (
    principals.has(principalKey(entry.resourceType, entry.physicalId.toLowerCase())) ||
    principals.has(principalKey(entry.resourceType, '*'))
  ) {
    return true;
  }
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
 * masked or dynamic-reference key, an unsettled key whose read hides or misses what was sent, a key
 * AWS is still changing, a key the record lacks under a read that may leave it out, and a refused,
 * failed or partial read prove nothing.
 */
type HeldVerdict = 'held' | 'gone' | 'differs' | 'uncomparable' | 'unreadable' | 'moving';

async function recordHeldOn(
  entry: LeftAttempt,
  record: ResourceState,
  registry: Pick<ProviderRegistry, 'getProviderFor'>
): Promise<HeldVerdict> {
  const recorded = record.properties ?? {};
  if (entry.keys === '*' || entry.keys.length === 0) return 'uncomparable';
  const keys = entry.keys;
  if (
    keys.some(
      (key) =>
        mentionsMask(recorded[key]) || mentionsDynamicReference(JSON.stringify(recorded[key]) ?? '')
    )
  ) {
    return 'uncomparable';
  }
  // A failed update marks every key it sends unsettled: hold only where the deploy's own settle
  // would not trust a read either.
  const unsettledProperties = unsettledPropertiesOf(record);
  const unsettled = new Set(keys.filter((key) => unsettledProperties.has(key)));
  // The tags an attempt added are compared as any other: AWS's tags must be the record's.
  const itemKeys = new Set(
    [...unsettledItemsOf(record).keys()].filter((path) => path !== 'Tags').map(unsettledItemsTopKey)
  );
  const replaced = unsettledReplacedKeysOf(record);
  if ([...unsettled].some((key) => itemKeys.has(key) || replaced.has(key))) return 'uncomparable';
  try {
    const routed = routedProvider(record, registry);
    if (routed === undefined) return 'unreadable';
    if (unsettled.size > 0 && routed.unsettledReadHides !== undefined) return 'uncomparable';
    // Only a Cloud Control model names every key AWS holds: an SDK read may leave out one the record lacks.
    const complete = routed instanceof CloudControlProvider;
    if (!complete && keys.some((key) => !Object.hasOwn(recorded, key))) return 'uncomparable';
    const { provider, gone } = notingGone(routed);
    const identity = {
      provider,
      logicalId: entry.logicalId,
      physicalId: record.physicalId,
      resourceType: record.resourceType,
      recordedProperties: recorded,
    };
    if ((await unsettledMoving(identity, unsettled)).size > 0) return 'moving';
    const live = await readLive({ ...identity, ccBaseline: ccBaselineOf(record) }, new Set(keys));
    // Only the provider's typed not-found: a refused or throttled read throws.
    if (live === 'unreadable' && gone()) return 'gone';
    if (live === 'unreadable' || live === undefined) return 'unreadable';
    const cmp = await sentValueComparator(
      provider,
      record.resourceType,
      record.physicalId,
      recorded
    );
    const sent = sentDesiredOf(cmp, recorded);
    // A read never shows a write-only or ignored key: its absence proves nothing.
    const unread = (key: string): boolean =>
      cmp.ignorePaths.some(
        (path) => path === key || (/^[.[]/.test(path.slice(key.length)) && path.startsWith(key))
      ) || cmp.writeOnlyPaths.some((path) => path[0] === key);
    if (keys.some((key) => !Object.hasOwn(recorded, key) && unread(key))) return 'uncomparable';
    const held = keys.every((key) =>
      // A key the record lacks, as one a failed deploy adds: held only where AWS shows none.
      !Object.hasOwn(recorded, key)
        ? MERGE_SEMANTICS_KEYS.has(key)
          ? tagsHeld(withoutAwsTags(live[key]), undefined)
          : live[key] === undefined
        : Object.hasOwn(live, key) &&
          !sentValueUnheld(cmp, key, recorded, sent, live, record.physicalId) &&
          // AWS's own tags aside, every tag AWS holds must be one the record names.
          (!MERGE_SEMANTICS_KEYS.has(key) || tagsHeld(withoutAwsTags(live[key]), recorded[key]))
    );
    return held ? 'held' : 'differs';
  } catch {
    return 'unreadable';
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
  orphanable: boolean,
  why: string
): CdkdError {
  const what =
    target.physicalId === entry.physicalId
      ? safeMsg`${shownLogicalId(entry.logicalId)}, whose copy may still hold part of a newer deploy's failed update`
      : safeMsg`${shownLogicalId(target.logicalId)}, which touches ${shownLogicalId(entry.logicalId)} while that may still hold part of a newer deploy's failed update`;
  return markNonRetryable(
    new CdkdError(
      `The rollback did not change ${what}: ${why}. ` +
        (nestedChild
          ? 'Re-deploy the top-level stack to converge it; its success sets the journal aside.'
          : orphanable
            ? safeMsg`Run ${proseQuoted(cdkdRemedy('cdkd deploy', stackName), '`')} to converge the stack, ` +
              safeMsg`or, while the rollback journal names it, ${proseQuoted(cdkdRemedy('cdkd rollback', stackName, '--orphan', target.logicalId), '`')} to leave it as it is.`
            : safeMsg`Run ${proseQuoted(cdkdRemedy('cdkd deploy', stackName), '`')} to converge the stack.`),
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
  /** Logical ids whose write `--orphan` does not leave out: their holds name only the deploy. */
  unorphanable?: ReadonlySet<string>;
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
      const hold = (why: string) =>
        holdError(
          entry,
          target,
          args.stackName,
          args.nestedChild,
          args.unorphanable?.has(target.logicalId) !== true,
          why
        );
      if (args.pending.has(entry.logicalId)) {
        throw hold('a Cloud Control request for it may still be in progress');
      }
      const verdict = await recordHeldOn(entry, record, args.registry);
      if (verdict === 'uncomparable') {
        throw hold(
          'its record names a value no read of AWS can compare (a secret, a dynamic reference, a value cdkd has not confirmed, or keys the attempt sent that cdkd did not record), so only a deploy that writes it, or leaving this write out, clears this'
        );
      }
      if (verdict === 'differs')
        throw hold('a read of AWS shows it holds something other than its record names');
      if (verdict === 'unreadable') throw hold('cdkd could not read it from AWS');
      if (verdict === 'moving') throw hold('AWS is still changing it');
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
