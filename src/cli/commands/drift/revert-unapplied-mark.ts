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
import { deploySentKeys, sentUnshownDriftKeys } from './revert-deploy-sent.js';
import { savedKeyIsSentAlias } from './saved-alias-write.js';
import { noteResentRemovals } from './revert-resend-removal.js';
import { withPrintingSecrets } from '../../../deployment/resource-secrets-scope.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { DriftedOutcome, StackDriftReport } from './outcome.js';
import { unreadKeyOf } from '../../../provisioning/unread-keys.js';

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
/** Per refused outcome, the keys whose read right after the deploy did not show the sent value. */
const unshownByOutcome = new WeakMap<DriftedOutcome, readonly string[]>();
/** Per outcome, every path a refusal took out of its changes. */
const refusedByOutcome = new WeakMap<DriftedOutcome, readonly string[]>();

/** The drifted paths a refusal took out, which the post-revert re-read still finds drifted. */
export function refusedChangePaths(outcome: DriftedOutcome): readonly string[] {
  return refusedByOutcome.get(outcome) ?? [];
}

/** The refused keys the revert's state write marks unsettled, so `cdkd deploy` sends them again. */
export function promotedKeysOf(outcome: DriftedOutcome): readonly string[] {
  return unshownByOutcome.get(outcome) ?? [];
}

function refusesOnlySentValues(outcome: DriftedOutcome, keys: readonly string[]): boolean {
  const sent = sentByOutcome.get(outcome);
  return sent !== undefined && keys.every((key) => sent.has(key));
}

export function unappliedMarkRefusal(
  stack: string,
  outcome: DriftedOutcome,
  keys: readonly string[],
  blocked: ReadonlySet<DriftedOutcome>,
  dryRun = false
): string {
  const replaced = replacedByOutcome.get(outcome) ?? new Set<string>();
  const sentHeld = sentByOutcome.get(outcome) ?? new Set<string>();
  const unshownKeys = new Set(unshownByOutcome.get(outcome) ?? []);
  const unshown = keys.filter((key) => unshownKeys.has(key));
  const rest = keys.filter((key) => !unshownKeys.has(key));
  const sent = rest.filter((key) => sentHeld.has(key));
  const late = rest.filter((key) => !sentHeld.has(key) && replaced.has(key));
  const unheld = rest.filter((key) => !sentHeld.has(key) && !replaced.has(key));
  const groups = [unheld, late, unshown, sent].filter((group) => group.length > 0).length;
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
    ...(unshown.length === 0
      ? []
      : [
          `${named(unshown)}the read right after the last deploy did not show what it left ` +
            `there, so AWS may have applied the deploy late and a revert would undo it. ` +
            (dryRun
              ? `Run ${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))} without --dry-run to mark ` +
                `${unshown.length === 1 ? 'it' : 'them'} so ${proseQuoted(cdkdRemedy('cdkd deploy'))} ` +
                `sends the template's value again, or ${accept} to keep AWS's (go-to-k/cdkd#9108).`
              : `The revert's state write marks ${unshown.length === 1 ? 'it' : 'them'} ` +
                `unsettled, so ${proseQuoted(cdkdRemedy('cdkd deploy'))} sends the template's ` +
                `value again; ${accept} keeps AWS's (go-to-k/cdkd#9108).`),
        ]),
    ...(sent.length === 0
      ? []
      : [
          `${named(sent)}AWS holds what the last deploy left there, and the drift baseline is ` +
            `the read taken before AWS applied it, so a revert would undo the deploy. ` +
            `${accept} records what AWS holds (go-to-k/cdkd#9108).`,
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
      const route = regionScope(report.region).registry.getProviderFor({
        resourceType: record.resourceType,
        provisionedBy: record.provisionedBy,
      });
      const { provider } = route;
      const marked =
        unsettledPropertiesOf(record).size === 0
          ? []
          : stripUnappliedMarkChanges(o, await unappliedMarkKeys(record, provider));
      const resent = await noteResentRemovals(record, o, route);
      // A pair canonicalizer may log; mask with the outcome's printing bag as detection does.
      const noted = await withPrintingSecrets(o.printingNeedles ?? o.secrets, async () => {
        const keys: string[] = [];
        for (const key of sentUnshownDriftKeys(record, o, provider)) {
          if (resent.includes(key) || (await savedKeyIsSentAlias(record, key, provider))) continue;
          keys.push(key);
        }
        return keys;
      });
      const unshown = stripUnappliedMarkChanges(o, noted);
      const sent = stripUnappliedMarkChanges(
        o,
        await withPrintingSecrets(o.printingNeedles ?? o.secrets, () =>
          deploySentKeys(record, o, provider)
        )
      );
      const refused = [...marked, ...unshown, ...sent];
      if (refused.length === 0) continue;
      refusals.set(o, { stack: report.stackName, keys: refused });
      const replaced = unsettledReplacedKeysOf(record);
      if (marked.some((key) => replaced.has(key))) replacedByOutcome.set(o, replaced);
      if (sent.length > 0) sentByOutcome.set(o, new Set(sent));
      if (unshown.length > 0) unshownByOutcome.set(o, unshown);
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

/** Unsettled keys the drift read could not read: converging them would take a placeholder. */
export function unreadUnsettledKeys(
  record: ResourceState | undefined,
  outcome: DriftedOutcome
): string[] {
  if (record === undefined) return [];
  const unread = new Set((outcome.unreadKeys ?? []).map(unreadKeyOf));
  return [...unsettledPropertiesOf(record)].filter((key) => unread.has(key)).sort();
}

export function unreadUnsettledRefusal(
  stack: string,
  outcome: DriftedOutcome,
  keys: readonly string[]
): string {
  return (
    safeMsg`  ✗ ${stack}/${outcome.logicalId} (${outcome.resourceType}): refused to revert — an ` +
    safeMsg`earlier failed update left ${keys.join(', ')} unsettled and cdkd could not read ` +
    `${keys.length === 1 ? 'it' : 'them'} from AWS. Nothing is changed; run ` +
    `${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))} again once cdkd can read ` +
    `${keys.length === 1 ? 'it' : 'them'}.`
  );
}
