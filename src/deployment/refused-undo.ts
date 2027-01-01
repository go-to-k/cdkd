import { isAccessDeniedError } from '../provisioning/name-lookup.js';
import { sgRuleKey } from '../provisioning/providers/ec2/sg-support.js';
import { neverReadPathsOf } from '../provisioning/never-read-paths.js';
import { runningOperationToken } from '../provisioning/running-operation-token.js';
import { sgCidrKey, sgProtocolKey } from '../provisioning/sg-rule-identity.js';
import type { ResourceProvider } from '../types/resource.js';
import { safeMsg } from '../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import { identityKeysOf, sharesIdentity } from './resent-updates.js';
import { throwIfDeadlineExpired } from './resource-deadline.js';
import { isThrottlingError } from './retryable-errors/marks.js';
import {
  isRetryableTransientError,
  retryClassificationText,
} from './retryable-errors/transient.js';
import { deepEqualJsonValue } from './secret-redaction/redact-path/json-equality.js';
import { readLive } from './unsettled-convergence.js';

type Bag = Record<string, unknown>;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * How AWS refused the request itself, so the same one would be refused again. Not a denial, which
 * says nothing about what AWS holds, nor a conflict that passes.
 */
function refusalOf(error: unknown): 'absent' | 'other' | undefined {
  // A read while the other operation runs shows the values from before it.
  if (isThrottlingError(error) || runningOperationToken(error) !== undefined) return undefined;
  let link = error as
    | { name?: unknown; $metadata?: { httpStatusCode?: unknown }; cause?: unknown }
    | null
    | undefined;
  for (let depth = 0; depth < 10 && typeof link === 'object' && link !== null; depth++) {
    const status = link.$metadata?.httpStatusCode;
    if (typeof status === 'number') {
      if (status === 401 || isAccessDeniedError(link) || status < 400 || status >= 500) {
        return undefined;
      }
      const name = String(link.name);
      if (status === 404 || /NotFound|NoSuch/.test(name)) return 'absent';
      const passing =
        (status === 409 && !/AlreadyExists|Duplicate/.test(name)) ||
        isRetryableTransientError(error, retryClassificationText(error));
      return passing ? undefined : 'other';
    }
    link = link.cause as typeof link;
  }
  return undefined;
}

const CHANGING_NAME =
  /InUse|InProgress|Pending|Conflict|Concurrent|Retry|Incorrect\w*State|Invalid\w*State/;
const CHANGING_TEXT =
  /\b(in progress|pending|concurrent|try again|retry)\b|\bcurrently \w+ing\b|\bbeing \w+(ing|ed)\b/i;

/** Whether AWS refused because a change of the resource may still be running. */
function saysChanging(error: unknown, physicalId: string): boolean {
  let link = error as
    | { name?: unknown; message?: unknown; $metadata?: unknown; cause?: unknown }
    | null
    | undefined;
  for (let depth = 0; depth < 10 && typeof link === 'object' && link !== null; depth++) {
    // Only AWS's own error: a wrapper names the resource, and a name may say anything.
    if (link.$metadata !== undefined) {
      return (
        CHANGING_NAME.test(String(link.name)) ||
        CHANGING_TEXT.test(String(link.message).replaceAll(physicalId, ''))
      );
    }
    link = link.cause as typeof link;
  }
  return true;
}

/** Whether AWS's entry says all that `entry` says; AWS may add members or spell a scalar as text. */
function saysAll(live: unknown, entry: unknown): boolean {
  if (Array.isArray(entry)) {
    return Array.isArray(live) && entry.every((item) => live.some((other) => saysAll(other, item)));
  }
  if (isBag(entry)) {
    return isBag(live) && Object.entries(entry).every(([key, value]) => saysAll(live[key], value));
  }
  return live === entry || (live != null && entry != null && String(live) === String(entry));
}

/**
 * `before` with the values AWS shows. A member it does not show stays, as a read may leave it out
 * (a password); one only AWS names belongs to someone else.
 */
