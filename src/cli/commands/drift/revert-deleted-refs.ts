/**
 * go-to-k/cdkd#8655: `cdkd drift --revert` refuses, before any AWS write, a
 * revert whose payload would name a resource the same run found DELETED
 * outside cdkd. AWS refuses such an update (CloudFront answers
 * `NoSuchResponseHeadersPolicy` for a distribution sent a deleted policy's id),
 * and re-running the revert cannot succeed while that resource is gone, so the
 * plan names the deleted resource instead, whose own row prints the remedy.
 *
 * Decided on the record, not on a provider or a route: the values the revert
 * sends for its drifted keys come from the baseline (`observedProperties`,
 * else `properties`) and, for a template-sent member, from `properties`, on
 * every route. No AWS call: the deleted set is the run's own `deleted` rows,
 * nested stacks' included (each is a report of the run).
 *
 * What counts as naming a deleted resource is decided by PROVENANCE. A deleted
 * resource's identity values are its physical id and every string its
 * recorded `attributes` hold (an ARN, a DNS name, a queue URL, an endpoint, a
 * name). A reader with a recorded edge to it may name it by ANY of them:
 * - its own record lists the deleted resource in `dependencies` (same stack);
 * - it depends on the nested stack row whose child (at any depth) holds the
 *   deleted resource, and that child's outputs carry the value;
 * - it sits in a nested child (at any depth) whose row, in an ancestor stack,
 *   has one of the edges above (the value came in as a parameter, a sibling
 *   nested stack's output included);
 * - its stack imports (`imports`, `Fn::ImportValue`) or reads
 *   (`outputReads`, `Fn::GetStackOutput`) an output of the deleted
 *   resource's stack that carries the value.
 * A value counts whole or contained in a string at a token boundary, except
 * an attribute that is a bare word or number (an `Off` state, a port), which
 * counts only as a whole leaf: `Off` is not in `Turns Off nightly`. The edge is
 * what makes a generic value safe to match: only a reader whose value
 * provably came from the deleted resource is refused, and a residual match
 * (an exact enum leaf over a real edge) fails safe, refused by name with
 * nothing sent.
 *
 * A reader with no recorded edge (a literal reference, a record written
 * before edges were recorded) is matched by the deleted resource's ARNs only:
 * an ARN names its partition, service, region and account, so it cannot
 * collide with another resource's value, while a bare id or name can.
 *
 * A value AWS already holds at the same position is not counted: the revert
 * adds no reference AWS does not already hold there. Judged per value, so a
 * shared one AWS holds (a load balancer zone id) excuses no other.
 *
 * A value is the deleted resource's own only when nothing else holds it: some
 * types record their PARENT's id as their physical id or attribute (a bucket
 * policy the bucket name, a Lambda URL the function ARN, a security group its
 * VPC id), so a value a live record of the run also holds (its physical id or
 * an attribute; other stacks' loaded writers included), or that the deleted
 * record's own `properties` hold (the parent it was given), is dropped. The
 * cost is a miss, never a false refusal.
 */
import { hasOwnKey, ownValue } from '../../../utils/own-keys.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import type { ResourceState } from '../../../types/state.js';
import type { DriftedOutcome, StackDriftReport } from './outcome.js';
import { reportHeading, reportResource } from './report.js';

/** One resource the run reported deleted, with the values a payload can name it by. */
export interface DeletedResourceIds {
  heading: string;
  resource: string;
  stackName: string;
  region: string;
  logicalId: string;
  /** Its own identity values: the physical id and every attribute string. */
  ids: readonly string[];
  /**
   * The attribute values among `ids` that are a bare word or number (an `Off`
   * state, a port): they count only as a WHOLE leaf, never inside a string.
   */
  wholeOnly: ReadonlySet<string>;
  /** The ARNs among `ids`, which also match a reader with no recorded edge. */
  arns: readonly string[];
}

type RecordIds = { physicalId?: unknown; attributes?: Record<string, unknown> };

function stringLeaves(value: unknown, into: Set<string>): Set<string> {
  if (typeof value === 'string') {
    if (value !== '') into.add(value);
  } else if (Array.isArray(value)) for (const v of value) stringLeaves(v, into);
  else if (typeof value === 'object' && value !== null)
    for (const v of Object.values(value)) stringLeaves(v, into);
  return into;
}

