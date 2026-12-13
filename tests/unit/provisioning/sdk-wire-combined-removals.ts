/**
 * Every combined removal that drops a targeted reset one of its members
 * sends when removed alone (go-to-k/cdkd#7683, the shape of #7677: SNS kept
 * a subscription's hidden `FilterPolicyScope` because `update()` skipped its
 * reset whenever `FilterPolicy` was removed in the same update). The wire
 * harness's `probe()` finds them (`combinedRemovals` in
 * `sdk-wire-harness.ts`), and `describeWireCases` fails on a pair this file
 * does not list, on a member a listed pair skips beyond what its row pins
 * (`skips`), and on a row or pinned member no bag skips any more.
 *
 * The population (go-to-k/cdkd#8241, `combinedPartners`): B is every member,
 * top-level or nested, whose solo removal sends something; A is each other
 * member of B's struct and of every struct enclosing it, and all other
 * members of B's struct at once (`<struct>.{others}`).
 *
 * Plain wire equality cannot find this: an API taking the whole resource in
 * one request (Lambda `UpdateFunctionConfiguration`, AppSync, Pipes) rightly
 * sends the same request for "remove A and B" as for "remove A from a bag
 * that never had B", because it resets an omitted field. So the check looks
 * for what B's removal TARGETS (`skippedResetUnits`): the request members
 * (`command location value`) B's solo removal adds, minus A's own values.
 * What the removal of A alone sends too is owed once, not twice, and each
 * request of B's solo removal must have its own members sent together by
 * one combined request. A whole request that relies on omission adds
 * nothing of its own; a reset call or an explicit reset value does. A pair
 * is flagged only when the combined removal lacks one of those members.
 *
 * - A NEW pair: decide whether skipping B's reset beside A's removal is
 *   right. Where CloudFormation resets B on the combined removal (measure it:
 *   set both, deploy with both removed, read B's live value), send the reset;
 *   the pair then leaves the population. Where skipping B's reset is right,
 *   cite the issue or PR carrying that measurement or decision (`#<n>`).
 *   Where the skipped members are not B's reset at all (A's own call or
 *   patch operation, whose members do not change with A's values, or an
 *   option of a call A's removal no longer makes), write `by design: <why>`.
 *   Either way the row pins the skipped members (`skips`, as the failure
 *   prints them), so a later change skipping another member fails.
 * - `UNMEASURED_COMBINED` marks the rows that predate this check. Never add
 *   one: `MAX_COMBINED_UNMEASURED` is their exact count, pinned in
 *   `sdk-wire-combined-removals.test.ts`, and only goes down.
 *
 * Bounds: B among the members whose solo removal sends something, A among
 * the members the update path reaches (not create-only) that the schema does
 * not require (the top level's `required`, or the nested `required` at A's
 * struct); a list's elements are never A (its writer replaces the list);
 * only the template-update path. Members are compared with list indices
 * dropped, so a reset moved to another position (a patch operation after
 * A's) counts. A pair is not probed where a removal run throws, or where the
 * combined removal re-creates the resource (`wasReplaced`: the new one never
 * held B). A B whose removal sends nothing beyond what two other changes
 * near it send with B absent throughout (`sendsNoResetOfItsOwn`: a
 * whole-resource or whole-field request relying on omission), and that
 * never sends its own member while the template omits it (an explicit
 * default keeps every pair), is paired with its own struct's members only: a default its request re-sends with every
 * change can still be dropped beside a sibling's removal (#7677), but a
 * skip conditioned on an enclosing struct's member is not seen for it.
 * Pairs are formed within one bag: two members no single bag carries
 * together are never paired, and a list index is keyed `*`, so the same
 * pair in two list elements shares one row. A reset that A's removal sends ANYWAY (the same members and
 * values) is owed once, not twice: the combined removal must still send it.
 * One whose members change with A's values is taken for A's own, as is one
 * whose list position moves when A's values change (a reset after an entry
 * A's variation drops: compared by index, it is taken for A's own too). So a
 * reset whose VALUE derives from A's is taken for A's own and not seen. A
 * serialized JSON document's members are members too (`{json}` in a
 * location), so A's and B's parts of one document compare apart. The
 * request-identity check is per request, not per list entry.
 * What the single-removal verdicts already account for is not flagged
 * (`unexplained`): a member riding a call A's removal never makes, A's own
 * empty value, a kept member re-shaped. A member of A's own list entry (a
 * patch re-asserted under a new key) is a row, not derived: what an entry
 * member means is the landing tracer's to say, not a name match.
 */

/** The legacy marker: a flagged pair with no measurement cited yet. */
export const UNMEASURED_COMBINED = 'unmeasured';

/** The prefix of a row whose skipped members are not B's reset, with the reason. */
export const BY_DESIGN = 'by design: ';

/**
 * The issue or PR carrying the measurement or decision, a `by design:
 * <reason>` row, or the legacy marker.
 */
export type CombinedEvidence =
  | `#${number}`
  | `${typeof BY_DESIGN}${string}`
  | typeof UNMEASURED_COMBINED;

/** A ledger row: why the pair skips, and exactly the members it skips. */
export interface CombinedRow {
  evidence: CombinedEvidence;
  /**
   * The skipped members (`skippedResetUnits`), a multiset: each member as
   * many times as the bag skipping it most often skips it.
   */
  skips: readonly string[];
}

/** Exactly the number of `UNMEASURED_COMBINED` rows below; only ever lowered. */
export const MAX_COMBINED_UNMEASURED = 0;

/** This file, as a failure message names it. */
export const COMBINED_REMOVAL_LEDGER_FILE = 'tests/unit/provisioning/sdk-wire-combined-removals.ts';

/** A member path as a ledger key spells it: dotted, list indices as `*`. */
const memberLabel = (path: ReadonlyArray<string | number>): string =>
  path.map((seg) => (typeof seg === 'number' ? '*' : seg)).join('.');

/** The A side of a key that removes every other member of B's struct (`combinedPartners`). */
export const ALL_OTHERS = '{others}';

/**
 * The ledger key of removing `a` (one member, or every other member of
 * `b`'s struct) together with `b`, `b`'s reset being the one skipped:
 * `<A>+<B>`, each a dotted path with list indices as `*` (a top-level pair
 * reads `FilterPolicy+FilterPolicyScope`), the struct-wide A as
 * `<struct>.{others}`.
 */
export function combinedRemovalKey(
  a: ReadonlyArray<ReadonlyArray<string | number>>,
  b: ReadonlyArray<string | number>
): string {
  const left =
    a.length === 1 ? memberLabel(a[0]!) : memberLabel([...b.slice(0, -1), ALL_OTHERS]);
  return `${left}+${memberLabel(b)}`;
}

/**
 * Every leaf of a JSON value as `location value` (an empty container is a
 * leaf); list indices as `*` unless `indexed`.
 */