function membersHeld(before: unknown, wanted: unknown, held: Bag): Bag {
  const out: Bag = isBag(before) ? { ...before } : {};
  for (const [name, value] of Object.entries(held)) {
    const inWanted = isBag(wanted) ? wanted[name] : undefined;
    if (out[name] === undefined && inWanted === undefined) continue;
    if (isBag(value)) out[name] = membersHeld(out[name], inWanted, value);
    else if (!Array.isArray(value)) out[name] = value;
  }
  return out;
}

const ruleKey = (entry: unknown): string | undefined => {
  if (!isBag(entry) || entry['IpProtocol'] === undefined) return undefined;
  const direction = Object.keys(entry).some((key) => key.startsWith('Destination'))
    ? 'egress'
    : 'ingress';
  return sgRuleKey(entry, direction);
};

const sameRule = (live: unknown, entry: unknown): boolean =>
  ruleKey(entry) !== undefined && ruleKey(live) === ruleKey(entry);

const matches = (live: unknown, entry: unknown): boolean =>
  saysAll(live, entry) || sharesIdentity(live, entry) || sameRule(live, entry);

/**
 * Whether two security group rules differ in what AWS keeps as sent. Ports, a peer's name and the
 * description may read back otherwise, so they prove nothing.
 */
function provenOtherRule(live: unknown, entry: unknown): boolean {
  if (!isBag(live) || !isBag(entry)) return false;
  const differs = (a: unknown, b: unknown): boolean => a != null && b != null && a !== b;
  return (
    differs(sgProtocolKey(live['IpProtocol']), sgProtocolKey(entry['IpProtocol'])) ||
    ['CidrIp', 'CidrIpv6'].some((key) => differs(sgCidrKey(live[key]), sgCidrKey(entry[key])))
  );
}

/** Whether an entry only AWS names could be `entry` in AWS's own spelling. */
const mayBe = (live: unknown, entry: unknown): boolean =>
  !provenOtherRule(live, entry) &&
  !identityKeysOf(live).some((key) => identityKeysOf(entry).includes(key));

/** Whether two plain values differ by more than spelling: a name may read back as its ARN. */
function provenOtherScalar(live: unknown, sent: unknown): boolean {
  if (live == null || sent == null || typeof live === 'object' || typeof sent === 'object') {
    return false;
  }
  if (saysAll(live, sent)) return false;
  if (typeof live !== 'string' && typeof live === typeof sent) return true;
  return /^\w+$/.test(String(live)) && /^\w+$/.test(String(sent));
}

/** Whether AWS's value is not `sent` in another spelling: every plain member they share differs. */
function provenOther(live: unknown, sent: unknown): boolean {
  if (!isBag(live) || !isBag(sent))
    return typeof sent !== 'string' && provenOtherScalar(live, sent);
  const shared = Object.keys(sent).filter(
    (key) => live[key] != null && typeof live[key] !== 'object'
  );
  return shared.length > 0 && shared.every((key) => provenOtherScalar(live[key], sent[key]));
}

const isEmpty = (value: unknown): boolean =>
  value === undefined ||
  (Array.isArray(value) ? value.length === 0 : isBag(value) && Object.keys(value).length === 0);

/** Equal at every depth; AWS may spell a scalar as text. */
function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((entry, i) => sameValue(entry, b[i]));
  }
  if (isBag(a) && isBag(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => sameValue(a[key], b[key]));
  }
  return !isBag(a) && !Array.isArray(a) && !isBag(b) && !Array.isArray(b) && saysAll(a, b);
}

function sameInAnyOrder(a: readonly unknown[], b: readonly unknown[]): boolean {
  const rest = [...b];
  for (const entry of a) {
    const at = rest.findIndex((other) => sameValue(entry, other));
    if (at < 0) return false;
    rest.splice(at, 1);
  }
  return rest.length === 0;
}

/**
 * Whether AWS's value is the one the template declared before the failed update. A member AWS filled
 * in is fine unless the update sent it too, and a list may hold nothing else. Its order counts where
 * the update changed the order of what was there.
 */
