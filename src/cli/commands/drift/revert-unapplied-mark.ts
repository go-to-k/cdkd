/**
 * go-to-k/cdkd#8610: `cdkd drift --revert` and a key the record holds at a value
 * AWS was never seen taking (an unsettled key whose recorded value the
 * observed baseline does not hold: a #8610 post-write mark, or a Cloud
 * Control #8098 one).
 *
 * A revert builds what it sends from the observed baseline, which for such a
 * key is AWS's own value: it would send AWS what AWS holds, report success,
 * and the post-revert convergence would then settle the mark against that
 * baseline value, leaving the record and AWS disagreeing with no mark (#8610
 * again). So the revert REFUSES such a key: its changes leave the outcome
 * before the plan (nothing is sent for it), the resource counts as refused
 * (non-zero exit), and the mark is kept whatever the rest of the revert
 * settles. The ways out are `cdkd deploy` (sends the recorded value again)
 * and `cdkd drift --accept` (records what AWS holds). Other keys of the
 * resource revert as before.
 */
import type { ResourceProvider } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import type { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import {
  unsettledPropertiesOf,
  withUnsettledProperties,
} from '../../../state/unsettled-properties.js';
import { comparableRecordedValue } from '../../../deployment/deploy-engine/observed-capture-unapplied.js';
import {
  sentDesiredOf,
  sentValueComparator,
  sentValueUnheld,
} from '../../../deployment/unsettled-convergence.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { DriftedOutcome, StackDriftReport } from './outcome.js';

/**
 * The record's unsettled keys whose recorded value its observed baseline does
 * not hold, under the convergence's comparator: the keys a revert must
 * neither send from the baseline nor settle. A key whose value is not
 * comparable (a reference, a mask) is left as before; a hook that throws
 * answers every comparable unsettled key (refusing more is the safe side).
 */
export async function unappliedMarkKeys(
  record: ResourceState,
  provider: ResourceProvider
): Promise<string[]> {
  const properties = record.properties;
  const baseline = record.observedProperties;
  if (properties === undefined || baseline === undefined) return [];
  const keys = [...unsettledPropertiesOf(record)]
    .filter((key) => comparableRecordedValue(properties[key]))
    .sort();
  if (keys.length === 0) return [];
  try {
    const cmp = await sentValueComparator(provider, record.resourceType);
    const sent = sentDesiredOf(cmp, properties);
    return keys.filter((key) => sentValueUnheld(cmp, key, properties, sent, baseline));
  } catch {
    return keys;
  }
}

/** Whether `path` is `key` or under it. */
function under(path: string, key: string): boolean {
  return path === key || path.startsWith(`${key}.`) || path.startsWith(`${key}[`);
}

/**
 * Drop `outcome`'s changes under any of `keys` (IN PLACE: the revert's later
 * steps key their maps by the outcome object) and return the keys that had
 * one.
 */
export function stripUnappliedMarkChanges(
  outcome: DriftedOutcome,
  keys: readonly string[]
): string[] {
  const refused = keys.filter((key) => outcome.changes.some((c) => under(c.path, key)));
  if (refused.length === 0) return [];
  outcome.changes = outcome.changes.filter((c) => !refused.some((key) => under(c.path, key)));
  return refused;
}

/**
 * The refusal line for `keys` of `outcome` in `stack`, naming both ways out.
 * It says the other changes go ahead only when some remain and no other
 * plan-time refusal (`blocked`) stops the resource.
 */
export function unappliedMarkRefusal(
  stack: string,
  outcome: DriftedOutcome,
  keys: readonly string[],
  blocked: ReadonlySet<DriftedOutcome>
): string {
  return (
    safeMsg`  ✗ ${stack}/${outcome.logicalId} (${outcome.resourceType}): refused to revert ${keys.join(', ')}: ` +
    `the last deploy sent ${keys.length === 1 ? 'a value' : 'values'} AWS was not seen taking, and the drift ` +
    `baseline is AWS's own value, so a revert would send AWS what it holds and drop the mark. ` +
    `${proseQuoted(cdkdRemedy('cdkd deploy'))} sends the recorded value again; ` +
    `${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))} records what AWS holds (go-to-k/cdkd#8610).` +
    (outcome.changes.length > 0 && !blocked.has(outcome)
      ? ' cdkd still tries to revert its other drifted properties.'
      : '')
  );
}

/** `settled` with `keys` put back into its unsettled set: a revert never settles them. */
export function withUnappliedMarksKept<R extends ResourceState>(
  settled: R,
  keys: readonly string[]
): R {
  return keys.length === 0 ? settled : withUnsettledProperties(settled, keys);
}

/**
 * Strip every drifted outcome's changes under its record's
 * {@link unappliedMarkKeys} (before the plan), returning the refused keys per
 * outcome. No AWS call.
 */
export async function refuseUnappliedMarkChanges(
  reports: readonly StackDriftReport[],
  regionScope: (region: string) => { registry: Pick<ProviderRegistry, 'getProviderFor'> }
): Promise<Map<DriftedOutcome, { stack: string; keys: string[] }>> {
  const refusals = new Map<DriftedOutcome, { stack: string; keys: string[] }>();
  for (const report of reports) {
    for (const o of report.outcomes) {
      if (o.kind !== 'drifted') continue;
      const record = report.state.resources[o.logicalId];
      if (!record || unsettledPropertiesOf(record).size === 0) continue;
      const { provider } = regionScope(report.region).registry.getProviderFor({
        resourceType: record.resourceType,
        provisionedBy: record.provisionedBy,
      });
      const keys = await unappliedMarkKeys(record, provider);
      const refused = stripUnappliedMarkChanges(o, keys);
      if (refused.length > 0) refusals.set(o, { stack: report.stackName, keys: refused });
    }
  }
  return refusals;
}

/**
 * The outcomes a plan-time refusal stops whole (#8506 masked member, sibling
 * or cross-stack writer, unknown write-only names, Cloud Control create-only
 * drift, an irreversible unset key): each is counted by its own arm, so an
 * unapplied-mark refusal on it is not counted again.
 */
export function blockedOutcomes(refusals: {
  masked: ReadonlyMap<DriftedOutcome, unknown>;
  /** go-to-k/cdkd#8655: the revert names a resource deleted outside cdkd. */
  deletedRef?: ReadonlyMap<DriftedOutcome, unknown>;
  sibling: ReadonlyMap<DriftedOutcome, unknown>;
  writeOnlyUnknown: ReadonlySet<DriftedOutcome>;
  createOnly: ReadonlyMap<DriftedOutcome, readonly string[]>;
  unsetRefused: ReadonlySet<DriftedOutcome>;
}): Set<DriftedOutcome> {
  return new Set([
    ...refusals.masked.keys(),
    ...(refusals.deletedRef?.keys() ?? []),
    ...refusals.sibling.keys(),
    ...refusals.writeOnlyUnknown,
    ...[...refusals.createOnly].filter(([, paths]) => paths.length > 0).map(([o]) => o),
    ...refusals.unsetRefused,
  ]);
}

/**
 * Whether an unapplied-mark refusal counts its resource: when nothing is
 * left to revert, or no other arm refuses (and so counts) the resource.
 */
export function countsUnappliedRefusal(
  outcome: DriftedOutcome,
  blocked: ReadonlySet<DriftedOutcome>
): boolean {
  return outcome.changes.length === 0 || !blocked.has(outcome);
}

/**
 * The revert run's step for one drifted outcome: print its unapplied-mark
 * refusal (if any), count the resource once (see
 * {@link countsUnappliedRefusal}), and answer whether the outcome still goes
 * on to the other arms (false when no change is left).
 */
export function noteUnappliedRefusal(args: {
  outcome: DriftedOutcome;
  refusal: { stack: string; keys: string[] } | undefined;
  blocked: ReadonlySet<DriftedOutcome>;
  tally: { totalUnappliedRefused?: number };
  logError: (line: string) => void;
}): boolean {
  const { outcome, refusal, blocked, tally } = args;
  if (refusal === undefined) return true;
  args.logError(unappliedMarkRefusal(refusal.stack, outcome, refusal.keys, blocked));
  if (countsUnappliedRefusal(outcome, blocked)) {
    tally.totalUnappliedRefused = (tally.totalUnappliedRefused ?? 0) + 1;
  }
  return outcome.changes.length > 0;
}
