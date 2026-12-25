/**
 * Refuse keys AWS was never seen taking, whose record keeps the value a deploy replaced, or that
 * AWS holds at the value the deploy sent: reverting them would settle the mark or undo the deploy.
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
import { deploySentKeys } from './revert-deploy-sent.js';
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
  const taken = outcome.changes.filter((c) => refused.some((key) => under(c.path, key)));
  refusedByOutcome.set(outcome, [
    ...(refusedByOutcome.get(outcome) ?? []),
    ...taken.map((c) => c.path),
  ]);
  outcome.changes = outcome.changes.filter((c) => !refused.some((key) => under(c.path, key)));
  return refused;
}

/** Per refused outcome, its replaced-value names, which only the refusal's wording reads. */
const replacedByOutcome = new WeakMap<DriftedOutcome, ReadonlySet<string>>();
/** Per refused outcome, the keys AWS holds at the deploy's sent value; these carry no mark. */
const sentByOutcome = new WeakMap<DriftedOutcome, ReadonlySet<string>>();
/** Per outcome, every path a refusal took out of its changes. */
const refusedByOutcome = new WeakMap<DriftedOutcome, readonly string[]>();

/** The drifted paths a refusal took out, which the post-revert re-read still finds drifted. */
export function refusedChangePaths(outcome: DriftedOutcome): readonly string[] {
  return refusedByOutcome.get(outcome) ?? [];
}

function refusesOnlySentValues(outcome: DriftedOutcome, keys: readonly string[]): boolean {
  const sent = sentByOutcome.get(outcome);
  return sent !== undefined && keys.every((key) => sent.has(key));
}

export function unappliedMarkRefusal(
  stack: string,
  outcome: DriftedOutcome,
  keys: readonly string[],
  blocked: ReadonlySet<DriftedOutcome>
): string {
  const replaced = replacedByOutcome.get(outcome) ?? new Set<string>();
  const sentHeld = sentByOutcome.get(outcome) ?? new Set<string>();
  const sent = keys.filter((key) => sentHeld.has(key));
  const late = keys.filter((key) => !sentHeld.has(key) && replaced.has(key));
  const unheld = keys.filter((key) => !sentHeld.has(key) && !replaced.has(key));
  const groups = [unheld, late, sent].filter((group) => group.length > 0).length;
  const named = (group: readonly string[]): string => (groups > 1 ? `${group.join(', ')}: ` : '');
  const accept = proseQuoted(cdkdRemedy('cdkd drift', '--accept'));
  const reasons = [
    ...(unheld.length === 0
      ? []
      : [
          `${named(unheld)}the last deploy sent ` +
            `${unheld.length === 1 ? 'a value' : 'values'} AWS was not seen taking, and the drift ` +
            `baseline is AWS's own value, so a revert would send AWS what it holds and drop the mark. ` +
            `${proseQuoted(cdkdRemedy('cdkd deploy'))} sends the recorded value again; ` +
            `${accept} records what AWS holds (go-to-k/cdkd#8610).`,
        ]),
    ...(late.length === 0
      ? []
      : [
          `${named(late)}AWS may apply the last deploy's ` +
            `${late.length === 1 ? 'value' : 'values'} after its update reported success, and the ` +
            `record still holds the ${late.length === 1 ? 'value' : 'values'} the deploy replaced, ` +
            `so a revert would undo the deploy. ${proseQuoted(cdkdRemedy('cdkd deploy'))} sends ` +
            `the template's value again; ${accept} records what AWS holds (go-to-k/cdkd#9108).`,
        ]),
    ...(sent.length === 0
      ? []
      : [
          `${named(sent)}AWS holds what the last deploy sent there, and the drift baseline is ` +
            `the read taken before AWS applied it, so this drift is the deploy itself and a ` +
            `revert would undo it. ${accept} records what AWS holds (go-to-k/cdkd#9108).`,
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
      if (!record) continue;
      const { provider } = regionScope(report.region).registry.getProviderFor({
        resourceType: record.resourceType,
        provisionedBy: record.provisionedBy,
      });
      const marked =
        unsettledPropertiesOf(record).size === 0
          ? []
          : stripUnappliedMarkChanges(o, await unappliedMarkKeys(record, provider));
      const sent = stripUnappliedMarkChanges(o, await deploySentKeys(record, o, provider));
      const refused = [...marked, ...sent];
      if (refused.length === 0) continue;
      refusals.set(o, { stack: report.stackName, keys: refused });
      const replaced = unsettledReplacedKeysOf(record);
      if (marked.some((key) => replaced.has(key))) replacedByOutcome.set(o, replaced);
      if (sent.length > 0) sentByOutcome.set(o, new Set(sent));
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
  tally: { totalUnappliedRefused?: number; totalDeploySentRefused?: number };
  logError: (line: string) => void;
}): boolean {
  const { outcome, refusal, blocked, tally } = args;
  if (refusal === undefined) return true;
  args.logError(unappliedMarkRefusal(refusal.stack, outcome, refusal.keys, blocked));
  if (countsUnappliedRefusal(outcome, blocked)) {
    if (refusesOnlySentValues(outcome, refusal.keys)) {
      tally.totalDeploySentRefused = (tally.totalDeploySentRefused ?? 0) + 1;
    } else {
      tally.totalUnappliedRefused = (tally.totalUnappliedRefused ?? 0) + 1;
    }
  }
  return outcome.changes.length > 0;
}