function holdsDeclared(live: unknown, declared: unknown, sent: unknown): boolean {
  if (isEmpty(live) && isEmpty(declared)) return isEmpty(sent) || live !== undefined;
  if (live === undefined) return false;
  if (declared === undefined) {
    // A list or block that was sent has nothing to compare it by, so AWS must hold none at all.
    const held = isBag(live) ? live : {};
    return (
      provenOther(live, sent) &&
      Object.entries(isBag(sent) ? sent : {}).every(
        ([name, value]) => typeof value !== 'object' || isEmpty(held[name])
      )
    );
  }
  if (Array.isArray(declared)) {
    if (!Array.isArray(live)) return false;
    const at = (Array.isArray(sent) ? sent : [])
      .map((entry) => declared.findIndex((other) => sameValue(entry, other)))
      .filter((index) => index >= 0);
    // A repeated entry does not tell which of its places it is in.
    const reordered = at.some((index, i) => i > 0 && index <= at[i - 1]!);
    return reordered ? sameValue(live, declared) : sameInAnyOrder(live, declared);
  }
  if (!isBag(declared)) return saysAll(live, declared);
  // Lambda returns `Error` in place of variables it could not read.
  if (!isBag(live) || (live['Error'] !== undefined && declared['Error'] === undefined))
    return false;
  const members = new Set([...Object.keys(declared), ...(isBag(sent) ? Object.keys(sent) : [])]);
  return [...members].every((name) =>
    holdsDeclared(live[name], declared[name], isBag(sent) ? sent[name] : undefined)
  );
}

/**
 * The previous side with what AWS does not hold taken out. Entries only AWS names stay out: they
 * belong to a sibling resource or a person. Where one of those may be a sent entry AWS spells its
 * own way, the key is `unsure`, as is one the read does not return.
 */
export function previousHeldByAws(
  previous: Bag,
  desired: Readonly<Bag>,
  live: Readonly<Bag>,
  keys: Iterable<string>
): { previous: Bag; unsure: string[] } {
  const out = { ...previous };
  const unsure: string[] = [];
  for (const key of keys) {
    const held = live[key];
    const before = previous[key];
    const wanted = desired[key];
    if (held === undefined) {
      delete out[key];
      // Reads leave out the tags of a resource that has none.
      if (before !== undefined && key !== 'Tags') unsure.push(key);
    } else if (Array.isArray(held)) {
      const known = [
        ...(Array.isArray(before) ? (before as unknown[]) : []),
        ...(Array.isArray(wanted) ? (wanted as unknown[]) : []),
      ];
      const kept = known.filter((entry) => held.some((other) => matches(other, entry)));
      const absent = known.filter((entry) => !kept.includes(entry));
      const unexplained = held.filter((other) => !known.some((entry) => matches(other, entry)));
      if (unexplained.some((other) => absent.some((entry) => mayBe(other, entry)))) {
        unsure.push(key);
      }
      out[key] = kept.filter(
        (entry, i) =>
          !kept
            .slice(0, i)
            .some((other) => deepEqualJsonValue(other, entry) || sharesIdentity(other, entry))
      );
    } else out[key] = isBag(held) ? membersHeld(before, wanted, held) : held;
  }
  return { previous: out, unsure };
}

const isUnsupported = (error: unknown): boolean =>
  (error as { name?: unknown } | null)?.name === 'ResourceUpdateNotSupportedError';

/** Undoes all but the one key the provider cannot undo in place. */
async function undoneInPlace<T>(
  args: {
    logicalId: string;
    resourceType: string;
    previous: Bag;
    asRecorded: Bag;
    keys: ReadonlySet<string>;
    warn: (message: string) => void;
  },
  send: (previous: Bag) => Promise<T>,
  refusal: unknown
): Promise<T> {
  for (const key of [...args.keys].sort()) {
    throwIfDeadlineExpired(refusal);
    try {
      const result = await send({ ...args.previous, [key]: args.asRecorded[key] });
      args.warn(
        safeMsg`${args.logicalId} (${args.resourceType}): AWS may still hold what an earlier failed update sent in ${key}, and it cannot be undone in place, so cdkd left it there. Check it with ${proseQuoted(cdkdRemedy('cdkd drift'))}.`
      );
      return result;
    } catch (error) {
      if (!isUnsupported(error)) throw error;
    }
  }
  throw refusal;
}

