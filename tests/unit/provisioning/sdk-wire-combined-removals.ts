/**
 * New pair: send B's reset if CloudFormation resets B there; else record `#<n>` or `by design:
 * <why>`. Never add `UNMEASURED_COMBINED` rows.
 */

export const UNMEASURED_COMBINED = 'unmeasured';

export const BY_DESIGN = 'by design: ';

export type CombinedEvidence =
  | `#${number}`
  | `${typeof BY_DESIGN}${string}`
  | typeof UNMEASURED_COMBINED;

export interface CombinedRow {
  evidence: CombinedEvidence;
  /**
   * A multiset: each member is listed as many times as it is skipped by the bag that skips it most
   * often.
   */
  skips: readonly string[];
}

/** Exactly the number of `UNMEASURED_COMBINED` rows; only ever lowered. */
export const MAX_COMBINED_UNMEASURED = 0;

export const COMBINED_REMOVAL_LEDGER_FILE = 'tests/unit/provisioning/sdk-wire-combined-removals.ts';

const memberLabel = (path: ReadonlyArray<string | number>): string =>
  path.map((seg) => (typeof seg === 'number' ? '*' : seg)).join('.');

export const ALL_OTHERS = '{others}';

/**
 * `<A>+<B>`, where B's reset is the one skipped; list indices are `*`, and a struct-wide A is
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
    leaves(JSON.parse(value) as unknown, [...prefix, DOCUMENT], out, indexed);
  } else {
    out.push(`${JSON.stringify(prefix)}\t${JSON.stringify(value)}`);
  }
}

const DOCUMENT = '{json}';

function parsesToContainer(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed !== null && typeof parsed === 'object';
  } catch {
    return false;
  }
}

type Units = Map<string, number>;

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

function unindexed(units: Units): Units {
  const out: Units = new Map();
  for (const [unit, n] of units) {
    const [command, location, value] = unit.split('\t') as [string, string, string];
    const starred = (JSON.parse(location) as (string | number)[]).map((s) =>
      typeof s === 'number' ? '*' : s
    );
    add(out, `${command}\t${JSON.stringify(starred)}\t${value}`, n);
  }
  return out;
}

const total = (units: Units): number => [...units.values()].reduce((a, b) => a + b, 0);

function minus(a: Units, b: Units): Units {
  const out: Units = new Map();
  for (const [unit, n] of a) {
    const left = n - (b.get(unit) ?? 0);
    if (left > 0) out.set(unit, left);
  }
  return out;
}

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
 * Matched by name alone since the wire may wrap or rename B's struct; a false match only costs
 * runtime, never a pair.
 */
