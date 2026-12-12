/**
 * go-to-k/cdkd#8039: a rollback revert toward a record WITHOUT a
 * `refuse-cfn-fails` property of {@link CC_TOP_LEVEL_REMOVALS}.
 *
 * A deploy refuses such a removal at plan time (#8037), but a rollback
 * replay never passes the plan checks, and a refusal there would strand the
 * rollback (`.claude/rules/provider-replay-and-refusals.md`). Sending the
 * revert as the record asks is no better: Cloud Control applies the `remove`
 * patch, AWS keeps the value, and the record restored afterwards says the
 * property is gone. So the revert keeps the value AWS holds: it is put on the
 * restored record's `properties` BEFORE the replay resolves and sends them,
 * so no removal is sent and the record matches AWS, and the next deploy of a
 * template without the property meets #8037's refusal. A warning names the
 * cause and the next step, never a value.
 *
 * Every `refuse-cfn-fails` row is handled, so a row added to the table is
 * covered here with no further change, for a NON-SECRET value. A row counts
 * when the restored record lacks the property (absent, as the deploy's refusal
 * reads an `undefined` desired side) and the bag the revert would remove it
 * from holds something. A value that is or holds a secret reference or a mask,
 * a property either record marks secret (a NoEcho, secret-derived or
 * masked-observed leaf), and a readback the op's mask changes are never copied: its reference provenance and typed leaves belong to the
 * other record, and a readback would put its plaintext in state. Such a row
 * keeps the pre-#8039 revert and warns that AWS may keep the value
 * (`rollback-cc-top-level-removal-keep-8039.test.ts` drives each gate).
 *
 * Where the value comes from:
 *
 * - a COMPLETED op's revert ({@link keepRecordedCcRemovals}) takes the value
 *   from the record the forward op wrote, which AWS accepted: no AWS call;
 * - a FAILED op's revert ({@link keepLiveCcRemovals}) cannot trust its
 *   previous side, the ATTEMPTED bag the failed op may never have applied, so
 *   it reads the resource back, only when a row counts. A value AWS does not
 *   hold is never sent: that would apply the failed deploy's change. An
 *   unanswered read keeps the pre-#8039 revert and warns that AWS may still
 *   hold the value.
 *
 * go-to-k/cdkd#8081: a revert through Cloud Control toward a record without a
 * write-only top-level property the deploy refuses to remove
 * (`cc-write-only-removals.ts`) is the same silent no-op: the update strips
 * write-only keys and sends nothing. A completed op's revert keeps the
 * recorded value, as above; a failed op's revert cannot read a write-only
 * value back, so it only warns that AWS may keep the value the failed update
 * sent.
 */
import type { ResourceProvider } from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  refusalAppliesBeside,
  topLevelRequiredDecides,
  topLevelRequiredRemovalMeasurement,
  type CcRemovalMeasurement,
} from '../../provisioning/cc-top-level-removals.js';
import {
  ccWriteOnlyRemovalLedgerOwns,
  ccWriteOnlyRemovalText,
  snapshotWriteOnlyTopLevelKeys,
  decideCcWriteOnlyRemoval,
  swapKeyDeclared,
} from '../../provisioning/cc-write-only-removals.js';
import { safe } from './messages.js';
import { withGuardReadRetry } from '../guard-read-retry.js';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../secret-redaction/recorded-secrecy.js';

type RemovalTable = ReadonlyMap<string, Readonly<Record<string, CcRemovalMeasurement>>>;

/** A value whose removal changes nothing: absent, null, or an empty array. */
function holdsNothing(value: unknown): boolean {
  return value === undefined || value === null || (Array.isArray(value) && value.length === 0);
}

/** A value cdkd must not copy between records: a secret reference or a mask anywhere in it. */
function secretShaped(value: unknown): boolean {
  return mentionsMask(value) || valueMentionsDynamicReference(value);
}

/** Records whose secrecy markers mark a property, by a leaf path's first segment. */
type MarkerRecords = readonly (
  | Pick<ResourceState, 'noEchoLeaves' | 'derivedSecretLeaves' | 'observedMaskedLeaves'>
  | undefined
)[];

/**
 * Whether any record marks `property` secret: a NoEcho, secret-derived or
 * masked-observed leaf under it. Secrecy is provenance, not the value's text:
 * a NoEcho parameter can feed any property, and AWS may hold an older
 * NoEcho-fed value than the record shows (go-to-k/cdkd#8039 review).
 */