/** A bare word or number (an attribute's `Off` / `None` state, a port). */
const isBareToken = (value: string): boolean => /^[A-Za-z]+$/.test(value) || /^[0-9]+$/.test(value);

/** A record's identity values: its physical id and every attribute string. */
function recordIds(record: RecordIds): Set<string> {
  return stringLeaves(record.attributes, stringLeaves(record.physicalId, new Set()));
}

type RunReport = Pick<
  StackDriftReport,
  'stackName' | 'region' | 'outcomes' | 'state' | 'crossStackWriters'
>;

/**
 * Every `deleted` row of the run, with the values that are its own (see the
 * module note).
 */
export function deletedResourceIds(reports: readonly RunReport[]): DeletedResourceIds[] {
  const live = new Set<string>();
  for (const report of reports) {
    const gone = new Set(
      report.outcomes.filter((o) => o.kind === 'deleted').map((o) => o.logicalId)
    );
    for (const [logicalId, record] of Object.entries(report.state.resources ?? {})) {
      if (!gone.has(logicalId)) for (const id of recordIds(record)) live.add(id);
    }
    for (const record of Object.values(report.crossStackWriters?.siblings ?? {}))
      for (const id of recordIds(record)) live.add(id);
  }
  const result: DeletedResourceIds[] = [];
  for (const report of reports) {
    for (const o of report.outcomes) {
      if (o.kind !== 'deleted') continue;
      const resources = report.state.resources ?? {};
      const record = hasOwnKey(resources, o.logicalId) ? resources[o.logicalId] : undefined;
      if (record === undefined) continue;
      const given = stringLeaves(record.properties, new Set());
      const ids = [...recordIds(record)].filter((id) => !live.has(id) && !given.has(id));
      if (ids.length === 0) continue;
      result.push({
        heading: reportHeading(report as StackDriftReport),
        resource: reportResource(o),
        stackName: report.stackName,
        region: report.region,
        logicalId: o.logicalId,
        ids,
        wholeOnly: new Set(ids.filter((v) => v !== record.physicalId && isBareToken(v))),
        arns: ids.filter((v) => v.startsWith('arn:') && v.length > 'arn:'.length),
      });
    }
  }
  return result;
}

const ID_CHAR = /[A-Za-z0-9_.-]/;
const ID_CHAR_BEFORE = /[A-Za-z0-9_-]/;

/**
 * Whether `text` holds `needle` delimited by a non-identifier character (or an
 * end) on each side. A `.` ends a token only BEFORE the needle, where it
 * prefixes a host name (`dualstack.<load balancer DNS name>`); after it, it
 * continues one (`arn:...:q` is not `arn:...:q.fifo`).
 */
function containsToken(text: string, needle: string): boolean {
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    const before = at === 0 ? '' : text[at - 1]!;
    const after = text[at + needle.length] ?? '';
    if (!ID_CHAR_BEFORE.test(before) && !ID_CHAR.test(after)) return true;
  }
  return false;
}

/**
 * Whether a string leaf of `value` equals, or holds at a token boundary, one
 * of `needles`; one in `wholeOnly` only by equality.
 */
export function namesAnyValue(
  value: unknown,
  needles: readonly string[],
  wholeOnly: ReadonlySet<string> = new Set()
): boolean {
  if (needles.length === 0) return false;
  if (typeof value === 'string') {
    return needles.some((n) => (wholeOnly.has(n) ? value === n : containsToken(value, n)));
  }
  if (Array.isArray(value)) return value.some((v) => namesAnyValue(v, needles, wholeOnly));
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).some((v) => namesAnyValue(v, needles, wholeOnly));
  }
  return false;
}

const dependsOn = (record: ResourceState | undefined, logicalId: string): boolean =>
  Array.isArray(record?.dependencies) && record.dependencies.includes(logicalId);

