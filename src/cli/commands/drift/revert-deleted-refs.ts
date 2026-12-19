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
 * else `properties`) and, for a Cloud Control write-only resend, from the
 * template (`properties`), on every route. No AWS call: the deleted set is the
 * run's own `deleted` rows, nested stacks' included (each is a report of the
 * run).
 *
 * What counts as naming a deleted resource, chosen so a short or generic id
 * (a numeric id, `default`) never refuses by accident:
 * - a string leaf EQUAL to its recorded physical id, in the same region (a
 *   bare id carries no region, and another region's resource can share it);
 * - a string leaf equal to, or containing at a token boundary, one of its
 *   ARNs: an ARN physical id or a recorded attribute value starting `arn:`
 *   (an ARN names its region and account, so any region of the run counts).
 *
 * A key whose AWS-current value already names the same deleted resource is
 * not counted: the revert adds no reference AWS does not already hold there.
 *
 * An id is the deleted resource's own only when nothing else holds it: some
 * types record their PARENT's id as their physical id (a bucket policy the
 * bucket name, a Lambda URL the function ARN, a queue policy the queue URL),
 * so an id a live record of the run also holds (its physical id or an ARN
 * attribute, other stacks' loaded writers included), or that the deleted
 * record's own `properties` hold as a value (the parent it was given), is
 * dropped. The cost is a miss, never a false refusal: a resource named by a
 * name it was also given (an explicit `BucketName`) is still caught by its
 * ARN, and is otherwise reverted as before.
 */
import { hasOwnKey, ownValue } from '../../../utils/own-keys.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import type { DriftedOutcome, StackDriftReport } from './outcome.js';
import { reportHeading, reportResource } from './report.js';

/** One resource the run reported deleted, with the ids a payload can name it by. */
export interface DeletedResourceIds {
  heading: string;
  resource: string;
  region: string;
  physicalId: string | undefined;
  arns: readonly string[];
}

type RecordIds = { physicalId?: unknown; attributes?: Record<string, unknown> };

/** A record's physical id and its `arn:` attribute values. */
function recordIds(record: RecordIds): string[] {
  const arns = Object.values(record.attributes ?? {}).filter(
    (v): v is string => typeof v === 'string' && v.startsWith('arn:')
  );
  const physical =
    typeof record.physicalId === 'string' && record.physicalId !== '' ? [record.physicalId] : [];
  return [...new Set([...physical, ...arns])];
}

function stringLeaves(value: unknown, into: Set<string>): Set<string> {
  if (typeof value === 'string') into.add(value);
  else if (Array.isArray(value)) for (const v of value) stringLeaves(v, into);
  else if (typeof value === 'object' && value !== null)
    for (const v of Object.values(value)) stringLeaves(v, into);
  return into;
}

/**
 * Every `deleted` row of the run, with the ids that are its own (see the
 * module note).
 */
export function deletedResourceIds(
  reports: readonly Pick<
    StackDriftReport,
    'stackName' | 'region' | 'outcomes' | 'state' | 'crossStackWriters'
  >[]
): DeletedResourceIds[] {
  const deletedRows = new Set<string>();
  const live = new Set<string>();
  for (const report of reports) {
    const gone = new Set(
      report.outcomes.filter((o) => o.kind === 'deleted').map((o) => o.logicalId)
    );
    for (const [logicalId, record] of Object.entries(report.state.resources ?? {})) {
      if (gone.has(logicalId))
        deletedRows.add(`${report.stackName}\0${report.region}\0${logicalId}`);
      else for (const id of recordIds(record)) live.add(id);
    }
    for (const record of Object.values(report.crossStackWriters?.siblings ?? {}))
      for (const id of recordIds(record)) live.add(id);
  }
  const result: DeletedResourceIds[] = [];
  for (const report of reports) {
    for (const o of report.outcomes) {
      if (o.kind !== 'deleted') continue;
      if (!deletedRows.has(`${report.stackName}\0${report.region}\0${o.logicalId}`)) continue;
      const record = report.state.resources[o.logicalId]!;
      const given = stringLeaves(record.properties, new Set());
      const own = recordIds(record).filter((id) => !live.has(id) && !given.has(id));
      const physicalId =
        typeof record.physicalId === 'string' && own.includes(record.physicalId)
          ? record.physicalId
          : undefined;
      const arns = own.filter((v) => v.startsWith('arn:') && v.length > 'arn:'.length);
      if (physicalId === undefined && arns.length === 0) continue;
      result.push({
        heading: reportHeading(report as StackDriftReport),
        resource: reportResource(o),
        region: report.region,
        physicalId,
        arns: [...new Set(arns)],
      });
    }
  }
  return result;
}

const ID_CHAR = /[A-Za-z0-9_.-]/;

/** Whether `text` holds `needle` delimited by a non-identifier character (or an end) on each side. */
function containsToken(text: string, needle: string): boolean {
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    const before = at === 0 ? '' : text[at - 1]!;
    const after = text[at + needle.length] ?? '';
    if (!ID_CHAR.test(before) && !ID_CHAR.test(after)) return true;
  }
  return false;
}

/** Whether a string leaf of `value` names `deleted` (see the module note). */
export function namesDeletedResource(
  value: unknown,
  deleted: Pick<DeletedResourceIds, 'physicalId' | 'arns' | 'region'>,
  region: string
): boolean {
  if (typeof value === 'string') {
    if (region === deleted.region && value === deleted.physicalId) return true;
    return deleted.arns.some((id) => containsToken(value, id));
  }
  if (Array.isArray(value)) return value.some((v) => namesDeletedResource(v, deleted, region));
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).some((v) => namesDeletedResource(v, deleted, region));
  }
  return false;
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
  report: Pick<StackDriftReport, 'region' | 'state'>,
  deleted: readonly DeletedResourceIds[],
  templatePaths: ReadonlyArray<readonly string[]> = []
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
  return deleted.filter((d) =>
    sent.some(
      ([path, values]) =>
        namesDeletedResource(values, d, report.region) &&
        !namesDeletedResource(valuesAtPath(outcome.awsProperties, path), d, report.region)
    )
  );
}

/** The refusal printed in the plan and on the run's line for such a revert. */
export function deletedReferenceRevertRefusal(named: readonly DeletedResourceIds[]): string {
  const list = named.map((d) => `${d.resource} in ${d.heading}`).join(', ');
  return (
    `its revert would send the id of ${list}, which this run found deleted outside cdkd, so AWS ` +
    `would refuse the update, and re-running --revert cannot succeed while it is gone. Follow ` +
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
      const named = deletedResourcesNamedByRevert(o, report, deleted, templatePaths(o, report));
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