function markedSecret(records: MarkerRecords, property: string): boolean {
  return records.some((record) =>
    [record?.noEchoLeaves, record?.derivedSecretLeaves, record?.observedMaskedLeaves].some(
      (leaves) => Array.isArray(leaves) && leaves.some((path) => path?.[0] === property)
    )
  );
}

/**
 * The `refuse-cfn-fails` properties of `resourceType` that `restored` lacks
 * while `removedFrom` holds a value, in table order, then, for a revert
 * through Cloud Control, the refused write-only ones (go-to-k/cdkd#8081) in
 * `removedFrom`'s order: `keep` when the value is safe to copy, `secret` when
 * it is {@link secretShaped} or any of `markers` marks it ({@link markedSecret}).
 */
export function classifyCcRemovals(
  resourceType: string,
  restored: Record<string, unknown> | undefined,
  removedFrom: Record<string, unknown> | undefined,
  table: RemovalTable = CC_TOP_LEVEL_REMOVALS,
  markers: MarkerRecords = [],
  viaCloudControl = false
): { keep: string[]; secret: string[] } {
  const keep: string[] = [];
  const secret: string[] = [];
  const measured = table.get(resourceType) ?? {};
  if (removedFrom === undefined) return { keep, secret };
  const sort = (property: string): void => {
    const isSecret = secretShaped(removedFrom[property]) || markedSecret(markers, property);
    (isSecret ? secret : keep).push(property);
  };
  for (const [property, measurement] of Object.entries(measured)) {
    if (measurement.verdict !== 'refuse-cfn-fails') continue;
    if (restored !== undefined && restored[property] !== undefined) continue;
    if (holdsNothing(removedFrom[property])) continue;
    // A row CloudFormation fails only beside (or only without) a sibling is
    // judged against the restored record, the revert's desired side (#8040).
    const declared = (sibling: string): boolean =>
      restored?.[sibling] !== undefined && restored[sibling] !== null;
    if (!refusalAppliesBeside(measurement, declared)) continue;
    sort(property);
  }
  if (!viaCloudControl) return { keep, secret };
  // go-to-k/cdkd#8100: a required property the top-level pre-flight decides
  // is no row of the table (its `requiredProperty` rows were folded into the
  // pre-flight), but its revert ends the same way: AWS keeps the value
  // (Cloud Control refuses the update, or the handler keeps it, #8082). A
  // record written before #8082 may lack it.
  for (const property of Object.keys(removedFrom)) {
    if (!topLevelRequiredDecides(resourceType, property)) continue;
    if (keep.includes(property) || secret.includes(property)) continue;
    if (restored !== undefined && restored[property] !== undefined) continue;
    if (holdsNothing(removedFrom[property])) continue;
    sort(property);
  }
  for (const property of Object.keys(removedFrom)) {
    // The #8081 ledger's rows only: a #8040 `reset` row on a write-only key is one.
    if (!ccWriteOnlyRemovalLedgerOwns(resourceType, property)) continue;
    if (keep.includes(property) || secret.includes(property)) continue;
    if (restored !== undefined && restored[property] !== undefined) continue;
    if (holdsNothing(removedFrom[property])) continue;
    // A swap row is judged against the restored record, the revert's desired side.
    const declared = (sibling: string): boolean => swapKeyDeclared(restored, sibling);
    if (!decideCcWriteOnlyRemoval(resourceType, property, undefined, declared).refused) continue;
    sort(property);
  }
  return { keep, secret };
}

/** {@link classifyCcRemovals}' copyable properties. */
export function ccRemovalsAwsKeeps(
  resourceType: string,
  restored: Record<string, unknown> | undefined,
  removedFrom: Record<string, unknown> | undefined,
  table: RemovalTable = CC_TOP_LEVEL_REMOVALS
): string[] {
  return classifyCcRemovals(resourceType, restored, removedFrom, table).keep;
}

/** The warning for a property AWS may keep that the revert cannot record. Names no value. */
function mayKeepWarning(
  logicalId: string,
  resourceType: string,
  property: string,
  why: string,
  table: RemovalTable
): string {
  const t = removalText(table, logicalId, resourceType, property, 'declare');
  return (
    `  Rollback: ${safe(logicalId)} (${safe(resourceType)}): AWS may keep the ` +
    `${safe(property)} the reverted update sent, which the restored record lacks: ` +
    `${t.cause}. ${why}, ` +
    `so the revert sends the recorded properties. If AWS still holds ${safe(property)}, ` +
    `no deploy or drift will show it: ${t.nextStep}.`
  );
}