/** The first nested-row logical id on the way from `ancestor` down to `descendant`, if it is one. */
function firstNestedRow(ancestor: string, descendant: string): string | undefined {
  // Child records are `<parent>~<logicalId>` (`nestedChildStackName`).
  if (!descendant.startsWith(`${ancestor}~`)) return undefined;
  return descendant.slice(ancestor.length + 1).split('~', 1)[0] || undefined;
}

/**
 * The identity values of `deleted` the reader `logicalId` of `report` may
 * name by provenance (see the module note): all of them over a same-stack
 * edge or a parameter edge, the ones an output carries over an output edge,
 * and only its ARNs with no edge.
 */
export function deletedValuesReaderMayName(
  report: Pick<StackDriftReport, 'stackName' | 'region' | 'state'>,
  logicalId: string,
  deleted: DeletedResourceIds,
  reports: readonly Pick<StackDriftReport, 'stackName' | 'region' | 'state'>[]
): readonly string[] {
  const stateOf = (stackName: string, region: string) =>
    reports.find((r) => r.stackName === stackName && r.region === region)?.state;
  const carriedBy = (outputs: unknown[]): string[] =>
    deleted.ids.filter((id) => outputs.some((v) => namesAnyValue(v, [id], deleted.wholeOnly)));
  const values = new Set<string>(deleted.arns);
  if (report.region === deleted.region) {
    // The record `rec` of stack `stack` reaches the deleted resource: by its own
    // dependency (same stack), or by one on the nested row whose child (at any
    // depth) holds it, through the values that child's outputs carry.
    const edgeFrom = (stack: string, rec: ResourceState | undefined): boolean => {
      if (stack === deleted.stackName && dependsOn(rec, deleted.logicalId)) return true;
      const row = firstNestedRow(stack, deleted.stackName);
      if (row !== undefined && dependsOn(rec, row)) {
        const child = stateOf(`${stack}~${row}`, report.region);
        for (const v of carriedBy(Object.values(child?.outputs ?? {}))) values.add(v);
      }
      return false;
    };
    const resources = report.state.resources ?? {};
    if (
      edgeFrom(report.stackName, hasOwnKey(resources, logicalId) ? resources[logicalId] : undefined)
    ) {
      return deleted.ids;
    }
    // Each ancestor's nested row on the way down to the reader passes its
    // parameters in: an edge of that row is the reader's too (a sibling nested
    // stack's output included).
    const segments = report.stackName.split('~');
    for (let depth = segments.length - 1; depth >= 1; depth--) {
      const ancestor = segments.slice(0, depth).join('~');
      const row = segments[depth]!;
      const rows = stateOf(ancestor, report.region)?.resources ?? {};
      if (edgeFrom(ancestor, hasOwnKey(rows, row) ? rows[row] : undefined)) return deleted.ids;
    }
  }
  const producer = stateOf(deleted.stackName, deleted.region);
  const read = [
    ...(report.state.imports ?? []).map((i) => [i.sourceStack, i.sourceRegion, i.exportName]),
    ...(report.state.outputReads ?? []).map((i) => [i.sourceStack, i.sourceRegion, i.outputName]),
  ]
    .filter(([stack, region]) => stack === deleted.stackName && region === deleted.region)
    .map(([, , name]) =>
      producer && hasOwnKey(producer.outputs ?? {}, name!) ? producer.outputs[name!] : undefined
    );
  for (const v of carriedBy(read)) values.add(v);
  return [...values];
}

/** The values at `path` under `node`; `*` stands for every array element. */
export function valuesAtPath(node: unknown, path: readonly string[]): unknown[] {
  if (path.length === 0) return node === undefined ? [] : [node];
  const [segment, ...rest] = path;
  if (segment === '*') {
    return Array.isArray(node) ? node.flatMap((item) => valuesAtPath(item, rest)) : [];
  }
  if (typeof node !== 'object' || node === null || Array.isArray(node)) return [];
  return hasOwnKey(node as Record<string, unknown>, segment!)
    ? valuesAtPath(ownValue(node as Record<string, unknown>, segment!), rest)
    : [];
}

/**
 * The deleted resources `outcome`'s revert would name in a value it sends,
 * where AWS does not already hold that reference at the same position: each
 * drifted top-level key from the baseline, and each `templatePaths` position
 * (a write-only or masked member, sent from the template) from `properties`.
 */
