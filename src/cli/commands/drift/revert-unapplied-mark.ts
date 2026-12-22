/**
 * Refuse keys AWS was never seen taking: reverting them from the observed baseline would settle
 * the mark while record and AWS disagree.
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

function under(path: string, key: string): boolean {
  return path === key || path.startsWith(`${key}.`) || path.startsWith(`${key}[`);
}

/** Mutates `outcome` in place: later revert steps key their maps by the outcome object. */
export function stripUnappliedMarkChanges(
  outcome: DriftedOutcome,
  keys: readonly string[]
): string[] {
  const refused = keys.filter((key) => outcome.changes.some((c) => under(c.path, key)));
  if (refused.length === 0) return [];
  outcome.changes = outcome.changes.filter((c) => !refused.some((key) => under(c.path, key)));
  return refused;
}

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

export function withUnappliedMarksKept<R extends ResourceState>(
  settled: R,
  keys: readonly string[]
): R {
  return keys.length === 0 ? settled : withUnsettledProperties(settled, keys);
}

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

export function blockedOutcomes(refusals: {
  masked: ReadonlyMap<DriftedOutcome, unknown>;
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

export function countsUnappliedRefusal(
  outcome: DriftedOutcome,
  blocked: ReadonlySet<DriftedOutcome>
): boolean {
  return outcome.changes.length === 0 || !blocked.has(outcome);
}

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
