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
  readLive,
  sentDesiredOf,
  sentValueComparator,
  sentValueUnheld,
} from '../unsettled-convergence.js';
import { unsettledMoving } from '../unsettled-moving.js';
import { withDeclaredShells, withoutForeignMembers, withSentMembers } from '../sent-members.js';
import { unsettledItemsTopKey } from '../../state/unsettled-properties.js';
import { deepEqual } from './plan/classify.js';
import { CloudControlProvider } from '../../provisioning/cloud-control-provider.js';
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
  resourceType: string;
  kind: AdmitKind;
  /** The bags an IAM policy write names its principals in, both sides of an update. */
  properties?: readonly (Record<string, unknown> | undefined)[];
}

/** `none`: no entry names the target; `admitted`: each one that did was dropped, retired, or could not be checked. */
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
 * Whether a read of AWS shows `record`'s copy holding what a newer attempt sent: `landed` where it
 * holds a sent value and not the record's on some key, `unlanded` where it holds none of them on
 * every key the attempt may have sent, `gone` where AWS holds no such copy. Anything a read cannot
 * prove either way (unknown keys or values, a secret, a dynamic reference, a key no read shows, a
 * key AWS is still changing, a refused or partial read) is `unprovable`: the replay sends as it
 * would without the guard.
 */
type AttemptVerdict =
  | { verdict: 'landed' | 'unlanded' | 'gone' }
  | { verdict: 'unprovable'; why: string };

const unprovable = (why: string): AttemptVerdict => ({ verdict: 'unprovable', why });