export function deletedResourcesNamedByRevert(
  outcome: Pick<DriftedOutcome, 'logicalId' | 'changes' | 'awsProperties'>,
  report: Pick<StackDriftReport, 'stackName' | 'region' | 'state'>,
  deleted: readonly DeletedResourceIds[],
  templatePaths: ReadonlyArray<readonly string[]> = [],
  reports: readonly Pick<StackDriftReport, 'stackName' | 'region' | 'state'>[] = [report]
): DeletedResourceIds[] {
  if (deleted.length === 0) return [];
  const resources = report.state.resources;
  const record = hasOwnKey(resources, outcome.logicalId) ? resources[outcome.logicalId] : undefined;
  if (record === undefined) return [];
  const baseline = record.observedProperties ?? record.properties ?? {};
  const declared = record.properties ?? {};
  const sent: Array<[readonly string[], unknown[]]> = [];
  for (const key of new Set(outcome.changes.map((c) => c.path.split('.', 1)[0]!))) {
    sent.push([[key], valuesAtPath(baseline, [key])]);
  }
  for (const path of templatePaths) sent.push([path, valuesAtPath(declared, path)]);
  return deleted.filter((d) => {
    const needles = deletedValuesReaderMayName(report, outcome.logicalId, d, reports);
    // Per value: AWS holding ONE of them (a zone id every load balancer of the
    // region shares) does not excuse sending another (its DNS name).
    return sent.some(([path, values]) => {
      const held = valuesAtPath(outcome.awsProperties, path);
      return needles.some(
        (n) => namesAnyValue(values, [n], d.wholeOnly) && !namesAnyValue(held, [n], d.wholeOnly)
      );
    });
  });
}

/** The refusal printed in the plan and on the run's line for such a revert. */
export function deletedReferenceRevertRefusal(named: readonly DeletedResourceIds[]): string {
  const list = named.map((d) => `${d.resource} in ${d.heading}`).join(', ');
  return (
    `its revert would send the id of ${list}, which this run found deleted outside cdkd: the ` +
    `revert would point it at a resource that is gone (AWS refuses most such updates), and ` +
    `re-running --revert refuses it again while it is gone. Follow ` +
    `the remedy the deleted resource's own line names first, then run ` +
    `${proseQuoted(cdkdRemedy('cdkd drift'))} again.`
  );
}

/**
 * Every drifted outcome of the run whose revert names a deleted resource,
 * with its refusal. `templatePaths` answers the positions the outcome's
 * update sends from the template (`revertTemplatePaths`); `skip` holds
 * outcomes another plan-time arm already refused.
 */
export function deletedReferenceRefusals(
  reports: readonly StackDriftReport[],
  templatePaths: (o: DriftedOutcome, report: StackDriftReport) => ReadonlyArray<readonly string[]>,
  skip: (o: DriftedOutcome) => boolean
): Map<DriftedOutcome, string> {
  const refusals = new Map<DriftedOutcome, string>();
  const deleted = deletedResourceIds(reports);
  if (deleted.length === 0) return refusals;
  for (const report of reports) {
    for (const o of report.outcomes) {
      if (o.kind !== 'drifted' || skip(o)) continue;
      const named = deletedResourcesNamedByRevert(
        o,
        report,
        deleted,
        templatePaths(o, report),
        reports
      );
      if (named.length > 0) refusals.set(o, deletedReferenceRevertRefusal(named));
    }
  }
  return refusals;
}

/**
 * The positions a revert's update sends from the template rather than the
 * baseline: each write-only name it resends (`writeOnlyResend`, both routes)
 * whole, and on the Cloud Control route every settled write-only path and
 * masked member path, which `withDeclaredWriteOnlyValues` grafts in
 * (`revert-outcome.ts`).
 */
export function revertTemplatePaths(
  writeOnlyResend: readonly string[],
  ccRoute: boolean,
  graftedPaths: ReadonlyArray<readonly string[]>
): ReadonlyArray<readonly string[]> {
  return [...writeOnlyResend.map((key) => [key]), ...(ccRoute ? graftedPaths : [])];
}