/**
 * Undoes a failed update from what it sent. That update may have stopped before some of it, so when
 * AWS refuses, the resource is read once and only what AWS holds is undone. The refusal still
 * stands where that read cannot show that nothing is left.
 */
export async function undoSent<T>(
  args: {
    provider: ResourceProvider;
    logicalId: string;
    physicalId: string;
    resourceType: string;
    recordedProperties: Bag;
    previous: Bag;
    desired: Bag;
    keys: ReadonlySet<string>;
    /**
     * The result where AWS holds none of what was sent. Given when no key is known to be written:
     * what AWS holds may be anybody's then, so nothing more is sent.
     */
    ifNoneHeld?: T;
    /** Whether another send is still safe. */
    mayResend: () => boolean;
    warn: (message: string) => void;
    /** The previous side without the undo, for a provider that cannot undo it in place. */
    asRecorded?: Bag;
  },
  send: (previous: Bag) => Promise<T>
): Promise<T> {
  try {
    return await send(args.previous);
  } catch (error) {
    if (args.keys.size === 0 || !args.mayResend()) throw error;
    const names = (keys: Iterable<string>): string => [...keys].sort().join(', ');
    if (args.asRecorded !== undefined && isUnsupported(error)) {
      return undoneInPlace({ ...args, asRecorded: args.asRecorded }, send, error);
    }
    const refusal = refusalOf(error);
    if (refusal === undefined) throw error;
    // Some reads list only the entries they are given.
    const recordedProperties = { ...args.recordedProperties };
    for (const key of args.keys) {
      if (args.previous[key] !== undefined) recordedProperties[key] = args.previous[key];
    }
    const live = await readLive({ ...args, recordedProperties }, args.keys).catch(() => undefined);
    if (live === undefined || live === 'unreadable') throw error;
    const unread = args.provider.getDriftUnknownPaths?.(args.resourceType, args.desired) ?? [];
    const seen = (key: string): boolean =>
      live[key] !== undefined || (refusal === 'absent' && !unread.includes(key));
    if (args.ifNoneHeld !== undefined) {
      // A read during a change AWS is still making shows the value from before it.
      if (saysChanging(error, args.physicalId)) throw error;
      // Such a member may be held unseen, on whichever side it was given.
      const neverRead = [args.previous, args.desired].flatMap((side) =>
        neverReadPathsOf(args.provider, args.resourceType, side)
      );
      for (const key of args.keys) {
        const sent = args.previous[key];
        const hidden = neverRead.some((path) => path[0] === key);
        if (hidden || !holdsDeclared(live[key], args.desired[key], sent)) {
          throw error;
        }
      }
      args.warn(
        safeMsg`${args.logicalId} (${args.resourceType}): AWS refused to undo an earlier failed update and holds none of what it sent in ${names(args.keys)}, so there was nothing to undo there.`
      );
      return args.ifNoneHeld;
    }
    const held = previousHeldByAws(args.previous, args.desired, live, args.keys);
    if (deepEqualJsonValue(held.previous, args.previous)) throw error;
    const unsure = held.unsure.filter((key) => !seen(key) || live[key] !== undefined);
    throwIfDeadlineExpired(error);
    const result = await send(held.previous);
    if (unsure.length > 0) {
      args.warn(
        safeMsg`${args.logicalId} (${args.resourceType}): AWS refused to undo all that an earlier failed update sent, and cdkd cannot tell whether AWS still holds some of it in ${names(unsure)}. Remove it in AWS if it does; a plain cdkd rollback of the stack then makes cdkd stop trying.`
      );
      throw error;
    }
    args.warn(
      safeMsg`${args.logicalId} (${args.resourceType}): AWS refused to undo all that an earlier failed update sent, so cdkd undid what it read there. Check ${names(args.keys)} with ${proseQuoted(cdkdRemedy('cdkd drift'))}.`
    );
    return result;
  }
}
