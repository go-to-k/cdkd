/**
 * Every pair of top-level properties whose COMBINED removal drops a targeted
 * reset that one of them sends when removed alone (go-to-k/cdkd#7683, the
 * shape of #7677: SNS kept a subscription's hidden `FilterPolicyScope`
 * because `update()` skipped its reset whenever `FilterPolicy` was removed in
 * the same update). The wire harness's `probe()` finds them
 * (`combinedRemovals` in `sdk-wire-harness.ts`), and `describeWireCases`
 * fails on a pair this file does not list, and on a row no bag flags any more.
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
 *   the pair then leaves the population. Where skipping is right, add
 *   `'<A>+<B>': '#<issue carrying the measurement>'`. Where the skipped
 *   members are not B's reset at all (A's own call or patch operation, whose
 *   members do not change with A's values), add `'<A>+<B>': 'by design:
 *   <why>'`.
 * - `UNMEASURED_COMBINED` marks the rows that predate this check. Never add
 *   one: `MAX_COMBINED_UNMEASURED` is their exact count, pinned in
 *   `sdk-wire-combined-removals.test.ts`, and only goes down.
 *
 * Bounds: top-level properties only, B among those whose solo removal sends
 * something (`removalResets`), A any other top-level the update path reaches
 * (not create-only) and the schema does not require; only the
 * template-update path. Members are compared with list indices dropped, so
 * a reset moved to another position (a patch operation after A's) counts.
 * A pair is not probed where a removal run throws, or where the combined
 * removal re-creates the resource (`wasReplaced`: the new one never held B).
 * A reset that A's removal sends ANYWAY (the same members and values) counts
 * as sent, and so does one whose members change with A's values (they are
 * taken for A's own), or whose list position moves when A's values change
 * (a reset after an entry A's variation drops: compared by index, it is
 * taken for A's own too).
 */

/** The legacy marker: a flagged pair with no measurement cited yet. */
export const UNMEASURED_COMBINED = 'unmeasured';

/** The prefix of a row whose skipped members are not B's reset, with the reason. */
export const BY_DESIGN = 'by design: ';

/**
 * An issue carrying the measurement, a `by design: <reason>` row, or the
 * legacy marker.
 */
export type CombinedEvidence =
  | `#${number}`
  | `${typeof BY_DESIGN}${string}`
  | typeof UNMEASURED_COMBINED;

/** Exactly the number of `UNMEASURED_COMBINED` rows below; only ever lowered. */
export const MAX_COMBINED_UNMEASURED = 1;

/** This file, as a failure message names it. */
export const COMBINED_REMOVAL_LEDGER_FILE = 'tests/unit/provisioning/sdk-wire-combined-removals.ts';

/** The ledger key of removing `a` together with `b`, `b`'s reset being the one skipped. */
export const combinedRemovalKey = (a: string, b: string): string => `${a}+${b}`;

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
 * reset value or call is what is left.
 */
export function skippedResetUnits(runs: CombinedRuns): string[] {
  const removed = requestUnits(runs.soloRemoved);
  // By index: a list of enum values each varied to the next holds the same
  // values, in other positions.
  const ofA = unindexed(
    minus(requestUnits(runs.soloRemoved, true), requestUnits(runs.soloVaried, true))
  );
  const targeted = minus(
    minus(minus(removed, requestUnits(runs.soloKept)), ofA),
    requestUnits(runs.combinedKept)
  );
  const combined = minus(requestUnits(runs.combinedRemoved), requestUnits(runs.combinedKept));
  return [...minus(targeted, combined)].flatMap(([unit, n]) =>
    Array<string>(n).fill(unit.replaceAll('\t', ' '))
  );
}

/** The failure for flagged pairs of `resourceType` with no row here. */
export function unrecordedCombinedRemovalMessage(
  resourceType: string,
  flagged: Readonly<Record<string, readonly string[]>>
): string {
  const pairs = Object.entries(flagged)
    .map(([key, units]) => `${key} (skips ${units.join('; ')})`)
    .join(', ');
  return (
    `${resourceType}: removing these properties together skips a reset the second one sends when ` +
    `removed alone: ${pairs}. ${COMBINED_REMOVAL_LEDGER_FILE} has no row for them. Measure what ` +
    'CloudFormation does on the combined removal (set both, deploy with both removed, read the ' +
    "second one's live value); send the reset where it resets, else add " +
    "`'<A>+<B>': '#<issue>'` under the type (go-to-k/cdkd#7683, the shape of #7677)."
  );
}

/** Resource type -> `<A>+<B>` -> the measurement of skipping B's reset beside A's removal. */
export const COMBINED_REMOVALS: Record<string, Record<string, CombinedEvidence>> = {
  'AWS::ApiGateway::RestApi': {
    // B is an option of the OpenAPI import (`PutRestApi`): with the Body
    // gone there is nothing to import, so no import and no option is sent.
    'Body+FailOnWarnings': `${BY_DESIGN}FailOnWarnings is an option of the Body import, and no Body is left to import`,
    'Body+Mode': `${BY_DESIGN}Mode is an option of the Body import, and no Body is left to import`,
    'Body+Parameters': `${BY_DESIGN}Parameters is an option of the Body import, and no Body is left to import`,
    // The skipped members are the `/name` patch operation re-asserting the
    // declared Name after the re-import: A's own, its op and path fixed.
    'Name+FailOnWarnings': `${BY_DESIGN}the skipped patch re-asserts the removed Name after the import; FailOnWarnings is sent`,
    'Name+Mode': `${BY_DESIGN}the skipped patch re-asserts the removed Name after the import; Mode is sent`,
    'Name+Parameters': `${BY_DESIGN}the skipped patch re-asserts the removed Name after the import; Parameters is sent`,
  },
  'AWS::ECR::Repository': {
    // Not measured directly: #7541 infers it from CloudFormation's handler
    // gate (`if (model.getImageTagMutability() != null)`) plus the measured
    // refusal of an exclusion mode sent without its filters.
    'ImageTagMutability+ImageTagMutabilityExclusionFilters': `${BY_DESIGN}an absent ImageTagMutability sends no PutImageTagMutability, the only call carrying the filters, as CloudFormation's update handler gates it (#7541)`,
  },
  'AWS::EFS::FileSystem': {
    'FileSystemPolicy+BypassPolicyLockoutSafetyCheck': `${BY_DESIGN}the flag rides only PutFileSystemPolicy, and the removed policy is deleted instead`,
  },
  'AWS::Lambda::EventSourceMapping': {
    // go-to-k/cdkd#7727: the Kafka Bisect reset is skipped when provisioned
    // mode is removed in the same update, on an unmeasured assumption.
    'ProvisionedPollerConfig+BisectBatchOnFunctionError': UNMEASURED_COMBINED,
  },
  'AWS::Logs::DeliverySource': {
    // The UntagResource is sent either way; its ARN comes from
    // PutDeliverySource's answer when the source changes and from
    // GetDeliverySource's otherwise, which the harness's fake answers spell
    // differently.
    'DeliverySourceConfiguration+Tags': `${BY_DESIGN}the untag is sent; only the source ARN read back differs between the harness's fake answers`,
  },
};
