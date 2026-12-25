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

/** Whether a provider's read leaves out the member at a path (no entry names) unless declared. */
type Hides = (path: string) => boolean;

/**
 * The record with an empty map or a bare named entry for each one it lacks and both the template
 * and a failed update have: the update made it, so what it sent there is undone like the rest.
 */
export function withDeclaredShells(
  recorded: Bag,
  desired: Bag | undefined,
  sent: readonly Bag[],
  names: Iterable<string>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...recorded };
  for (const name of names) {
    const wanted = desired?.[name];
    const held = out[name];
    const tried = sent.map((bag) => bag[name]);
    if (held === undefined && isBag(wanted) && tried.some(isBag)) out[name] = {};
    if (!Array.isArray(wanted) || (held !== undefined && !Array.isArray(held))) continue;
    const list = (held ?? []) as unknown[];
    const shells = (wanted as unknown[]).flatMap((entry) => {
      const id = entryName(entry);
      if (id === undefined || entryOf(list, id) !== undefined) return [];
      if (tried.every((other) => entryOf(other, id) === undefined)) return [];
      const key = id.slice(0, id.indexOf('='));
      return [{ [key]: (entry as Bag)[key] }];
    });
    if (shells.length > 0) out[name] = [...list, ...shells];
  }
  return out;
}

/**
 * The record with the hidden members failed updates added to its maps and named entries, so the
 * read shows them. A top-level entry only an update named stays out: another tool may own it.
 */
export function withSentMembers(
  recorded: Bag,
  sent: readonly Bag[],
  names: Iterable<string>,
  hides: Hides
): Record<string, unknown> {
  const merge = (held: unknown, other: unknown, path: string, top: boolean): unknown => {
    if (Array.isArray(held) && Array.isArray(other)) {
      const list = held as unknown[];
      const added = other as unknown[];
      if (![...list, ...added].every((entry) => entryName(entry) !== undefined)) return held;
      const merged = list.map((entry) => {
        const match = added.find((o) => entryName(o) === entryName(entry));
        return match === undefined ? entry : merge(entry, match, path, false);
      });
      const known = new Set(list.map(entryName));
      return top || !hides(path)
        ? merged
        : [...merged, ...added.filter((o) => !known.has(entryName(o)))];
    }
    if (!isBag(held) || !isBag(other)) return held;
    const out: Record<string, unknown> = { ...held };
    for (const [key, value] of Object.entries(other)) {
      const at = `${path}.${key}`;
      if (out[key] !== undefined) out[key] = merge(out[key], value, at, false);
      else if (hides(at)) out[key] = value;
    }
    return out;
  };
  const out: Record<string, unknown> = { ...recorded };
  for (const name of names) {
    for (const bag of sent) out[name] = merge(out[name], bag[name], name, true);
  }
  return out;
}

