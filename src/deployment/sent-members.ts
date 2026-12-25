import { isRedactedRecordedValue } from '../provisioning/redacted-delete-address.js';
import { policyContentKey } from '../provisioning/policy-document-content.js';

type Bag = Readonly<Record<string, unknown>>;
const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const ENTRY_NAMES = ['IndexName', 'Region'] as const;
const entryName = (entry: unknown): string | undefined => {
  if (!isBag(entry)) return undefined;
  const key = ENTRY_NAMES.find((name) => typeof entry[name] === 'string');
  return key === undefined ? undefined : `${key}=${String(entry[key])}`;
};

/**
 * The record with the members failed updates added to its maps and named entries, for a read that
 * shows only declared members. A top-level entry only an update named stays out: another tool may own it.
 */
export function withSentMembers(
  recorded: Bag,
  sent: readonly Bag[],
  names: Iterable<string>
): Record<string, unknown> {
  const merge = (held: unknown, other: unknown, top: boolean): unknown => {
    if (Array.isArray(held) && Array.isArray(other)) {
      const list = held as unknown[];
      const added = other as unknown[];
      if (![...list, ...added].every((entry) => entryName(entry) !== undefined)) return held;
      const merged = list.map((entry) => {
        const match = added.find((o) => entryName(o) === entryName(entry));
        return match === undefined ? entry : merge(entry, match, false);
      });
      const known = new Set(list.map(entryName));
      return top ? merged : [...merged, ...added.filter((o) => !known.has(entryName(o)))];
    }
    if (!isBag(held) || !isBag(other)) return held;
    const out: Record<string, unknown> = { ...held };
    for (const [key, value] of Object.entries(other)) {
      // Some reads take tags from the record, so a planned tag would look like one AWS holds.
      if (key === 'Tags') continue;
      out[key] = out[key] === undefined ? value : merge(out[key], value, false);
    }
    return out;
  };
  const out: Record<string, unknown> = { ...recorded };
  for (const name of names) {
    for (const bag of sent) out[name] = merge(out[name], bag[name], true);
  }
  return out;
}

const KMS_KEY_ARN = /^arn:[^:]+:kms:[^:]*:[^:]*:key\/(.+)$/;

/**
 * Whether AWS may hold what was sent. What it adds beside, a member its read leaves out, another
 * order, or the key ARN it shows for an alias proves nothing.
 */
function mayHold(live: unknown, sent: unknown): boolean {
  if (live === undefined || policyContentKey(live) === policyContentKey(sent)) return true;
  if (Array.isArray(live) && Array.isArray(sent)) {
    return (
      live.length === sent.length &&
      sent.every((entry) => (live as unknown[]).some((other) => mayHold(other, entry)))
    );
  }
  if (typeof live === 'string' && typeof sent === 'string') {
    const keyId = KMS_KEY_ARN.exec(live)?.[1];
    return keyId !== undefined && (sent === keyId || /(^|:)alias\//.test(sent));
  }
  if (!isBag(live) || !isBag(sent)) return false;
  return Object.keys(sent).every((key) => mayHold(live[key], sent[key]));
}

const undefinedless = (values: readonly unknown[]): unknown[] =>
  values.filter((value) => value !== undefined);
const memberOf = (bag: unknown, key: string): unknown => (isBag(bag) ? bag[key] : undefined);
const entryOf = (list: unknown, name: string): unknown =>
  Array.isArray(list) ? (list as unknown[]).find((entry) => entryName(entry) === name) : undefined;

/**
 * The read without the members only a failed update named and AWS holds at another value: AWS may
 * have refused that update's write, so another tool may have set them. `foreign` has their paths,
 * `unsure` those of members sent with a secret. What `desired` declares stays: the update writes it.
 */
export function withoutForeignMembers(args: {
  live: Bag;
  recorded: Bag;
  desired: Bag | undefined;
  sent: readonly Bag[];
  names: Iterable<string>;
}): { live: Record<string, unknown>; foreign: string[]; unsure: string[] } {
  const foreign: string[] = [];
  const unsure: string[] = [];
  const isOwn = (
    held: unknown,
    tried: readonly unknown[],
    wanted: unknown,
    path: string
  ): boolean => {
    if (wanted !== undefined || tried.length === 0 || tried.some((sent) => mayHold(held, sent))) {
      return true;
    }
    (tried.some(isRedactedRecordedValue) ? unsure : foreign).push(path);
    return false;
  };
  const walk = (
    held: unknown,
    known: unknown,
    wanted: unknown,
    attempts: readonly unknown[],
    path: string,
    top: boolean
  ): unknown => {
    if (Array.isArray(held) && Array.isArray(known)) {
      return (held as unknown[]).flatMap((entry) => {
        const name = entryName(entry);
        if (name === undefined) return [entry];
        const own = entryOf(known, name);
        const tried = undefinedless(attempts.map((list) => entryOf(list, name)));
        const at = `${path}[${name}]`;
        if (own !== undefined) {
          return [walk(entry, own, entryOf(wanted, name), tried, at, false)];
        }
        return top || isOwn(entry, tried, entryOf(wanted, name), at) ? [entry] : [];
      });
    }
    if (!isBag(held) || !isBag(known)) return held;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(held)) {
      const tried = undefinedless(attempts.map((bag) => memberOf(bag, key)));
      const at = `${path}.${key}`;
      const want = memberOf(wanted, key);
      if (known[key] !== undefined) out[key] = walk(value, known[key], want, tried, at, false);
      else if (isOwn(value, tried, want, at)) out[key] = value;
    }
    return out;
  };
  const live: Record<string, unknown> = { ...args.live };
  for (const name of args.names) {
    const held = live[name];
    const wanted = args.desired?.[name];
    const tried = undefinedless(args.sent.map((bag) => bag[name]));
    if (args.recorded[name] !== undefined) {
      live[name] = walk(held, args.recorded[name], wanted, tried, name, true);
    } else if (isBag(held) && wanted === undefined && tried.some(isBag)) {
      const own = walk(held, {}, undefined, tried, name, true) as Bag;
      // With no member left that was sent, nothing here is the failed update's.
      if (tried.some((sent) => Object.keys(own).some((key) => memberOf(sent, key) !== undefined))) {
        live[name] = own;
      } else delete live[name];
    }
  }
  return { live, foreign, unsure };
}