export function sendsMemberNamed(inputs: readonly string[], name: string): boolean {
  const named = (v: unknown): boolean => {
    if (typeof v === 'string' && /^\s*[[{]/.test(v) && parsesToContainer(v)) {
      return named(JSON.parse(v) as unknown);
    }
    // A key/value-pair API names the member in a value (`AttributeName`).
    if (typeof v === 'string') return memberKey(v) === name;
    if (v === null || typeof v !== 'object') return false;
    if (Array.isArray(v)) return v.some(named);
    return Object.entries(v).some(([k, x]) => memberKey(k) === name || named(x));
  };
  return inputs.some((line) => named((JSON.parse(line) as [string, unknown])[1]));
}

export interface CombinedRuns {
  /** `update(full - B, full)`: B removed alone. */
  soloRemoved: readonly string[];
  /** `update(full - B, full - B)`: B never declared. */
  soloKept: readonly string[];
  /** `soloRemoved` with A's scalar leaves varied on both sides. */
  soloVaried: readonly string[];
  /** `update(full - A - B, full)`: A and B removed together. */
  combinedRemoved: readonly string[];
  /** `update(full - A - B, full - B)`: A removed alone, from a bag that never had B. */
  combinedKept: readonly string[];
  combinedBag?: unknown;
  b?: ReadonlyArray<string | number>;
  bWireNames?: readonly string[];
  a?: ReadonlyArray<ReadonlyArray<string | number>>;
  /**
   * `update(full - A - B, full - A)`: B removed from a bag that never had A; run only for an
   * already flagged pair.
   */
  soloWithoutA?: readonly string[];
}

/**
 * Only B's own struct: a same-named leaf elsewhere is not the moved member. Values are strings: a
 * template spells `"5000"` for a wire `5000`.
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

const memberKey = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');

function unexplained(missing: Units, runs: CombinedRuns): Units {
  const split = (unit: string) => unit.split('\t') as [string, string, string];
  const sent = requestUnits(runs.combinedRemoved);
  const sentCommands = new Set(
    [...sent.keys(), ...requestUnits(runs.combinedKept).keys()].map((u) => split(u)[0])
  );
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
  const bNames = new Set(
    [...(runs.b === undefined ? [] : [String(runs.b[runs.b.length - 1])]), ...(runs.bWireNames ?? [])].map(
      memberKey
    )
  );
  const isB = (seg: string | number): boolean => typeof seg === 'string' && bNames.has(memberKey(seg));
  const bAlone = runs.soloWithoutA === undefined ? undefined : requestUnits(runs.soloWithoutA);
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

export function skippedResetUnits(runs: CombinedRuns): string[] {
  const removed = requestUnits(runs.soloRemoved);
  // Compare by index: enum list values each varied to the next hold the same values in other
  // positions.
  const ofA = unindexed(
    minus(requestUnits(runs.soloRemoved, true), requestUnits(runs.soloVaried, true))
  );
  const kept = requestUnits(runs.combinedKept);
  const own = minus(minus(removed, requestUnits(runs.soloKept)), ofA);
  const targeted = minus(own, kept);
  const combined = minus(requestUnits(runs.combinedRemoved), kept);
  // A reset A's removal also sends is still owed once: a rebuild either removal triggers alone may
  // be skipped when both are removed.
  const shared = minus(own, targeted);
  const missing = minus(targeted, combined);
  for (const [unit, n] of minus(shared, requestUnits(runs.combinedRemoved))) add(missing, unit, n);
  // Each solo request's members must be sent together by one combined request, or two resets of
  // one value pass when it is sent once.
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

function counted(units: readonly string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const unit of units) out.set(unit, (out.get(unit) ?? 0) + 1);
  return out;
}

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

// go-to-k/cdkd#9003, as CloudFormation leaves them.
const ACTIVE_STAYS: CombinedEvidence = `${BY_DESIGN}without DetectorVersionStatus the new version is a DRAFT, and CloudFormation leaves the active version serving beside it, so only a superseded version that serves no traffic is deleted (#9003)`;
const ACTIVE_VERSION = [
  'DeleteDetectorVersionCommand ["detectorId"] "d"',
  'DeleteDetectorVersionCommand ["detectorVersionId"] "1"',
];
const NEW_VERSION: CombinedEvidence =
  'by design: the other removal makes a new version, created without the tags';

export const COMBINED_REMOVALS: Record<string, Record<string, CombinedRow>> = {
  'AWS::FraudDetector::Detector': {
    'DetectorVersionStatus+Description': { evidence: ACTIVE_STAYS, skips: ACTIVE_VERSION },
    '{others}+Description': { evidence: ACTIVE_STAYS, skips: ACTIVE_VERSION },
    'DetectorVersionStatus+RuleExecutionMode': { evidence: ACTIVE_STAYS, skips: ACTIVE_VERSION },
    '{others}+RuleExecutionMode': { evidence: ACTIVE_STAYS, skips: ACTIVE_VERSION },
    'DetectorVersionStatus+Rules.*.Description': { evidence: ACTIVE_STAYS, skips: ACTIVE_VERSION },
    'Rules.*.Description+Rules.*.Tags': {
      evidence: NEW_VERSION,
      skips: [
        'UntagResourceCommand ["resourceARN"] "arn:aws:frauddetector:us-east-1:123456789012:rule/d/r/1"',
        'UntagResourceCommand ["tagKeys","*"] "r"',
      ],
    },
    'Description+Tags': {
      evidence: NEW_VERSION,
      skips: [
        'UntagResourceCommand ["tagKeys","*"] "d"',
        'UntagResourceCommand ["resourceARN"] "arn:aws:frauddetector:us-east-1:123456789012:detector-version/d/1"',
      ],
    },
    'DetectorVersionStatus+Tags': {
      evidence: NEW_VERSION,
      skips: [
        'UntagResourceCommand ["tagKeys","*"] "d"',
        'UntagResourceCommand ["resourceARN"] "arn:aws:frauddetector:us-east-1:123456789012:detector-version/d/1"',
      ],
    },
    'RuleExecutionMode+Tags': {
      evidence: NEW_VERSION,
      skips: [
        'UntagResourceCommand ["tagKeys","*"] "d"',
        'UntagResourceCommand ["resourceARN"] "arn:aws:frauddetector:us-east-1:123456789012:detector-version/d/1"',
      ],
    },
    '{others}+Tags': {
      evidence: NEW_VERSION,
      skips: [
        'UntagResourceCommand ["tagKeys","*"] "d"',
        'UntagResourceCommand ["resourceARN"] "arn:aws:frauddetector:us-east-1:123456789012:detector-version/d/1"',
      ],
    },
  },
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
    // A declared block with no readable member (`OnDemandThroughput: {}`) is not a removal, so
    // neither `-1` is sent.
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