async function attemptLandedOn(
  entry: LeftAttempt,
  record: ResourceState,
  registry: Pick<ProviderRegistry, 'getProviderFor'>,
  pending: boolean
): Promise<AttemptVerdict> {
  const recorded = record.properties ?? {};
  const attempts = entry.sent ?? [];
  if (pending) return unprovable('a Cloud Control request of the newer deploy may still apply');
  if (entry.keys === '*' || attempts.length === 0) {
    return unprovable('cdkd does not know what the newer attempt sent');
  }
  const keys = entry.keys;
  // The keys where an attempt sent a value the record does not hold, neither side a secret or a
  // dynamic reference a read could be compared with.
  const tried = keys.filter(
    (key) =>
      !mentionsMask(recorded[key]) &&
      !mentionsDynamicReference(JSON.stringify(recorded[key]) ?? '') &&
      attempts.some(
        (sent) =>
          Object.hasOwn(sent, key) &&
          !deepEqual(sent[key], recorded[key]) &&
          !mentionsMask(sent[key]) &&
          !mentionsDynamicReference(JSON.stringify(sent[key]) ?? '')
      )
  );
  const untried = keys.some((key) => !tried.includes(key));
  if (tried.length === 0)
    return unprovable(
      'what the newer attempt sent there names a secret or nothing a read can show'
    );
  try {
    const routed = routedProvider(record, registry);
    if (routed === undefined) return unprovable('cdkd could not read it from AWS');
    const { provider, gone } = notingGone(routed);
    const names = new Set(tried);
    const hides = routed.unsettledReadHides?.bind(routed) ?? ((): boolean => false);
    const known = Object.fromEntries(
      Object.entries(
        withSentMembers(
          withDeclaredShells(recorded, undefined, attempts, names),
          attempts,
          names,
          hides
        )
      ).filter(([, value]) => value !== undefined)
    );
    const identity = {
      provider,
      logicalId: entry.logicalId,
      physicalId: record.physicalId,
      resourceType: record.resourceType,
      recordedProperties: known,
    };
    if ((await unsettledMoving(identity, names)).size > 0)
      return unprovable('AWS is still changing it');
    let live = await readLive({ ...identity, ccBaseline: ccBaselineOf(record) }, names);
    // Only the provider's typed not-found: a refused or throttled read throws.
    if (live === 'unreadable' && gone()) return { verdict: 'gone' };
    if (live === 'unreadable' || live === undefined)
      return unprovable('cdkd could not read it from AWS');
    let unsure: readonly string[] = [];
    if (routed.unsettledReadHides !== undefined) {
      const own = withoutForeignMembers({
        live,
        recorded: known,
        desired: undefined,
        sent: attempts,
        names,
        hides,
      });
      live = own.live;
      unsure = own.unsure;
    }
    if (Object.hasOwn(live, 'Tags')) live = { ...live, Tags: withoutAwsTags(live['Tags']) };
    const cmp = await sentValueComparator(
      provider,
      record.resourceType,
      record.physicalId,
      recorded
    );
    // A read never shows a write-only or ignored key: AWS's silence there proves nothing.
    const unread = (key: string): boolean =>
      cmp.ignorePaths.some(
        (path) => path === key || (/^[.[]/.test(path.slice(key.length)) && path.startsWith(key))
      ) || cmp.writeOnlyPaths.some((path) => path[0] === key);
    const recordedSent = sentDesiredOf(cmp, recorded);
    const holdsSent = (key: string, sent: Record<string, unknown>): boolean =>
      Object.hasOwn(live, key) &&
      !sentValueUnheld(cmp, key, sent, sentDesiredOf(cmp, sent), live, record.physicalId);
    // Only a Cloud Control model names every key AWS holds: an SDK read may leave one out.
    const complete = routed instanceof CloudControlProvider;
    const holdsRecord = (key: string): boolean =>
      Object.hasOwn(recorded, key)
        ? !sentValueUnheld(cmp, key, recorded, recordedSent, live, record.physicalId)
        : complete && !Object.hasOwn(live, key);
    // Whether `inner` holds no member `outer` lacks at `key` (both spelled as desired values).
    const within = (key: string, inner: Record<string, unknown>, outer: Record<string, unknown>) =>
      !sentValueUnheld(cmp, key, inner, sentDesiredOf(cmp, inner), outer, record.physicalId);
    const container = (value: unknown): boolean => value !== null && typeof value === 'object';
    const plain = (sent: Record<string, unknown>, key: string): boolean =>
      !mentionsMask(sent[key]) && !mentionsDynamicReference(JSON.stringify(sent[key]) ?? '');
    let proven = !untried && unsure.length === 0;
    for (const key of tried) {
      if (unread(key) || unsure.some((path) => unsettledItemsTopKey(path) === key)) {
        proven = false;
        continue;
      }
      const sents = attempts.filter(
        (sent) =>
          Object.hasOwn(sent, key) && !deepEqual(sent[key], recorded[key]) && plain(sent, key)
      );
      const onRecord = holdsRecord(key);
      // AWS may hold a default the record never named: that is no proof the attempt landed.
      if (Object.hasOwn(recorded, key)) {
        for (const sent of sents) {
          if (!holdsSent(key, sent)) continue;
          // AWS no longer holds the record's value, and holds a member the attempt changed or
          // nothing beyond what it sent. A member it only added may be AWS's default; a tag never is.
          const adds = !within(key, sent, recorded);
          if (!onRecord && (adds || within(key, live, sent))) return { verdict: 'landed' };
          if (key === 'Tags' && adds) return { verdict: 'landed' };
        }
      }
      // A retirement needs AWS to hold the record and nothing beyond it, from a read that shows
      // every member: an SDK read may be shaped by the record it is given.
      const whole =
        onRecord &&
        (!Object.hasOwn(live, key) || within(key, live, recorded)) &&
        (complete || !sents.some((sent) => container(sent[key])));
      if (!whole) proven = false;
    }
    return proven
      ? { verdict: 'unlanded' }
      : unprovable('a read of AWS cannot show what the newer attempt sent there');
  } catch {
    return unprovable('cdkd could not read it from AWS');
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
  /** Saves the entries left: it must land before the write a retirement lets go. */
  persist: (entries: LeftAttempt[]) => Promise<void>;
  stackName: string;
  nestedChild: boolean;
  /** Logical ids whose write `--orphan` does not leave out: their holds name only the deploy. */
  unorphanable?: ReadonlySet<string>;
  /** The logical ids a journaled Cloud Control request may still change: never retired. */
  pending?: ReadonlySet<string>;
  /** Told once per entry a read cannot check. */
  warn?: (message: string) => void;
}): AttemptGuard | undefined {
  if ((args.entries ?? []).length === 0) return undefined;
  let entries = [...args.entries!];
  // State no longer names the copy the attempt went to: nothing the replay sends reaches it.
  const dead = (entry: LeftAttempt): boolean => {
    const record = own(args.records, entry.logicalId);
    return record?.physicalId !== entry.physicalId || record.resourceType !== entry.resourceType;
  };
  let queue: Promise<unknown> = Promise.resolve();
  const warned = new Set<LeftAttempt>();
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
      const found = await attemptLandedOn(
        entry,
        record,
        args.registry,
        args.pending?.has(entry.logicalId) === true
      );
      if (found.verdict === 'landed') {
        throw hold("a read of AWS shows it holds what the newer deploy's failed update sent there");
      }
      if (found.verdict === 'unprovable') {
        // As without the guard: the write goes out, and the entry stays for the next one.
        if (!warned.has(entry)) {
          warned.add(entry);
          args.warn?.(
            safeMsg`Rollback: ${shownLogicalId(entry.logicalId)} (${entry.resourceType}) may still hold part of a newer deploy's failed update, which cdkd cannot check (${found.why}); the rollback goes on as it would without that check.`
          );
        }
        continue;
      }
      const left = entries.filter((e) => e !== entry);
      try {
        await args.persist(left);
      } catch {
        // The next decision reads AWS again.
        continue;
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