function policyDocumentOf(value: unknown): Bag | undefined {
  let document = value;
  if (typeof value === 'string' && value.trimStart().startsWith('{')) {
    try {
      document = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return isBag(document) && document['Statement'] !== undefined ? document : undefined;
}

/** AWS respells principals (a deleted role's becomes its unique id), so they alone prove nothing. */
function differsInPrincipalOnly(live: unknown, sent: unknown): boolean {
  const [a, b] = [policyDocumentOf(live), policyDocumentOf(sent)];
  if (a === undefined || b === undefined) {
    return (
      isBag(live) &&
      isBag(sent) &&
      Object.keys(sent).every(
        (key) => mayHold(live[key], sent[key]) || differsInPrincipalOnly(live[key], sent[key])
      )
    );
  }
  const rest = (document: Bag): string =>
    policyContentKey({
      ...document,
      Statement: [document['Statement']]
        .flat()
        .map((statement: unknown) =>
          isBag(statement) && statement['Principal'] !== undefined
            ? { ...statement, Principal: '' }
            : statement
        ),
    });
  return rest(a) === rest(b);
}

const KMS_KEY_ARN = /^arn:[^:]+:kms:[^:]*:[^:]*:key\/(.+)$/;

/**
 * Whether AWS may hold what was sent. What it adds beside, a member its read leaves out, another
 * order, or the key ARN it shows for an alias proves nothing.
 */
function mayHold(live: unknown, sent: unknown): boolean {
  if (live === undefined || policyContentKey(live) === policyContentKey(sent)) return true;
  // Two policies that differ anywhere grant different things.
  if (policyDocumentOf(live) !== undefined || policyDocumentOf(sent) !== undefined) return false;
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

const tagsIn = (value: unknown): Bag[] => (Array.isArray(value) ? value.filter(isBag) : []);

/**
 * The recorded tags of a hidden list, and those AWS holds as a failed update sent them. `others`
 * has the keys it sent whose value AWS holds differently or cdkd kept only masked: another tool may
 * have set them.
 */
function tagsAsSent(
  live: unknown,
  recorded: unknown,
  tried: readonly unknown[],
  wanted: unknown
): { own: Bag[]; others: string[] } {
  const sent = tried.flatMap(tagsIn);
  const declared = new Set(tagsIn(wanted).map((tag) => tag['Key']));
  const known = new Set(tagsIn(recorded).map((tag) => tag['Key']));
  const own: Bag[] = [];
  const others: string[] = [];
  for (const tag of tagsIn(live)) {
    const same = sent.filter((other) => other['Key'] === tag['Key']);
    const asSent = same.some((other) => (other['Value'] ?? '') === (tag['Value'] ?? ''));
    if (asSent || known.has(tag['Key'])) own.push(tag);
    else if (same.length > 0 && !declared.has(tag['Key'])) others.push(String(tag['Key']));
  }
  return { own, others };
}

/** Whether a whole property AWS holds is a policy that nobody here sent. */
function isOtherPolicy(live: unknown, sent: unknown): boolean {
  if (!isBag(live) || !isBag(sent) || isRedactedRecordedValue(sent)) return false;
  const [[, document] = [], ...more] = Object.entries(sent);
  return (
    more.length === 0 &&
    policyDocumentOf(document) !== undefined &&
    !mayHold(live, sent) &&
    !differsInPrincipalOnly(live, sent)
  );
}

/**
 * The read without the hidden members, or whole policies, only a failed update named and AWS holds at another value: AWS
 * may have refused that write, so another tool may have set them. `foreign` has their paths,
 * `unsure` those cdkd cannot judge. What `desired` declares stays: the update writes it.
 */
export function withoutForeignMembers(args: {
  live: Bag;
  recorded: Bag;
  desired: Bag | undefined;
  sent: readonly Bag[];
  names: Iterable<string>;
  hides: Hides;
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
    const unclear = tried.some(
      (sent) => isRedactedRecordedValue(sent) || differsInPrincipalOnly(held, sent)
    );
    (unclear ? unsure : foreign).push(path);
    return false;
  };
  const walk = (
    held: unknown,
    known: unknown,
    wanted: unknown,
    attempts: readonly unknown[],
    path: string,
    shape: string,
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
          return [walk(entry, own, entryOf(wanted, name), tried, at, shape, false)];
        }
        return top || !args.hides(shape) || isOwn(entry, tried, entryOf(wanted, name), at)
          ? [entry]
          : [];
      });
    }
    if (!isBag(held) || !isBag(known)) return held;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(held)) {
      const tried = undefinedless(attempts.map((bag) => memberOf(bag, key)));
      const at = `${path}.${key}`;
      const want = memberOf(wanted, key);
      const type = `${shape}.${key}`;
      if (key === 'Tags') {
        if (!args.hides(type)) {
          out[key] = value;
          continue;
        }
        const { own, others } = tagsAsSent(value, known[key], tried, want);
        if (own.length > 0) out[key] = own;
        foreign.push(...others.map((name) => `${at}[Key=${name}]`));
        continue;
      }
      if (known[key] !== undefined) {
        out[key] = walk(value, known[key], want, tried, at, type, false);
      } else if (!args.hides(type) || isOwn(value, tried, want, at)) out[key] = value;
    }
    return out;
  };
  const live: Record<string, unknown> = { ...args.live };
  for (const name of args.names) {
    const tried = undefinedless(args.sent.map((bag) => bag[name]));
    if (args.recorded[name] === undefined) {
      const unwanted = args.desired?.[name] === undefined && tried.length > 0;
      if (unwanted && tried.every((sent) => isOtherPolicy(live[name], sent))) {
        delete live[name];
        foreign.push(name);
      }
      continue;
    }
    live[name] = walk(
      live[name],
      args.recorded[name],
      args.desired?.[name],
      tried,
      name,
      name,
      true
    );
  }
  return { live, foreign, unsure };
}