const SECRET_WHY = 'Its value is a secret reference or masked, which cdkd does not copy';

/** Why the removal cannot be applied and what to do: the #8040 row, else the #8081 ledger's. */
function removalText(
  table: RemovalTable,
  logicalId: string,
  resourceType: string,
  property: string,
  verb: 'keep' | 'declare'
): { cause: string; nextStep: string } {
  const m =
    table.get(resourceType)?.[property] ??
    (topLevelRequiredDecides(resourceType, property)
      ? topLevelRequiredRemovalMeasurement(property)
      : undefined);
  if (m?.verdict !== 'refuse-cfn-fails' && ccWriteOnlyRemovalLedgerOwns(resourceType, property)) {
    return ccWriteOnlyRemovalText(logicalId, resourceType, property);
  }
  return {
    cause: m?.cause ?? 'AWS cannot apply the removal',
    nextStep: m?.nextStep ?? `${verb} ${safe(property)} in the template`,
  };
}

/** A write-only value a failed op's revert cannot read back (go-to-k/cdkd#8081). */
const WRITE_ONLY_WHY = 'Cloud Control never reads a write-only value back';

/** The replay's warning for one kept property. Names no value. */
export function keptRemovalWarning(
  logicalId: string,
  resourceType: string,
  property: string,
  table: RemovalTable = CC_TOP_LEVEL_REMOVALS
): string {
  const t = removalText(table, logicalId, resourceType, property, 'keep');
  return (
    `  Rollback: ${safe(logicalId)} (${safe(resourceType)}): ${safe(property)} is kept, not removed: ` +
    `${t.cause}. The restored record holds the value AWS keeps, ` +
    `so a deploy of a template without ${safe(property)} is refused. ` +
    `Instead: ${t.nextStep}.`
  );
}

function withProperties(
  restored: ResourceState,
  values: ReadonlyMap<string, unknown>
): ResourceState {
  return {
    ...restored,
    properties: { ...restored.properties, ...Object.fromEntries(values) },
  };
}

/**
 * A COMPLETED op's revert: `restored` with each kept property set to the
 * value `current` (the record the forward op wrote) holds, warned once per
 * property. `restored` itself when nothing is kept.
 */
export function keepRecordedCcRemovals(input: {
  logicalId: string;
  resourceType: string;
  restored: ResourceState;
  current: ResourceState;
  warn: (message: string) => void;
  table?: RemovalTable;
  /** The revert goes through Cloud Control: refused write-only removals count (#8081). */
  viaCloudControl?: boolean;
}): ResourceState {
  const table = input.table ?? CC_TOP_LEVEL_REMOVALS;
  const currentProps = input.current.properties;
  const { keep: kept, secret } = classifyCcRemovals(
    input.resourceType,
    input.restored.properties,
    currentProps,
    table,
    [input.restored, input.current],
    input.viaCloudControl === true
  );
  for (const property of secret) {
    input.warn(mayKeepWarning(input.logicalId, input.resourceType, property, SECRET_WHY, table));
  }
  if (kept.length === 0) return input.restored;
  for (const property of kept) {
    input.warn(keptRemovalWarning(input.logicalId, input.resourceType, property, table));
  }
  return withProperties(input.restored, new Map(kept.map((p) => [p, currentProps![p]])));
}

/**
 * A FAILED op's revert: `removedFrom` is its previous side (the attempted
 * bag, or the record). When a row counts, AWS is read once: each kept
 * property AWS holds is set on `restored` from the readback and warned; one
 * AWS does not hold is left to the revert, which removes nothing live. An
 * unanswered read warns per property and returns `restored` unchanged.
 */
