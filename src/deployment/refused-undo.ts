import type { ResourceProvider } from '../types/resource.js';
import { safeMsg } from '../utils/display-safe.js';
import { sharesIdentity } from './resent-updates.js';
import { isThrottlingError } from './retryable-errors/marks.js';
import { deepEqualJsonValue } from './secret-redaction/redact-path/json-equality.js';
import { readLive } from './unsettled-convergence.js';

type Bag = Record<string, unknown>;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** AWS refused the request itself, so the same one would be refused again. */
function refusedByAws(error: unknown): boolean {
  if (isThrottlingError(error)) return false;
  let link = error as
    | { $metadata?: { httpStatusCode?: unknown }; cause?: unknown }
    | null
    | undefined;
  for (let depth = 0; depth < 10 && typeof link === 'object' && link !== null; depth++) {
    const status = link.$metadata?.httpStatusCode;
    if (typeof status === 'number') return status >= 400 && status < 500;
    link = link.cause as typeof link;
  }
  return false;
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
 * The previous side with what AWS does not hold taken out. Entries only AWS names stay out: they
 * belong to a sibling resource or a person.
 */
export function previousHeldByAws(
  previous: Bag,
  desired: Readonly<Bag>,
  live: Readonly<Bag>,
  keys: Iterable<string>
): Bag {
  const out = { ...previous };
  for (const key of keys) {
    const held = live[key];
    const before = previous[key];
    if (held === undefined) delete out[key];
    else if (Array.isArray(held)) {
      const known = [
        ...(Array.isArray(before) ? (before as unknown[]) : []),
        ...(Array.isArray(desired[key]) ? (desired[key] as unknown[]) : []),
      ];
      out[key] = known.filter(
        (entry, i) =>
          held.some((other) => saysAll(other, entry) || sharesIdentity(other, entry)) &&
          !known
            .slice(0, i)
            .some((other) => deepEqualJsonValue(other, entry) || sharesIdentity(other, entry))
      );
    } else out[key] = held;
  }
  return out;
}

/**
 * Undoes a failed update from what it sent. That update may have stopped before some of it, so when
 * AWS refuses, the resource is read once and only what AWS holds is undone.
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
    /** Whether another send is still safe. */
    mayResend: () => boolean;
    warn: (message: string) => void;
  },
  send: (previous: Bag) => Promise<T>
): Promise<T> {
  try {
    return await send(args.previous);
  } catch (error) {
    if (args.keys.size === 0 || !refusedByAws(error) || !args.mayResend()) throw error;
    const live = await readLive(args, args.keys).catch(() => undefined);
    if (live === undefined || live === 'unreadable') throw error;
    const held = previousHeldByAws(args.previous, args.desired, live, args.keys);
    if (deepEqualJsonValue(held, args.previous)) throw error;
    const result = await send(held);
    args.warn(
      safeMsg`${args.logicalId} (${args.resourceType}): AWS refused to undo all that an earlier failed update sent, so cdkd undid what it read there. Check ${[...args.keys].sort().join(', ')} with cdkd drift.`
    );
    return result;
  }
}