function leaves(
  value: unknown,
  prefix: (string | number)[],
  out: string[],
  indexed: boolean
): void {
  if (Array.isArray(value) && value.length > 0) {
    value.forEach((v, i) => leaves(v, [...prefix, indexed ? i : '*'], out, indexed));
  } else if (value !== null && typeof value === 'object' && Object.keys(value).length > 0) {
    for (const [k, v] of Object.entries(value)) leaves(v, [...prefix, k], out, indexed);
  } else if (typeof value === 'string' && /^\s*[[{]/.test(value) && parsesToContainer(value)) {
    // A serialized JSON document (a policy, an attribute value): its members
    // are members too, so A's part and B's part of one document compare
    // apart (go-to-k/cdkd#8241).
    leaves(JSON.parse(value) as unknown, [...prefix, DOCUMENT], out, indexed);
  } else {
    out.push(`${JSON.stringify(prefix)}\t${JSON.stringify(value)}`);
  }
}

/** The location segment that opens a serialized JSON document's members. */
const DOCUMENT = '{json}';

function parsesToContainer(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed !== null && typeof parsed === 'object';
  } catch {
    return false;
  }
}

/** A multiset of request members, `command<TAB>location<TAB>value` -> count. */
type Units = Map<string, number>;

/** A run's `[command, input]` lines (`inputsOfOutcome`) as request members. */
export function requestUnits(inputs: readonly string[], indexed = false): Units {
  const units: Units = new Map();
  for (const line of inputs) {
    const [command, input] = JSON.parse(line) as [string, unknown];
    const out: string[] = [];
    leaves(input, [], out, indexed);
    for (const leaf of out) add(units, `${command}\t${leaf}`, 1);
  }
  return units;
}

function add(units: Units, unit: string, n: number): void {
  units.set(unit, (units.get(unit) ?? 0) + n);
}

/** Indexed members with their list indices as `*`. */
function unindexed(units: Units): Units {
  const out: Units = new Map();
  for (const [unit, n] of units) {
    // A tab inside JSON is escaped, so the three fields split cleanly.
    const [command, location, value] = unit.split('\t') as [string, string, string];
    const starred = (JSON.parse(location) as (string | number)[]).map((s) =>
      typeof s === 'number' ? '*' : s
    );
    add(out, `${command}\t${JSON.stringify(starred)}\t${value}`, n);
  }
  return out;
}

/** How many members a multiset holds. */
const total = (units: Units): number => [...units.values()].reduce((a, b) => a + b, 0);

/** `a` minus `b`, as multisets. */
function minus(a: Units, b: Units): Units {
  const out: Units = new Map();
  for (const [unit, n] of a) {
    const left = n - (b.get(unit) ?? 0);
    if (left > 0) out.set(unit, left);
  }
  return out;
}

/**
 * Whether B's solo removal (`soloRemoved`) sends nothing beyond what an
 * update with B absent on both sides sends anyway (`unrelated`: two such
 * updates, each varying another leaf, so each sends every member except the
 * one it varies): a whole-resource request relying on omission, or a
 * default re-sent with every change. Such a B is paired with its own
 * struct's members only (go-to-k/cdkd#8241), which keeps a sibling-gated
 * skip of that default (#7677) in sight and drops the costly enclosing-struct
 * pairs.
 */
export function sendsNoResetOfItsOwn(
  soloRemoved: readonly string[],
  unrelated: readonly (readonly string[])[]
): boolean {
  const any: Units = new Map();
  for (const run of unrelated) {
    for (const [unit, n] of requestUnits(run)) any.set(unit, Math.max(n, any.get(unit) ?? 0));
  }
  return minus(requestUnits(soloRemoved), any).size === 0;
}

/**
 * Whether any request sends a member named `name` (`memberKey` form) at any
 * location, containers and serialized JSON documents included. The cost cut
 * never applies to a B whose removal does (an explicit default): matched by
 * name alone, since the wire may wrap or rename B's struct, and a false
 * match only costs runtime, never a pair.
 */
export function sendsMemberNamed(inputs: readonly string[], name: string): boolean {
  const named = (v: unknown): boolean => {
    if (typeof v === 'string' && /^\s*[[{]/.test(v) && parsesToContainer(v)) {
      return named(JSON.parse(v) as unknown);
    }
    // A key/value-pair API names the member in a value (`AttributeName`).
    if (typeof v === 'string') return memberKey(v) === name;
    if (v === null || typeof v !== 'object') return false;
    // A list's elements are not members; every key of an object is, a map
    // key spelling a number (`ResponseParameters['200']`) included.
    if (Array.isArray(v)) return v.some(named);
    return Object.entries(v).some(([k, x]) => memberKey(k) === name || named(x));
  };
  return inputs.some((line) => named((JSON.parse(line) as [string, unknown])[1]));
}

/** The command inputs of the five `update(next, prev)` runs a pair compares. */
export interface CombinedRuns {
  /** `update(full - B, full)`: B removed alone. */
  soloRemoved: readonly string[];
  /** `update(full - B, full - B)`: B never declared. */
  soloKept: readonly string[];
  /** `soloRemoved` with A's scalar leaves varied on both sides: A unchanged, its values not. */
  soloVaried: readonly string[];
  /** `update(full - A - B, full)`: A and B removed together. */
  combinedRemoved: readonly string[];
  /** `update(full - A - B, full - B)`: A removed alone, from a bag that never had B. */
  combinedKept: readonly string[];
  /** `full - A - B`, the template of the combined removal: its scalar leaves are kept, not reset. */
  combinedBag?: unknown;
  /** B's path in the bag: its struct and its name scope the derived verdicts. */
  b?: ReadonlyArray<string | number>;
  /** B's registered wire renames (`sdk-wire-member-renames.ts`), spelled as the wire does. */
  bWireNames?: readonly string[];
  /** A's paths (one, or every other member of B's struct). */
  a?: ReadonlyArray<ReadonlyArray<string | number>>;
  /**
   * `update(full - A - B, full - A)`: B removed from a bag that never had A.
   * Run only for a pair already flagged; without it no member is taken for
   * an option of A's call.
   */
  soloWithoutA?: readonly string[];
}

/**
 * The scalar members directly in B's struct in the combined template, as
 * `<memberKey>\t<value>`, the value as a string (a template spells `"5000"`
 * where the wire sends `5000`). Only B's own struct: a same-named leaf
 * elsewhere in the template is not the member that moved.
 */
function keptSiblings(runs: CombinedRuns): Set<string> {
  const out = new Set<string>();
  if (runs.b === undefined) return out;
  let node: unknown = runs.combinedBag;
  for (const seg of runs.b.slice(0, -1)) {
    if (node === null || typeof node !== 'object') return out;
    node = (node as Record<string | number, unknown>)[seg];
  }
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return out;
  for (const [k, v] of Object.entries(node)) {
    if (v === null || typeof v !== 'object') out.add(`${memberKey(k)}\t${String(v)}`);
  }
  return out;
}

/** A member name as both a template and an SDK spell it: case and separators dropped. */
const memberKey = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * The skipped members whose absence the single-removal verdicts already
 * account for (go-to-k/cdkd#8241), dropped from `missing`: what is left is
 * a member of B's reset the combined removal does not send.
 *
 * - A's call: the member rides the same request as one of A's values (an
 *   attribute's `Value` beside its `Key`, a policy's lockout flag), A's
 *   removal makes no request of that command at all, with B or without it
 *   (its own verdict is the removal-reset ledger's), and B's removal from a
 *   bag that never had A makes none either (`soloWithoutA`): B needs the
 *   call only for A.
 * - A's own value: an empty container (`{}` / `[]`, which no variation can
 *   vary) named like A, under no member named like B, that B's removal from
 *   a bag without A does not send.
 * - A kept member re-shaped: the value is one a scalar member directly in
 *   B's struct still declares in the combined template, and the combined
 *   removal sends that member name and value at another location (a
 *   lifecycle filter's remaining member moved out of `And`). Never a member
 *   under one named like B.
 */
function unexplained(missing: Units, runs: CombinedRuns): Units {
  const split = (unit: string) => unit.split('\t') as [string, string, string];
  const sent = requestUnits(runs.combinedRemoved);
  // The commands either removal of A sends: with B (combined) or without it.
  const sentCommands = new Set(
    [...sent.keys(), ...requestUnits(runs.combinedKept).keys()].map((u) => split(u)[0])
  );
  // Each solo-removal leaf (indexed) -> its unit (indices as `*`).
  const leavesOf = (line: string): Map<string, string> => {
    const [command, input] = JSON.parse(line) as [string, unknown];
    const out: string[] = [];
    leaves(input, [], out, true);
    return new Map(
      out.map((leaf) => {
        const [location, value] = leaf.split('\t') as [string, string];
        const starred = (JSON.parse(location) as (string | number)[]).map((seg) =>
          typeof seg === 'number' ? '*' : seg
        );
        return [leaf, `${command}\t${JSON.stringify(starred)}\t${value}`];
      })
    );
  };
  const solo = runs.soloRemoved.map(leavesOf);
  // The solo removal's requests that carry A's values: those its variation changes.
  const aRequests = new Set<number>();
  if (runs.soloRemoved.length === runs.soloVaried.length) {
    runs.soloVaried.forEach((line, i) => {
      const varied = leavesOf(line);
      if ([...solo[i]!.keys()].some((leaf) => !varied.has(leaf))) aRequests.add(i);
    });
  }
  const kept = keptSiblings(runs);
  const aNames = new Set(
    (runs.a ?? []).map((path) => memberKey(String(path[path.length - 1])))
  );
  // B's names on the wire: its own, plus every registered rename.
  const bNames = new Set(
    [...(runs.b === undefined ? [] : [String(runs.b[runs.b.length - 1])]), ...(runs.bWireNames ?? [])].map(
      memberKey
    )
  );
  const isB = (seg: string | number): boolean => typeof seg === 'string' && bNames.has(memberKey(seg));
  // What B's removal from a bag without A sends: what B needs on its own.
  const bAlone = runs.soloWithoutA === undefined ? undefined : requestUnits(runs.soloWithoutA);
  // Commands B's removal sends from a bag that never had A: B's own need.
  const bAloneCommands =
    runs.soloWithoutA === undefined
      ? undefined
      : new Set([...requestUnits(runs.soloWithoutA).keys()].map((u) => split(u)[0]));
  const out: Units = new Map();
  for (const [unit, n] of missing) {
    const [command, location, value] = split(unit);
    const names = (JSON.parse(location) as (string | number)[]).filter(
      (seg): seg is string => typeof seg === 'string'
    );
    const name = names.length > 0 ? memberKey(names[names.length - 1]!) : undefined;
    const at = solo.flatMap((m, i) => ([...m.values()].includes(unit) ? [i] : []));
    const ofACall =
      bAloneCommands !== undefined &&
      !bAloneCommands.has(command) &&
      !sentCommands.has(command) &&
      at.some((i) => aRequests.has(i));
    // Moved, not reset: never under B, and the combined removal sends the
    // same member name and value at another location.
    const segments = JSON.parse(location) as (string | number)[];
    const underB = segments.some(isB);
    const reshaped =
      name !== undefined &&
      !underB &&
      kept.has(`${name}\t${String(JSON.parse(value) as unknown)}`) &&
      [...sent.keys()].some((u) => {
        const [c, l, v] = split(u);
        if (c !== command || l === location || v !== value) return false;
        const s2 = (JSON.parse(l) as (string | number)[]).filter(
          (seg): seg is string => typeof seg === 'string'
        );
        return s2.length > 0 && memberKey(s2[s2.length - 1]!) === name;
      });
    // A's own empty value: an empty container (which no variation can vary)
    // named like A, under no member named like B, that B's removal from a
    // bag without A does not send.
    const ofAName =
      name !== undefined &&
      aNames.has(name) &&
      (value === '{}' || value === '[]') &&
      !(JSON.parse(location) as (string | number)[]).some(
        isB
      ) &&
      bAlone !== undefined &&
      !bAlone.has(unit);
    if (!ofACall && !reshaped && !ofAName) out.set(unit, n);
  }
  return out;
}

/**
 * The request members B's solo removal targets that the combined removal
 * lacks (`command location value`, one per missing occurrence); empty when
 * the combined removal sends B's reset, or B's removal targets nothing.
 *
 * B's solo removal adds what `soloRemoved` sends over `soloKept`. Where that
 * is a whole-resource request the kept side never sends, it also carries A's
 * values and the rest of the resource, so two parts are taken out: A's own
 * members (those that change when A's values change, `soloVaried`), and
 * whatever the removal of A alone sends anyway (`combinedKept`). An explicit
 * reset value or call is what is left. What A's removal alone sends too is
 * not owed twice, but it is owed once: the combined removal must still send
 * it.
 */
export function skippedResetUnits(runs: CombinedRuns): string[] {
  const removed = requestUnits(runs.soloRemoved);
  // By index: a list of enum values each varied to the next holds the same
  // values, in other positions.
  const ofA = unindexed(
    minus(requestUnits(runs.soloRemoved, true), requestUnits(runs.soloVaried, true))
  );
  const kept = requestUnits(runs.combinedKept);
  const own = minus(minus(removed, requestUnits(runs.soloKept)), ofA);
  const targeted = minus(own, kept);
  const combined = minus(requestUnits(runs.combinedRemoved), kept);
  // A reset A's removal sends too still has to be sent once both are removed
  // (go-to-k/cdkd#8241): a rebuild either removal triggers alone is skipped
  // when the two together trigger neither.
  const shared = minus(own, targeted);
  const missing = minus(targeted, combined);
  for (const [unit, n] of minus(shared, requestUnits(runs.combinedRemoved))) add(missing, unit, n);
  // Request identity: each request of B's solo removal must have its own
  // members sent TOGETHER by one combined request. Two resets of one value
  // (two role ARNs reset to '') are otherwise one unit, and a combined
  // removal sending the value once passes for both.
  const combinedLines = runs.combinedRemoved.map((line) => requestUnits([line]));
  for (const line of runs.soloRemoved) {
    const lineOwn = new Map<string, number>();
    for (const [unit, n] of requestUnits([line])) {
      const k = Math.min(n, own.get(unit) ?? 0);
      if (k > 0) lineOwn.set(unit, k);
    }
    if (lineOwn.size === 0) continue;
    let best = lineOwn;
    for (const sent of combinedLines) {
      const lack = minus(lineOwn, sent);
      if (total(lack) < total(best)) best = lack;
    }
    for (const [unit, n] of best) missing.set(unit, Math.max(n, missing.get(unit) ?? 0));
  }
  return [...unexplained(missing, runs)].flatMap(([unit, n]) =>
    Array<string>(n).fill(unit.replaceAll('\t', ' '))
  );
}

/** How many times each member occurs in `units`. */
function counted(units: readonly string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const unit of units) out.set(unit, (out.get(unit) ?? 0) + 1);
  return out;
}

/**
 * The flagged pairs of `resourceType` this file does not account for: a pair
 * with no row (all its members), or a row's pair skipping a member more times
 * than the row pins it (each surplus occurrence). `skips` is a multiset: a
 * member pinned once and skipped twice is a second skip.
 */
export function unpinnedCombinedRemovals(
  resourceType: string,
  flagged: Readonly<Record<string, readonly string[]>>
): Record<string, string[]> {
  const rows = COMBINED_REMOVALS[resourceType] ?? {};
  const out: Record<string, string[]> = {};
  for (const [key, units] of Object.entries(flagged)) {
    const pinned = counted(Object.hasOwn(rows, key) ? rows[key]!.skips : []);
    const extra = [...counted(units)].flatMap(([unit, n]) =>
      Array<string>(Math.max(0, n - (pinned.get(unit) ?? 0))).fill(unit)
    );
    if (extra.length > 0) out[key] = extra;
  }
  return out;
}

/**
 * Fold one bag's flagged pairs into `seen`: per pair, each member's highest
 * count in any one bag.
 */
export function noteCombinedRemovals(
  seen: Map<string, Map<string, number>>,
  flagged: Readonly<Record<string, readonly string[]>>
): void {
  for (const [key, units] of Object.entries(flagged)) {
    const most = seen.get(key) ?? new Map<string, number>();
    for (const [unit, n] of counted(units)) most.set(unit, Math.max(n, most.get(unit) ?? 0));
    seen.set(key, most);
  }
}

/**
 * The rows of `resourceType` no bag needs any more, given each pair's member
 * counts (`noteCombinedRemovals`): a row whose pair nobody flags (all its
 * pins), or pinned occurrences no bag reaches.
 */
export function staleCombinedRemovals(
  resourceType: string,
  seen: ReadonlyMap<string, ReadonlyMap<string, number>>
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [key, row] of Object.entries(COMBINED_REMOVALS[resourceType] ?? {})) {
    const most = seen.get(key);
    const stale = [...counted(row.skips)].flatMap(([unit, n]) =>
      Array<string>(Math.max(0, n - (most?.get(unit) ?? 0))).fill(unit)
    );
    if (stale.length > 0 || most === undefined) {
      out[key] = stale.length > 0 ? stale : ['(no members)'];
    }
  }
  return out;
}

/** The failure for flagged pairs of `resourceType` this file does not account for. */
export function unrecordedCombinedRemovalMessage(
  resourceType: string,
  flagged: Readonly<Record<string, readonly string[]>>
): string {
  const pairs = Object.entries(flagged)
    .map(([key, units]) => `${key} (skips ${units.join('; ')})`)
    .join(', ');
  return (
    `${resourceType}: removing these properties together skips a reset the second one sends when ` +
    `removed alone: ${pairs}. ${COMBINED_REMOVAL_LEDGER_FILE} has no row pinning these members. ` +
    'Measure what CloudFormation does on the combined removal (set both, deploy with both ' +
    "removed, read the second one's live value); send the reset where it resets, else add or " +
    "extend the row `'<A>+<B>': { evidence: '#<issue>', skips: [...] }` under the type " +
    '(go-to-k/cdkd#7683, the shape of #7677).'
  );
}

/** Resource type -> `<A>+<B>` -> why B's reset is skipped beside A's removal, and what is. */
export const COMBINED_REMOVALS: Record<string, Record<string, CombinedRow>> = {
  'AWS::Route53::RecordSetGroup': {
    'RecordSets.*.{others}+RecordSets.*.MultiValueAnswer': {
      evidence: `${BY_DESIGN}the removed members include SetIdentifier, the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.SetIdentifier+RecordSets.*.MultiValueAnswer': {
      evidence: `${BY_DESIGN}SetIdentifier is the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.{others}+RecordSets.*.AZAffinity': {
      evidence: `${BY_DESIGN}the removed members include SetIdentifier, the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.SetIdentifier+RecordSets.*.AZAffinity': {
      evidence: `${BY_DESIGN}SetIdentifier is the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.{others}+RecordSets.*.CidrRoutingConfig': {
      evidence: `${BY_DESIGN}the removed members include SetIdentifier, the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.SetIdentifier+RecordSets.*.CidrRoutingConfig': {
      evidence: `${BY_DESIGN}SetIdentifier is the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.SetIdentifier+RecordSets.*.GeoProximityLocation.LocalZoneGroup': {
      evidence: `${BY_DESIGN}SetIdentifier is the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.SetIdentifier+RecordSets.*.GeoProximityLocation.Coordinates': {
      evidence: `${BY_DESIGN}SetIdentifier is the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.{others}+RecordSets.*.GeoProximityLocation': {
      evidence: `${BY_DESIGN}the removed members include SetIdentifier, the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.SetIdentifier+RecordSets.*.GeoProximityLocation': {
      evidence: `${BY_DESIGN}SetIdentifier is the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.SetIdentifier+RecordSets.*.GeoLocation.ContinentCode': {
      evidence: `${BY_DESIGN}SetIdentifier is the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.{others}+RecordSets.*.GeoLocation': {
      evidence: `${BY_DESIGN}the removed members include SetIdentifier, the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.SetIdentifier+RecordSets.*.GeoLocation': {
      evidence: `${BY_DESIGN}SetIdentifier is the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.{others}+RecordSets.*.Failover': {
      evidence: `${BY_DESIGN}the removed members include SetIdentifier, the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.SetIdentifier+RecordSets.*.Failover': {
      evidence: `${BY_DESIGN}SetIdentifier is the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.{others}+RecordSets.*.Region': {
      evidence: `${BY_DESIGN}the removed members include SetIdentifier, the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.SetIdentifier+RecordSets.*.Region': {
      evidence: `${BY_DESIGN}SetIdentifier is the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.{others}+RecordSets.*.HealthCheckId': {
      evidence: `${BY_DESIGN}the removed members include SetIdentifier, the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.SetIdentifier+RecordSets.*.HealthCheckId': {
      evidence: `${BY_DESIGN}SetIdentifier is the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.{others}+RecordSets.*.Weight': {
      evidence: `${BY_DESIGN}the removed members include SetIdentifier, the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.SetIdentifier+RecordSets.*.Weight': {
      evidence: `${BY_DESIGN}SetIdentifier is the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.{others}+RecordSets.*.ResourceRecords': {
      evidence: `${BY_DESIGN}the removed members include SetIdentifier, the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.SetIdentifier+RecordSets.*.ResourceRecords': {
      evidence: `${BY_DESIGN}SetIdentifier is the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.{others}+RecordSets.*.TTL': {
      evidence: `${BY_DESIGN}the removed members include SetIdentifier, the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
    'RecordSets.*.SetIdentifier+RecordSets.*.TTL': {
      evidence: `${BY_DESIGN}SetIdentifier is the record's identity: the record is replaced (DELETE then CREATE), so B's change rides the CREATE, not an UPSERT`,
      skips: [
        'ChangeResourceRecordSetsCommand ["ChangeBatch","Changes","*","Action"] "UPSERT"',
      ],
    },
  },
  'AWS::ApiGateway::Stage': {
    'MethodSettings.*.{others}+MethodSettings.*.HttpMethod': {
      evidence: `${BY_DESIGN}the skipped members are the removed settings' own patches, re-asserted under the setting's new key once HttpMethod (part of the key) is removed`,
      skips: [
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
      ],
    },
    'MethodSettings.*.{others}+MethodSettings.*.ResourcePath': {
      evidence: `${BY_DESIGN}the skipped members are the removed settings' own patches, re-asserted under the setting's new key once ResourcePath (part of the key) is removed`,
      skips: [
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
      ],
    },
    'MethodSettings.*.CacheDataEncrypted+MethodSettings.*.HttpMethod': {
      evidence: `${BY_DESIGN}the skipped path is the removed CacheDataEncrypted's own patch, re-asserted under the setting's new key once HttpMethod (part of the key) is removed`,
      skips: [
        'UpdateStageCommand ["patchOperations","*","path"] "/~1pets/*/caching/dataEncrypted"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
      ],
    },
    'MethodSettings.*.CacheDataEncrypted+MethodSettings.*.ResourcePath': {
      evidence: `${BY_DESIGN}the skipped path is the removed CacheDataEncrypted's own patch, re-asserted under the setting's new key once ResourcePath (part of the key) is removed`,
      skips: [
        'UpdateStageCommand ["patchOperations","*","path"] "/*/GET/caching/dataEncrypted"',
        'UpdateStageCommand ["patchOperations","*","path"] "/*/POST/caching/dataEncrypted"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
      ],
    },
    'MethodSettings.*.CacheTtlInSeconds+MethodSettings.*.HttpMethod': {
      evidence: `${BY_DESIGN}the skipped path is the removed CacheTtlInSeconds's own patch, re-asserted under the setting's new key once HttpMethod (part of the key) is removed`,
      skips: [
        'UpdateStageCommand ["patchOperations","*","path"] "/~1pets/*/caching/ttlInSeconds"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
      ],
    },
    'MethodSettings.*.CacheTtlInSeconds+MethodSettings.*.ResourcePath': {
      evidence: `${BY_DESIGN}the skipped path is the removed CacheTtlInSeconds's own patch, re-asserted under the setting's new key once ResourcePath (part of the key) is removed`,
      skips: [
        'UpdateStageCommand ["patchOperations","*","path"] "/*/GET/caching/ttlInSeconds"',
        'UpdateStageCommand ["patchOperations","*","path"] "/*/POST/caching/ttlInSeconds"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
      ],
    },
    'MethodSettings.*.CachingEnabled+MethodSettings.*.HttpMethod': {
      evidence: `${BY_DESIGN}the skipped path is the removed CachingEnabled's own patch, re-asserted under the setting's new key once HttpMethod (part of the key) is removed`,
      skips: [
        'UpdateStageCommand ["patchOperations","*","path"] "/~1pets/*/caching/enabled"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
      ],
    },
    'MethodSettings.*.CachingEnabled+MethodSettings.*.ResourcePath': {
      evidence: `${BY_DESIGN}the skipped path is the removed CachingEnabled's own patch, re-asserted under the setting's new key once ResourcePath (part of the key) is removed`,
      skips: [
        'UpdateStageCommand ["patchOperations","*","path"] "/*/GET/caching/enabled"',
        'UpdateStageCommand ["patchOperations","*","path"] "/*/POST/caching/enabled"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
      ],
    },
    'MethodSettings.*.DataTraceEnabled+MethodSettings.*.HttpMethod': {
      evidence: `${BY_DESIGN}the skipped path is the removed DataTraceEnabled's own patch, re-asserted under the setting's new key once HttpMethod (part of the key) is removed`,
      skips: [
        'UpdateStageCommand ["patchOperations","*","path"] "/~1pets/*/logging/dataTrace"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
      ],
    },
    'MethodSettings.*.DataTraceEnabled+MethodSettings.*.ResourcePath': {
      evidence: `${BY_DESIGN}the skipped path is the removed DataTraceEnabled's own patch, re-asserted under the setting's new key once ResourcePath (part of the key) is removed`,
      skips: [
        'UpdateStageCommand ["patchOperations","*","path"] "/*/GET/logging/dataTrace"',
        'UpdateStageCommand ["patchOperations","*","path"] "/*/POST/logging/dataTrace"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
      ],
    },
    'MethodSettings.*.LoggingLevel+MethodSettings.*.HttpMethod': {
      evidence: `${BY_DESIGN}the skipped path is the removed LoggingLevel's own patch, re-asserted under the setting's new key once HttpMethod (part of the key) is removed`,
      skips: [
        'UpdateStageCommand ["patchOperations","*","path"] "/~1pets/*/logging/loglevel"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
      ],
    },
    'MethodSettings.*.LoggingLevel+MethodSettings.*.ResourcePath': {
      evidence: `${BY_DESIGN}the skipped path is the removed LoggingLevel's own patch, re-asserted under the setting's new key once ResourcePath (part of the key) is removed`,
      skips: [
        'UpdateStageCommand ["patchOperations","*","path"] "/*/GET/logging/loglevel"',
        'UpdateStageCommand ["patchOperations","*","path"] "/*/POST/logging/loglevel"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
      ],
    },
    'MethodSettings.*.MetricsEnabled+MethodSettings.*.HttpMethod': {
      evidence: `${BY_DESIGN}the skipped path is the removed MetricsEnabled's own patch, re-asserted under the setting's new key once HttpMethod (part of the key) is removed`,
      skips: [
        'UpdateStageCommand ["patchOperations","*","path"] "/~1pets/*/metrics/enabled"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
      ],
    },
    'MethodSettings.*.MetricsEnabled+MethodSettings.*.ResourcePath': {
      evidence: `${BY_DESIGN}the skipped path is the removed MetricsEnabled's own patch, re-asserted under the setting's new key once ResourcePath (part of the key) is removed`,
      skips: [
        'UpdateStageCommand ["patchOperations","*","path"] "/*/GET/metrics/enabled"',
        'UpdateStageCommand ["patchOperations","*","path"] "/*/POST/metrics/enabled"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
      ],
    },
    'MethodSettings.*.ThrottlingBurstLimit+MethodSettings.*.HttpMethod': {
      evidence: `${BY_DESIGN}the skipped path is the removed ThrottlingBurstLimit's own patch, re-asserted under the setting's new key once HttpMethod (part of the key) is removed`,
      skips: [
        'UpdateStageCommand ["patchOperations","*","path"] "/~1pets/*/throttling/burstLimit"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
      ],
    },
    'MethodSettings.*.ThrottlingBurstLimit+MethodSettings.*.ResourcePath': {
      evidence: `${BY_DESIGN}the skipped path is the removed ThrottlingBurstLimit's own patch, re-asserted under the setting's new key once ResourcePath (part of the key) is removed`,
      skips: [
        'UpdateStageCommand ["patchOperations","*","path"] "/*/GET/throttling/burstLimit"',
        'UpdateStageCommand ["patchOperations","*","path"] "/*/POST/throttling/burstLimit"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
      ],
    },
    'MethodSettings.*.ThrottlingRateLimit+MethodSettings.*.HttpMethod': {
      evidence: `${BY_DESIGN}the skipped path is the removed ThrottlingRateLimit's own patch, re-asserted under the setting's new key once HttpMethod (part of the key) is removed`,
      skips: [
        'UpdateStageCommand ["patchOperations","*","path"] "/~1pets/*/throttling/rateLimit"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
      ],
    },
    'MethodSettings.*.ThrottlingRateLimit+MethodSettings.*.ResourcePath': {
      evidence: `${BY_DESIGN}the skipped path is the removed ThrottlingRateLimit's own patch, re-asserted under the setting's new key once ResourcePath (part of the key) is removed`,
      skips: [
        'UpdateStageCommand ["patchOperations","*","path"] "/*/GET/throttling/rateLimit"',
        'UpdateStageCommand ["patchOperations","*","path"] "/*/POST/throttling/rateLimit"',
        'UpdateStageCommand ["patchOperations","*","op"] "replace"',
      ],
    },
  },
  'AWS::ApiGateway::RestApi': {
    'Body+FailOnWarnings': {
      evidence: `${BY_DESIGN}FailOnWarnings is an option of the Body import; with no Body there is no import, so no /name patch re-asserting Name after it`,
      skips: [
        'UpdateRestApiCommand ["restApiId"] "api-1"',
        'UpdateRestApiCommand ["patchOperations","*","op"] "replace"',
        'UpdateRestApiCommand ["patchOperations","*","path"] "/name"',
        'UpdateRestApiCommand ["patchOperations","*","value"] "api"',
      ],
    },
    'Body+Mode': {
      evidence: `${BY_DESIGN}Mode is an option of the Body import; with no Body there is no import, so no /name patch re-asserting Name after it`,
      skips: [
        'UpdateRestApiCommand ["restApiId"] "api-1"',
        'UpdateRestApiCommand ["patchOperations","*","op"] "replace"',
        'UpdateRestApiCommand ["patchOperations","*","path"] "/name"',
        'UpdateRestApiCommand ["patchOperations","*","value"] "api"',
      ],
    },
    'Body+Parameters': {
      evidence: `${BY_DESIGN}Parameters is an option of the Body import; with no Body there is no import, so no /name patch re-asserting Name after it`,
      skips: [
        'UpdateRestApiCommand ["restApiId"] "api-1"',
        'UpdateRestApiCommand ["patchOperations","*","op"] "replace"',
        'UpdateRestApiCommand ["patchOperations","*","path"] "/name"',
        'UpdateRestApiCommand ["patchOperations","*","value"] "api"',
      ],
    },
  },
  'AWS::CloudFront::Distribution': {
    'DistributionConfig.CacheBehaviors.*.LambdaFunctionAssociations.*.EventType+DistributionConfig.CacheBehaviors.*.LambdaFunctionAssociations.*.IncludeBody': {
      evidence: `${BY_DESIGN}an omitted IncludeBody keeps the live association's value matched by EventType (#7742); with EventType removed nothing matches, and CloudFront refuses an association without one`,
      skips: [
        'UpdateDistributionCommand ["DistributionConfig","CacheBehaviors","Items","*","LambdaFunctionAssociations","Items","*","IncludeBody"] true',
      ],
    },
    'DistributionConfig.CacheBehaviors.*.LambdaFunctionAssociations.*.{others}+DistributionConfig.CacheBehaviors.*.LambdaFunctionAssociations.*.IncludeBody': {
      evidence: `${BY_DESIGN}an omitted IncludeBody keeps the live association's value matched by EventType (#7742); with EventType removed nothing matches, and CloudFront refuses an association without one`,
      skips: [
        'UpdateDistributionCommand ["DistributionConfig","CacheBehaviors","Items","*","LambdaFunctionAssociations","Items","*","IncludeBody"] true',
      ],
    },
    'DistributionConfig.DefaultCacheBehavior.LambdaFunctionAssociations.*.EventType+DistributionConfig.DefaultCacheBehavior.LambdaFunctionAssociations.*.IncludeBody': {
      evidence: `${BY_DESIGN}an omitted IncludeBody keeps the live association's value matched by EventType (#7742); with EventType removed nothing matches, and CloudFront refuses an association without one`,
      skips: [
        'UpdateDistributionCommand ["DistributionConfig","DefaultCacheBehavior","LambdaFunctionAssociations","Items","*","IncludeBody"] true',
      ],
    },
    'DistributionConfig.DefaultCacheBehavior.LambdaFunctionAssociations.*.{others}+DistributionConfig.DefaultCacheBehavior.LambdaFunctionAssociations.*.IncludeBody': {
      evidence: `${BY_DESIGN}an omitted IncludeBody keeps the live association's value matched by EventType (#7742); with EventType removed nothing matches, and CloudFront refuses an association without one`,
      skips: [
        'UpdateDistributionCommand ["DistributionConfig","DefaultCacheBehavior","LambdaFunctionAssociations","Items","*","IncludeBody"] true',
      ],
    },
  },
  'AWS::CodeBuild::Project': {
    // Visibility and ResourceAccessRole ride one UpdateProjectVisibility; the
    // skipped member is the partner's own value, which the struct-wide
    // variation cannot strip (a refused variation strips nothing).
    '{others}+Visibility': {
      evidence: `${BY_DESIGN}the skipped resourceAccessRole is the removed ResourceAccessRole's own value, sent beside the visibility reset`,
      skips: ['UpdateProjectVisibilityCommand ["resourceAccessRole"] "arn:aws:iam::123456789012:role/cb"'],
    },
    '{others}+ResourceAccessRole': {
      evidence: `${BY_DESIGN}the skipped projectVisibility is the removed Visibility's own value, sent beside the role reset`,
      skips: ['UpdateProjectVisibilityCommand ["projectVisibility"] "PUBLIC_READ"'],
    },
  },
  'AWS::DynamoDB::GlobalTable': {
    // The replica stream's tags live on the stream ARN; the removed
    // StreamSpecification disables the stream (#7538), leaving none to untag.
    'StreamSpecification+Replicas.*.ReplicaStreamSpecification': {
      evidence: `${BY_DESIGN}the removed StreamSpecification disables the stream, so no stream is left to untag`,
      skips: [
        'UntagResourceCommand ["ResourceArn"] "arn:aws:dynamodb:us-east-1:123456789012:table/gt/stream/2026-01-01T00:00:00.000"',
        'UntagResourceCommand ["TagKeys","*"] "s1"',
        'UntagResourceCommand ["TagKeys","*"] "s2"',
      ],
    },
    'StreamSpecification+Replicas.*.ReplicaStreamSpecification.Tags': {
      evidence: `${BY_DESIGN}the removed StreamSpecification disables the stream, so no stream is left to untag`,
      skips: [
        'UntagResourceCommand ["ResourceArn"] "arn:aws:dynamodb:us-east-1:123456789012:table/gt/stream/2026-01-01T00:00:00.000"',
        'UntagResourceCommand ["TagKeys","*"] "s1"',
        'UntagResourceCommand ["TagKeys","*"] "s2"',
      ],
    },
  },
  'AWS::DynamoDB::Table': {
    // Both ceilings removed while the block stays (`OnDemandThroughput: {}`):
    // a declared block with no readable member is not a removal statement,
    // so neither `-1` is sent (`onDemandCeilingRemovals`, decided in #3401's
    // code review, finding 4). Removing the whole block resets both.
    'OnDemandThroughput.MaxReadRequestUnits+OnDemandThroughput.MaxWriteRequestUnits': {
      evidence: '#3401',
      skips: ['UpdateTableCommand ["OnDemandThroughput","MaxWriteRequestUnits"] -1'],
    },
    'OnDemandThroughput.MaxWriteRequestUnits+OnDemandThroughput.MaxReadRequestUnits': {
      evidence: '#3401',
      skips: ['UpdateTableCommand ["OnDemandThroughput","MaxReadRequestUnits"] -1'],
    },
  },
  'AWS::EC2::SecurityGroup': {
    'SecurityGroupEgress.*.CidrIp+SecurityGroupEgress.*.ToPort': {
      evidence: `${BY_DESIGN}the removed CidrIp is the rule's source: without it the re-authorized rule names no source, which EC2 refuses, so nothing of the source is sent`,
      skips: [
        'AuthorizeSecurityGroupEgressCommand ["IpPermissions","*","IpRanges","*","Description"] "e"',
      ],
    },
    'SecurityGroupEgress.*.CidrIp+SecurityGroupEgress.*.FromPort': {
      evidence: `${BY_DESIGN}the removed CidrIp is the rule's source: without it the re-authorized rule names no source, which EC2 refuses, so nothing of the source is sent`,
      skips: [
        'AuthorizeSecurityGroupEgressCommand ["IpPermissions","*","IpRanges","*","Description"] "e"',
      ],
    },
    'SecurityGroupIngress.*.SourceSecurityGroupId+SecurityGroupIngress.*.ToPort': {
      evidence: `${BY_DESIGN}the removed SourceSecurityGroupId is the rule's source: without it the re-authorized rule names no source, which EC2 refuses, so nothing of the source is sent`,
      skips: [
        'AuthorizeSecurityGroupIngressCommand ["IpPermissions","*","UserIdGroupPairs","*","UserId"] "123456789012"',
      ],
    },
    'SecurityGroupIngress.*.SourceSecurityGroupId+SecurityGroupIngress.*.FromPort': {
      evidence: `${BY_DESIGN}the removed SourceSecurityGroupId is the rule's source: without it the re-authorized rule names no source, which EC2 refuses, so nothing of the source is sent`,
      skips: [
        'AuthorizeSecurityGroupIngressCommand ["IpPermissions","*","UserIdGroupPairs","*","UserId"] "123456789012"',
      ],
    },
    'SecurityGroupIngress.*.CidrIp+SecurityGroupIngress.*.ToPort': {
      evidence: `${BY_DESIGN}the removed CidrIp is the rule's source: without it the re-authorized rule names no source, which EC2 refuses, so nothing of the source is sent`,
      skips: [
        'AuthorizeSecurityGroupIngressCommand ["IpPermissions","*","IpRanges","*","Description"] "a"',
      ],
    },
    'SecurityGroupIngress.*.CidrIp+SecurityGroupIngress.*.FromPort': {
      evidence: `${BY_DESIGN}the removed CidrIp is the rule's source: without it the re-authorized rule names no source, which EC2 refuses, so nothing of the source is sent`,
      skips: [
        'AuthorizeSecurityGroupIngressCommand ["IpPermissions","*","IpRanges","*","Description"] "a"',
      ],
    },
    'SecurityGroupEgress.*.CidrIp+SecurityGroupEgress.*.Description': {
      evidence: `${BY_DESIGN}the removed CidrIp changes the rule's identity, so the rule is replaced and the new one carries no description to reset`,
      skips: [
        'UpdateSecurityGroupRuleDescriptionsEgressCommand ["GroupId"] "sg-1"',
        'UpdateSecurityGroupRuleDescriptionsEgressCommand ["IpPermissions","*","IpProtocol"] "tcp"',
        'UpdateSecurityGroupRuleDescriptionsEgressCommand ["IpPermissions","*","FromPort"] 80',
        'UpdateSecurityGroupRuleDescriptionsEgressCommand ["IpPermissions","*","ToPort"] 80',
      ],
    },
    'SecurityGroupEgress.*.FromPort+SecurityGroupEgress.*.Description': {
      evidence: `${BY_DESIGN}the removed FromPort changes the rule's identity, so the rule is replaced and the new one carries no description to reset`,
      skips: [
        'UpdateSecurityGroupRuleDescriptionsEgressCommand ["GroupId"] "sg-1"',
        'UpdateSecurityGroupRuleDescriptionsEgressCommand ["IpPermissions","*","IpRanges","*","CidrIp"] "10.0.0.0/8"',
        'UpdateSecurityGroupRuleDescriptionsEgressCommand ["IpPermissions","*","IpProtocol"] "tcp"',
        'UpdateSecurityGroupRuleDescriptionsEgressCommand ["IpPermissions","*","ToPort"] 80',
      ],
    },
    'SecurityGroupEgress.*.ToPort+SecurityGroupEgress.*.Description': {
      evidence: `${BY_DESIGN}the removed ToPort changes the rule's identity, so the rule is replaced and the new one carries no description to reset`,
      skips: [
        'UpdateSecurityGroupRuleDescriptionsEgressCommand ["GroupId"] "sg-1"',
        'UpdateSecurityGroupRuleDescriptionsEgressCommand ["IpPermissions","*","IpRanges","*","CidrIp"] "10.0.0.0/8"',
        'UpdateSecurityGroupRuleDescriptionsEgressCommand ["IpPermissions","*","IpProtocol"] "tcp"',
        'UpdateSecurityGroupRuleDescriptionsEgressCommand ["IpPermissions","*","FromPort"] 80',
      ],
    },
    'SecurityGroupEgress.*.{others}+SecurityGroupEgress.*.Description': {
      evidence: `${BY_DESIGN}the removed members change the rule's identity, so the rule is replaced and the new one carries no description to reset`,
      skips: [
        'UpdateSecurityGroupRuleDescriptionsEgressCommand ["GroupId"] "sg-1"',
        'UpdateSecurityGroupRuleDescriptionsEgressCommand ["IpPermissions","*","IpProtocol"] "tcp"',
      ],
    },
    'SecurityGroupIngress.*.CidrIp+SecurityGroupIngress.*.Description': {
      evidence: `${BY_DESIGN}the removed CidrIp changes the rule's identity, so the rule is replaced and the new one carries no description to reset`,
      skips: [
        'UpdateSecurityGroupRuleDescriptionsIngressCommand ["GroupId"] "sg-1"',
        'UpdateSecurityGroupRuleDescriptionsIngressCommand ["IpPermissions","*","IpProtocol"] "tcp"',
        'UpdateSecurityGroupRuleDescriptionsIngressCommand ["IpPermissions","*","FromPort"] 80',
        'UpdateSecurityGroupRuleDescriptionsIngressCommand ["IpPermissions","*","ToPort"] 80',
      ],
    },
    'SecurityGroupIngress.*.FromPort+SecurityGroupIngress.*.Description': {
      evidence: `${BY_DESIGN}the removed FromPort changes the rule's identity, so the rule is replaced and the new one carries no description to reset`,
      skips: [
        'UpdateSecurityGroupRuleDescriptionsIngressCommand ["GroupId"] "sg-1"',
        'UpdateSecurityGroupRuleDescriptionsIngressCommand ["IpPermissions","*","IpRanges","*","CidrIp"] "10.0.0.0/8"',
        'UpdateSecurityGroupRuleDescriptionsIngressCommand ["IpPermissions","*","IpProtocol"] "tcp"',
        'UpdateSecurityGroupRuleDescriptionsIngressCommand ["IpPermissions","*","ToPort"] 80',
      ],
    },
    'SecurityGroupIngress.*.ToPort+SecurityGroupIngress.*.Description': {
      evidence: `${BY_DESIGN}the removed ToPort changes the rule's identity, so the rule is replaced and the new one carries no description to reset`,
      skips: [
        'UpdateSecurityGroupRuleDescriptionsIngressCommand ["GroupId"] "sg-1"',
        'UpdateSecurityGroupRuleDescriptionsIngressCommand ["IpPermissions","*","IpRanges","*","CidrIp"] "10.0.0.0/8"',
        'UpdateSecurityGroupRuleDescriptionsIngressCommand ["IpPermissions","*","IpProtocol"] "tcp"',
        'UpdateSecurityGroupRuleDescriptionsIngressCommand ["IpPermissions","*","FromPort"] 80',
      ],
    },
    'SecurityGroupIngress.*.{others}+SecurityGroupIngress.*.Description': {
      evidence: `${BY_DESIGN}the removed members change the rule's identity, so the rule is replaced and the new one carries no description to reset`,
      skips: [
        'UpdateSecurityGroupRuleDescriptionsIngressCommand ["GroupId"] "sg-1"',
        'UpdateSecurityGroupRuleDescriptionsIngressCommand ["IpPermissions","*","IpProtocol"] "tcp"',
      ],
    },
  },
  'AWS::S3::Bucket': {
    'AnalyticsConfigurations.*.Prefix+AnalyticsConfigurations.*.StorageClassAnalysis.DataExport.Destination': {
      evidence: `${BY_DESIGN}the skipped filter member is the kept TagFilters entry, sent outside And once the removed Prefix leaves it alone`,
      skips: [
        'PutBucketAnalyticsConfigurationCommand ["AnalyticsConfiguration","Filter","And","Tags","*","Key"] "ank"',
        'PutBucketAnalyticsConfigurationCommand ["AnalyticsConfiguration","Filter","And","Tags","*","Value"] "anv"',
      ],
    },
    'AnalyticsConfigurations.*.TagFilters+AnalyticsConfigurations.*.StorageClassAnalysis.DataExport.Destination': {
      evidence: `${BY_DESIGN}the skipped filter member is the kept Prefix, sent outside And once the removed TagFilters leaves it alone`,
      skips: [
        'PutBucketAnalyticsConfigurationCommand ["AnalyticsConfiguration","Filter","And","Prefix"] "ap/"',
      ],
    },
    'AnalyticsConfigurations.*.Prefix+AnalyticsConfigurations.*.StorageClassAnalysis.DataExport.Destination.Format': {
      evidence: `${BY_DESIGN}the skipped filter member is the kept TagFilters entry, sent outside And once the removed Prefix leaves it alone`,
      skips: [
        'PutBucketAnalyticsConfigurationCommand ["AnalyticsConfiguration","Filter","And","Tags","*","Key"] "ank"',
        'PutBucketAnalyticsConfigurationCommand ["AnalyticsConfiguration","Filter","And","Tags","*","Value"] "anv"',
      ],
    },
    'AnalyticsConfigurations.*.TagFilters+AnalyticsConfigurations.*.StorageClassAnalysis.DataExport.Destination.Format': {
      evidence: `${BY_DESIGN}the skipped filter member is the kept Prefix, sent outside And once the removed TagFilters leaves it alone`,
      skips: [
        'PutBucketAnalyticsConfigurationCommand ["AnalyticsConfiguration","Filter","And","Prefix"] "ap/"',
      ],
    },
    'AnalyticsConfigurations.*.Prefix+AnalyticsConfigurations.*.StorageClassAnalysis.DataExport.Destination.Prefix': {
      evidence: `${BY_DESIGN}the skipped filter member is the kept TagFilters entry, sent outside And once the removed Prefix leaves it alone`,
      skips: [
        'PutBucketAnalyticsConfigurationCommand ["AnalyticsConfiguration","Filter","And","Tags","*","Key"] "ank"',
        'PutBucketAnalyticsConfigurationCommand ["AnalyticsConfiguration","Filter","And","Tags","*","Value"] "anv"',
      ],
    },
    'AnalyticsConfigurations.*.TagFilters+AnalyticsConfigurations.*.StorageClassAnalysis.DataExport.Destination.Prefix': {
      evidence: `${BY_DESIGN}the skipped filter member is the kept Prefix, sent outside And once the removed TagFilters leaves it alone`,
      skips: [
        'PutBucketAnalyticsConfigurationCommand ["AnalyticsConfiguration","Filter","And","Prefix"] "ap/"',
      ],
    },
    'AnalyticsConfigurations.*.Prefix+AnalyticsConfigurations.*.StorageClassAnalysis.DataExport.OutputSchemaVersion': {
      evidence: `${BY_DESIGN}the skipped filter member is the kept TagFilters entry, sent outside And once the removed Prefix leaves it alone`,
      skips: [
        'PutBucketAnalyticsConfigurationCommand ["AnalyticsConfiguration","Filter","And","Tags","*","Key"] "ank"',
        'PutBucketAnalyticsConfigurationCommand ["AnalyticsConfiguration","Filter","And","Tags","*","Value"] "anv"',
      ],
    },
    'AnalyticsConfigurations.*.TagFilters+AnalyticsConfigurations.*.StorageClassAnalysis.DataExport.OutputSchemaVersion': {
      evidence: `${BY_DESIGN}the skipped filter member is the kept Prefix, sent outside And once the removed TagFilters leaves it alone`,
      skips: [
        'PutBucketAnalyticsConfigurationCommand ["AnalyticsConfiguration","Filter","And","Prefix"] "ap/"',
      ],
    },
    'LoggingConfiguration.TargetObjectKeyFormat+LoggingConfiguration.DestinationBucketName': {
      evidence: `${BY_DESIGN}the skipped SimplePrefix is the removed TargetObjectKeyFormat's own empty value, which no variation can vary`,
      skips: [
        'PutBucketLoggingCommand ["BucketLoggingStatus","LoggingEnabled","TargetObjectKeyFormat","SimplePrefix"] {}',
      ],
    },
    'AnalyticsConfigurations.*.Prefix+AnalyticsConfigurations.*.StorageClassAnalysis': {
      evidence: `${BY_DESIGN}the skipped tag filter is the kept TagFilters member, sent as Filter.Tag instead of inside And once only it is left`,
      skips: [
        'PutBucketAnalyticsConfigurationCommand ["AnalyticsConfiguration","Filter","And","Tags","*","Key"] "ank"',
        'PutBucketAnalyticsConfigurationCommand ["AnalyticsConfiguration","Filter","And","Tags","*","Value"] "anv"',
      ],
    },
    'IntelligentTieringConfigurations.*.Prefix+IntelligentTieringConfigurations.*.Status': {
      evidence: `${BY_DESIGN}the skipped tag filter is the kept TagFilters member, sent as Filter.Tag instead of inside And once only it is left`,
      skips: [
        'PutBucketIntelligentTieringConfigurationCommand ["IntelligentTieringConfiguration","Filter","And","Tags","*","Key"] "itk"',
        'PutBucketIntelligentTieringConfigurationCommand ["IntelligentTieringConfiguration","Filter","And","Tags","*","Value"] "itv"',
      ],
    },
    'IntelligentTieringConfigurations.*.Prefix+IntelligentTieringConfigurations.*.Tierings': {
      evidence: `${BY_DESIGN}the skipped tag filter is the kept TagFilters member, sent as Filter.Tag instead of inside And once only it is left`,
      skips: [
        'PutBucketIntelligentTieringConfigurationCommand ["IntelligentTieringConfiguration","Filter","And","Tags","*","Key"] "itk"',
        'PutBucketIntelligentTieringConfigurationCommand ["IntelligentTieringConfiguration","Filter","And","Tags","*","Value"] "itv"',
      ],
    },
    'MetricsConfigurations.*.AccessPointArn+MetricsConfigurations.*.Prefix': {
      evidence: `${BY_DESIGN}the skipped tag filter is the kept TagFilters member, sent as Filter.Tag instead of inside And once only it is left`,
      skips: [
        'PutBucketMetricsConfigurationCommand ["MetricsConfiguration","Filter","And","Tags","*","Key"] "mk"',
        'PutBucketMetricsConfigurationCommand ["MetricsConfiguration","Filter","And","Tags","*","Value"] "mv"',
      ],
    },
    'MetricsConfigurations.*.Prefix+MetricsConfigurations.*.AccessPointArn': {
      evidence: `${BY_DESIGN}the skipped tag filter is the kept TagFilters member, sent as Filter.Tag instead of inside And once only it is left`,
      skips: [
        'PutBucketMetricsConfigurationCommand ["MetricsConfiguration","Filter","And","Tags","*","Key"] "mk"',
        'PutBucketMetricsConfigurationCommand ["MetricsConfiguration","Filter","And","Tags","*","Value"] "mv"',
      ],
    },
  },
};