export async function keepLiveCcRemovals(
  provider: ResourceProvider,
  /** `revertVia`: the revert's route; through Cloud Control, write-only removals count (#8081). */
  op: { readonly logicalId: string; readonly resourceType: string; readonly revertVia?: string },
  physicalId: string,
  restored: ResourceState,
  options: {
    removedFrom: Record<string, unknown> | undefined;
    /** The record the revert addresses, whose secrecy markers count too. */
    current?: ResourceState | undefined;
    /** The op's masker: a readback it would change is never copied. */
    mask?: (text: string) => string;
    warn: (message: string) => void;
    /** Receives each property copied from the readback ({@link refuseKeptPlaintextSecrets}). */
    held?: string[];
    table?: RemovalTable;
  }
): Promise<ResourceState> {
  const table = options.table ?? CC_TOP_LEVEL_REMOVALS;
  const { logicalId, resourceType } = op;
  const viaCloudControl = op.revertVia !== undefined && op.revertVia !== 'sdk';
  const classified = classifyCcRemovals(
    resourceType,
    restored.properties,
    options.removedFrom,
    table,
    [restored, options.current],
    viaCloudControl
  );
  // The readback is plaintext: a secret-shaped attempted value is never read
  // into the record.
  for (const property of classified.secret) {
    options.warn(mayKeepWarning(logicalId, resourceType, property, SECRET_WHY, table));
  }
  // A write-only value is never in the readback, so whether the failed update
  // applied it is unknown: warned, never sent (#8081).
  // A write-only key the top-level required pre-flight decides is no
  // ledger's (#8100), and its value is never in the readback either.
  const isWriteOnlyRow = (property: string): boolean =>
    (table.get(resourceType)?.[property]?.verdict !== 'refuse-cfn-fails' &&
      ccWriteOnlyRemovalLedgerOwns(resourceType, property)) ||
    (snapshotWriteOnlyTopLevelKeys(resourceType).has(property) &&
      topLevelRequiredDecides(resourceType, property));
  for (const property of classified.keep.filter(isWriteOnlyRow)) {
    options.warn(mayKeepWarning(logicalId, resourceType, property, WRITE_ONLY_WHY, table));
  }
  const candidates = classified.keep.filter((property) => !isWriteOnlyRow(property));
  if (candidates.length === 0) return restored;
  let live: Record<string, unknown> | undefined;
  try {
    // A throttle is asked again (go-to-k/cdkd#7269): the answer decides what
    // the record holds. Silent: no retry line names the resource's values.
    const read = await withGuardReadRetry(
      async () =>
        provider.readCurrentState?.(physicalId, logicalId, resourceType, restored.properties ?? {}),
      'kept-removal readback',
      { silent: true }
    );
    // A provider answering `null` is unanswered too.
    live = read === RESOURCE_NOT_FOUND || read == null ? undefined : read;
  } catch {
    // Unanswered, as an absent reader is: warned below, never sent.
    live = undefined;
  }
  if (live === undefined) {
    for (const property of candidates) {
      options.warn(
        mayKeepWarning(
          logicalId,
          resourceType,
          property,
          'The resource could not be read back',
          table
        )
      );
    }
    return restored;
  }
  const held: string[] = [];
  for (const property of candidates) {
    if (holdsNothing(live[property])) continue;
    // A readback the op's mask changes is plaintext of a known secret: never
    // copied into the record.
    const text = JSON.stringify(live[property]) ?? '';
    if (
      secretShaped(live[property]) ||
      (options.mask !== undefined && options.mask(text) !== text)
    ) {
      options.warn(mayKeepWarning(logicalId, resourceType, property, SECRET_WHY, table));
      continue;
    }
    held.push(property);
    options.warn(keptRemovalWarning(logicalId, resourceType, property, table));
  }
  options.held?.push(...held);
  if (held.length === 0) return restored;
  return withProperties(restored, new Map(held.map((p) => [p, live[p]])));
}

/**
 * The keep's mask gate runs before the op's resolution fills its masker, so a
 * readback that is plaintext of a secret only that resolution names passes it.
 * Asked again once the masker is full: such a kept value fails the op rather
 * than reaching the provider call or the record.
 */
export function refuseKeptPlaintextSecrets(
  desired: Record<string, unknown> | undefined,
  held: readonly string[],
  mask: (text: string) => string,
  logicalId: string
): void {
  for (const property of held) {
    const text = JSON.stringify(desired?.[property]) ?? '';
    if (mask(text) === text) continue;
    throw new Error(
      `Rollback refused for ${logicalId}: the value AWS holds for ${property} is a secret, ` +
        `which cdkd does not copy into the record. Set ${property} in the template and deploy again.`
    );
  }
}
