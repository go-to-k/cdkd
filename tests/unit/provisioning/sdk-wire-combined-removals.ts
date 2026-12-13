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
 * (`command location value`) B's solo removal adds, minus A's own values and
 * minus what the removal of A alone sends anyway. A whole request that relies
 * on omission adds nothing of its own; a reset call or an explicit reset
 * value does. A pair is flagged only when the combined removal lacks one of
 * those members.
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
 * held B). A reset that A's removal sends ANYWAY (the same members and
 * values) is owed once, not twice: the combined removal must still send it.
 * One whose members change with A's values is taken for A's own, as is one
 * whose list position moves when A's values change (a reset after an entry
 * A's variation drops: compared by index, it is taken for A's own too). So a
 * reset whose VALUE derives from A's is taken for A's own and not seen.
 * What the single-removal verdicts already account for is not flagged
 * (`unexplained`): a member riding a call A's removal never makes, A's own
 * list entry, a JSON document carrying both, a kept member re-shaped.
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
  } else {
    out.push(`${JSON.stringify(prefix)}\t${JSON.stringify(value)}`);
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

/** `a` minus `b`, as multisets. */
function minus(a: Units, b: Units): Units {
  const out: Units = new Map();
  for (const [unit, n] of a) {
    const left = n - (b.get(unit) ?? 0);
    if (left > 0) out.set(unit, left);
  }
  return out;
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
}

/**
 * Every scalar leaf of a bag as `<memberKey>\t<value>`, list indices and
 * nesting dropped, the value as a string (a template spells `"5000"` where
 * the wire sends `5000`).
 */
function keptLeaves(value: unknown, name: string, out: Set<string>): Set<string> {
  if (Array.isArray(value)) for (const v of value) keptLeaves(v, name, out);
  else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) keptLeaves(v, k, out);
  } else if (name !== '') out.add(`${memberKey(name)}\t${String(value)}`);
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
 *   attribute's `Value` beside its `Key`, a policy's lockout flag, an import
 *   option beside its body), and A's removal makes no request of that
 *   command at all, with B or without it (its own verdict is the
 *   removal-reset ledger's), so there is nothing for B to ride.
 * - A's list entry: the member sits directly in a list entry (a patch
 *   operation, a change-batch item, a group pair) that holds one of A's
 *   values, so it is A's entry re-asserted, not B's reset (a method
 *   setting's patch re-sent under its new key once B, part of the key, is
 *   removed). Only a member of the entry itself: one nested deeper in it (a
 *   lifecycle rule's filter) is not taken for A's.
 * - One serialized document: the combined removal sends the same member of
 *   the same command as a JSON document with another value (one document
 *   carrying both A and B, re-sent without either).
 * - A kept member re-shaped: the value is one a member of that name still
 *   declares in the combined template, sent under another location (a
 *   lifecycle filter's remaining member moved out of its `And` wrapper).
 */
function unexplained(missing: Units, runs: CombinedRuns): Units {
  const split = (unit: string) => unit.split('\t') as [string, string, string];
  const sent = requestUnits(runs.combinedRemoved);
  // The commands either removal of A sends: with B (combined) or without it.
  const sentCommands = new Set(
    [...sent.keys(), ...requestUnits(runs.combinedKept).keys()].map((u) => split(u)[0])
  );
  const sentAt = new Set([...sent.keys()].map((u) => split(u).slice(0, 2).join('\t')));
  // Each solo-removal leaf as its unit, the list entry nearest it, and
  // whether it sits directly in that entry.
  const entriesOf = (line: string, i: number) => {
    const [command, input] = JSON.parse(line) as [string, unknown];
    const out: string[] = [];
    leaves(input, [], out, true);
    return new Map(
      out.map((leaf) => {
        const [location, value] = leaf.split('\t') as [string, string];
        const segs = JSON.parse(location) as (string | number)[];
        const at = segs.map((seg) => typeof seg === 'number').lastIndexOf(true);
        const starred = segs.map((seg) => (typeof seg === 'number' ? '*' : seg));
        return [
          leaf,
          {
            unit: `${command}\t${JSON.stringify(starred)}\t${value}`,
            entry: at < 0 ? undefined : `${i}\t${JSON.stringify(segs.slice(0, at + 1))}`,
            direct: at === segs.length - 2,
          },
        ];
      })
    );
  };
  const solo = runs.soloRemoved.map(entriesOf);
  // A's values: the solo-removal leaves its variation changes, by request.
  const aRequests = new Set<number>();
  const aEntries = new Set<string>();
  if (runs.soloRemoved.length === runs.soloVaried.length) {
    runs.soloVaried.forEach((line, i) => {
      const varied = entriesOf(line, i);
      for (const [leaf, { entry }] of solo[i]!) {
        if (varied.has(leaf)) continue;
        aRequests.add(i);
        if (entry !== undefined) aEntries.add(entry);
      }
    });
  }
  const kept = keptLeaves(runs.combinedBag, '', new Set());
  const out: Units = new Map();
  for (const [unit, n] of missing) {
    const [command, location, value] = split(unit);
    const at = solo.flatMap((m, i) =>
      [...m.values()].filter((l) => l.unit === unit).map((l) => ({ ...l, i }))
    );
    const ofACall = !sentCommands.has(command) && at.some((l) => aRequests.has(l.i));
    const ofAEntry = at.some((l) => l.direct && l.entry !== undefined && aEntries.has(l.entry));
    const document = sentAt.has(`${command}\t${location}`) && /^"[[{]/.test(value);
    const names = (JSON.parse(location) as (string | number)[]).filter(
      (seg): seg is string => typeof seg === 'string'
    );
    const reshaped =
      names.length > 0 &&
      kept.has(`${memberKey(names[names.length - 1]!)}\t${String(JSON.parse(value) as unknown)}`);
    if (!ofACall && !ofAEntry && !document && !reshaped) out.set(unit, n);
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
  'AWS::ApiGateway::RestApi': {
    // B is an option of the OpenAPI import (`PutRestApi`, skipped as A's
    // call): with the Body gone there is no import, and so no `/name` patch
    // re-asserting the declared Name after it.
    'Body+FailOnWarnings': {
      evidence: `${BY_DESIGN}FailOnWarnings is an option of the Body import, and no Body is left to import`,
      skips: [
        'UpdateRestApiCommand ["restApiId"] "api-1"',
        'UpdateRestApiCommand ["patchOperations","*","op"] "replace"',
        'UpdateRestApiCommand ["patchOperations","*","path"] "/name"',
        'UpdateRestApiCommand ["patchOperations","*","value"] "api"',
      ],
    },
    'Body+Mode': {
      evidence: `${BY_DESIGN}Mode is an option of the Body import, and no Body is left to import`,
      skips: [
        'UpdateRestApiCommand ["restApiId"] "api-1"',
        'UpdateRestApiCommand ["patchOperations","*","op"] "replace"',
        'UpdateRestApiCommand ["patchOperations","*","path"] "/name"',
        'UpdateRestApiCommand ["patchOperations","*","value"] "api"',
      ],
    },
    'Body+Parameters': {
      evidence: `${BY_DESIGN}Parameters is an option of the Body import, and no Body is left to import`,
      skips: [
        'UpdateRestApiCommand ["restApiId"] "api-1"',
        'UpdateRestApiCommand ["patchOperations","*","op"] "replace"',
        'UpdateRestApiCommand ["patchOperations","*","path"] "/name"',
        'UpdateRestApiCommand ["patchOperations","*","value"] "api"',
      ],
    },
    'Body+Parameters.ignore': {
      evidence: `${BY_DESIGN}Parameters.ignore is an option of the Body import, and no Body is left to import`,
      skips: [
        'UpdateRestApiCommand ["restApiId"] "api-1"',
        'UpdateRestApiCommand ["patchOperations","*","op"] "replace"',
        'UpdateRestApiCommand ["patchOperations","*","path"] "/name"',
        'UpdateRestApiCommand ["patchOperations","*","value"] "api"',
      ],
    },
  },
  'AWS::CodeBuild::Project': {
    // Visibility and ResourceAccessRole ride one UpdateProjectVisibility; the
    // skipped member is the partner's own value, which the struct-wide
    // variation cannot strip (a refused variation strips nothing).
    '{others}+ResourceAccessRole': {
      evidence: `${BY_DESIGN}the skipped projectVisibility is the removed Visibility's own value, sent beside the role reset`,
      skips: ['UpdateProjectVisibilityCommand ["projectVisibility"] "PUBLIC_READ"'],
    },
    '{others}+Visibility': {
      evidence: `${BY_DESIGN}the skipped resourceAccessRole is the removed ResourceAccessRole's own value, sent beside the visibility reset`,
      skips: ['UpdateProjectVisibilityCommand ["resourceAccessRole"] "arn:aws:iam::123456789012:role/cb"'],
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
  'AWS::S3::Bucket': {
    'LoggingConfiguration.TargetObjectKeyFormat+LoggingConfiguration.DestinationBucketName': {
      evidence: `${BY_DESIGN}the skipped SimplePrefix is the removed TargetObjectKeyFormat's own empty value, which no variation can vary`,
      skips: [
        'PutBucketLoggingCommand ["BucketLoggingStatus","LoggingEnabled","TargetObjectKeyFormat","SimplePrefix"] {}',
      ],
    },
  },
};
