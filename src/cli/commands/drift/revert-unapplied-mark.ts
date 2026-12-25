/**
 * Refuse keys AWS was never seen taking, or whose record keeps the value a deploy replaced:
 * reverting them from the observed baseline would settle the mark or undo the deploy.
 */
import type { ResourceState } from '../../../types/state.js';
import type { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import {
  unsettledItemsField,
  unsettledPropertiesOf,
  unsettledReplacedKeysOf,
  withoutUnsettledProperties,
  withUnsettledProperties,
  withUnsettledReplacedKeysOf,
} from '../../../state/unsettled-properties.js';
import { unappliedMarkKeys } from '../../../deployment/deploy-engine/observed-capture-unapplied.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { DriftedOutcome, StackDriftReport } from './outcome.js';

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

/** Per refused outcome, its replaced-value names, which only the refusal's wording reads. */
const replacedByOutcome = new WeakMap<DriftedOutcome, ReadonlySet<string>>();

export function unappliedMarkRefusal(
  stack: string,
  outcome: DriftedOutcome,
  keys: readonly string[],
  blocked: ReadonlySet<DriftedOutcome>
): string {
  const replaced = replacedByOutcome.get(outcome) ?? new Set<string>();
  const late = keys.filter((key) => replaced.has(key));
  const unheld = keys.filter((key) => !replaced.has(key));
  const accept = proseQuoted(cdkdRemedy('cdkd drift', '--accept'));
  const reasons = [
    ...(unheld.length === 0
      ? []
      : [
          `${late.length > 0 ? `${unheld.join(', ')}: ` : ''}the last deploy sent ` +
            `${unheld.length === 1 ? 'a value' : 'values'} AWS was not seen taking, and the drift ` +
            `baseline is AWS's own value, so a revert would send AWS what it holds and drop the mark. ` +
            `${proseQuoted(cdkdRemedy('cdkd deploy'))} sends the recorded value again; ` +
            `${accept} records what AWS holds (go-to-k/cdkd#8610).`,
        ]),
    ...(late.length === 0
      ? []
      : [
          `${unheld.length > 0 ? `${late.join(', ')}: ` : ''}AWS may apply the last deploy's ` +
            `${late.length === 1 ? 'value' : 'values'} after its update reported success, and the ` +
            `record still holds the ${late.length === 1 ? 'value' : 'values'} the deploy replaced, ` +
            `so a revert would undo the deploy. ${proseQuoted(cdkdRemedy('cdkd deploy'))} sends ` +
            `the template's value again; ${accept} records what AWS holds (go-to-k/cdkd#9108).`,
        ]),
  ];
  return (
    safeMsg`  ✗ ${stack}/${outcome.logicalId} (${outcome.resourceType}): refused to revert ${keys.join(', ')}: ` +
    reasons.join(' ') +
    (outcome.changes.length > 0 && !blocked.has(outcome)
      ? ' cdkd still tries to revert its other drifted properties.'
      : '')
  );
}

export function withUnappliedMarksKept<R extends ResourceState>(
  settled: R,
  keys: readonly string[],
  from: ResourceState
): R {
  return keys.length === 0
    ? settled
    : withUnsettledReplacedKeysOf(withUnsettledProperties(settled, keys), from);
}

/** `existing` carrying only the marks the revert left on `settled`. */
export function withRevertMarks(existing: ResourceState, settled: ResourceState): ResourceState {
  const left = unsettledPropertiesOf(settled);
  return {
    ...withUnsettledReplacedKeysOf(
      withUnsettledProperties(withoutUnsettledProperties(existing), left),
      settled
    ),
    ...unsettledItemsField(settled, left),
  };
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
      if (refused.length === 0) continue;
      refusals.set(o, { stack: report.stackName, keys: refused });
      const replaced = unsettledReplacedKeysOf(record);
      if (refused.some((key) => replaced.has(key))) replacedByOutcome.set(o, replaced);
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
