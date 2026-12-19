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

/** Every `deleted` row of the run, with its record's physical id and ARNs. */
export function deletedResourceIds(
  reports: readonly Pick<StackDriftReport, 'stackName' | 'region' | 'outcomes' | 'state'>[]
): DeletedResourceIds[] {
  const result: DeletedResourceIds[] = [];
  for (const report of reports) {
    for (const o of report.outcomes) {
      if (o.kind !== 'deleted') continue;
      const resources = report.state.resources;
      const record = hasOwnKey(resources, o.logicalId) ? resources[o.logicalId] : undefined;
      if (record === undefined) continue;
      const physicalId =
        typeof record.physicalId === 'string' && record.physicalId !== ''
          ? record.physicalId
          : undefined;
      const arns = [physicalId, ...Object.values(record.attributes ?? {})].filter(
        (v): v is string =>
          typeof v === 'string' && v.startsWith('arn:') && v.length > 'arn:'.length
      );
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

/**
 * The deleted resources `outcome`'s revert would name in a value it sends,
 * where AWS does not already hold that reference under the same key.
 */
export function deletedResourcesNamedByRevert(
  outcome: Pick<DriftedOutcome, 'logicalId' | 'changes' | 'awsProperties'>,
  report: Pick<StackDriftReport, 'region' | 'state'>,
  deleted: readonly DeletedResourceIds[],
  writeOnlyResend: readonly string[] = []
): DeletedResourceIds[] {
  if (deleted.length === 0) return [];
  const resources = report.state.resources;
  const record = hasOwnKey(resources, outcome.logicalId) ? resources[outcome.logicalId] : undefined;
  if (record === undefined) return [];
  const baseline = record.observedProperties ?? record.properties ?? {};
  const declared = record.properties ?? {};
  const sent: Array<[string, unknown]> = [];
  for (const key of new Set(outcome.changes.map((c) => c.path.split('.', 1)[0]!))) {
    if (hasOwnKey(baseline, key)) sent.push([key, ownValue(baseline, key)]);
  }
  for (const key of writeOnlyResend) {
    if (hasOwnKey(declared, key)) sent.push([key, ownValue(declared, key)]);
  }
  return deleted.filter((d) =>
    sent.some(
      ([key, value]) =>
        namesDeletedResource(value, d, report.region) &&
        !namesDeletedResource(ownValue(outcome.awsProperties, key), d, report.region)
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
 * with its refusal. `skip` holds outcomes another plan-time arm already
 * refused.
 */
export function deletedReferenceRefusals(
  reports: readonly StackDriftReport[],
  writeOnlyResend: ReadonlyMap<DriftedOutcome, readonly string[]>,
  skip: (o: DriftedOutcome) => boolean
): Map<DriftedOutcome, string> {
  const refusals = new Map<DriftedOutcome, string>();
  const deleted = deletedResourceIds(reports);
  if (deleted.length === 0) return refusals;
  for (const report of reports) {
    for (const o of report.outcomes) {
      if (o.kind !== 'drifted' || skip(o)) continue;
      const named = deletedResourcesNamedByRevert(o, report, deleted, writeOnlyResend.get(o));
      if (named.length > 0) refusals.set(o, deletedReferenceRevertRefusal(named));
    }
  }
  return refusals;
}
