/**
 * go-to-k/cdkd#8039: a rollback revert toward a record WITHOUT a
 * refusal property (`refuse-cfn-fails` or, go-to-k/cdkd#8169, `refuse-cc-cannot`)
 * of {@link CC_TOP_LEVEL_REMOVALS}.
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
 * Every refusal row is handled, so a row added to the table is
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
 *   from the record the forward op wrote, which AWS accepted: no AWS call,
 *   except one read-back proving a read-only block that record cannot
 *   ({@link readOnlyProofReadback}, go-to-k/cdkd#8811);
 * - a FAILED op's revert ({@link keepLiveCcRemovals}) cannot trust its
 *   previous side, the ATTEMPTED bag the failed op may never have applied, so
 *   it reads the resource back, only when a row counts. A value AWS does not
 *   hold is never sent: that would apply the failed deploy's change. An
 *   unanswered read keeps the pre-#8039 revert and warns that AWS may still
 *   hold the value, except for a block holding read-only members
 *   (go-to-k/cdkd#8811): Cloud Control refuses its removal whenever AWS holds
 *   one, so an unanswered read refuses the op before the update.
 *
 * go-to-k/cdkd#8081: a revert through Cloud Control toward a record without a
 * write-only top-level property the deploy refuses to remove
 * (`cc-write-only-removals.ts`) is the same silent no-op: the update strips
 * write-only keys and sends nothing. A completed op's revert keeps the
 * recorded value, as above; a failed op's revert cannot read a write-only
 * value back, so it only warns that AWS may keep the value the failed update
 * sent.
 *
 * go-to-k/cdkd#8184: a revert through Cloud Control toward a record without a
 * top-level property the type's read model omits (#8171,
 * `cc-readback-omitted-removals.ts`) is the same no-op: the `remove` patch
 * reaches nothing the handler acts on. Judged by #8171's provenance on the
 * record the revert addresses, for a key that record holds (a key only a
 * failed op's attempted bag adds is never judged): a `'proven'` omission is kept
 * on a completed op's revert, from the forward record, together with that
 * record's proof for the key, so the next deploy without it is refused as
 * #8171 refuses it; a failed op's revert cannot read such a key back, so it
 * only warns. An `'unproven'` omission is never kept, only warned about, as
 * the deploy warns.
 */
import { withAwsReadRecordedKeys } from '../../state/unsettled-properties.js';
import { isDeepStrictEqual } from 'node:util';
import type { ResourceProvider } from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  declaresCcProperty,
  refusalAppliesBeside,
  refusesRemoval,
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
import {
  ccReadbackOmittedRemovalText,
  decideCcReadbackOmittedRemoval,
  type ReadbackRecord,
} from '../../provisioning/cc-readback-omitted-removals.js';
import { supersedingAlternative } from '../../provisioning/cc-write-only-alternatives.js';
import {
  provenReadOnlyRemovalRefusal,
  readOnlyRemovalMayNeedProof,
  readOnlyRemovalNeedsProof,
  readOnlyRemovalRefusalOn,
  uncheckedReadOnlyRemoval,
} from '../../provisioning/cc-read-only-removal-proof.js';
import { MERGE_SEMANTICS_KEYS } from '../unsettled-convergence.js';
import { safe } from './messages.js';
import { withGuardReadRetry } from '../guard-read-retry.js';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../secret-redaction/recorded-secrecy.js';

type RemovalTable = ReadonlyMap<string, Readonly<Record<string, CcRemovalMeasurement>>>;

/** The rows {@link withProvenRows} added: proofs, not measurements. */
const PROVEN_ROWS = new WeakSet<CcRemovalMeasurement>();

/**
 * `table` with the refusals {@link classifyCcRemovals} proved for
 * `resourceType` (go-to-k/cdkd#8811) as rows, so the warnings word them.
 */
function withProvenRows(
  table: RemovalTable,
  resourceType: string,
  proven: Readonly<Record<string, CcRemovalMeasurement>>
): RemovalTable {
  if (Object.keys(proven).length === 0) return table;
  for (const row of Object.values(proven)) PROVEN_ROWS.add(row);
  return new Map([...table, [resourceType, { ...table.get(resourceType), ...proven }]]);
}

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
 * The refusal-row properties of `resourceType` that `restored` lacks
 * while `removedFrom` holds a value, in table order, then, for a revert
 * through Cloud Control, the refused write-only ones (go-to-k/cdkd#8081) in
 * `removedFrom`'s order, then the ones whose read-model omission
 * `provenance` proves (go-to-k/cdkd#8184, also named in `readbackOmitted`):
 * `keep` when the value is safe to copy, `secret` when it is
 * {@link secretShaped} or any of `markers` marks it ({@link markedSecret}).
 * `unproven` lists the removals #8171 only warns about: never kept.
 * `readOnlyProven` holds, for each unmeasured removal of a block whose
 * read-only member `provenance`'s read model holds (go-to-k/cdkd#8811), the
 * refusal the deploy's plan check gives it forward (#8797); it is kept too.
 * `readOnlyCandidates` lists such removals `provenance` cannot prove, for a
 * read-back to prove ({@link readOnlyProofReadback}, {@link keepLiveCcRemovals});
 * a secret one is `secret` instead, never read back.
 */
export function classifyCcRemovals(
  resourceType: string,
  restored: Record<string, unknown> | undefined,
  removedFrom: Record<string, unknown> | undefined,
  table: RemovalTable = CC_TOP_LEVEL_REMOVALS,
  markers: MarkerRecords = [],
  viaCloudControl = false,
  /**
   * The record the revert addresses, judged on its OWN properties (#8171): a
   * key only a failed op's attempted bag holds was never recorded, so no
   * proof or read-back can speak for it.
   */
  provenance?: ReadbackRecord
): {
  keep: string[];
  secret: string[];
  readbackOmitted: string[];
  unproven: string[];
  readOnlyProven: Record<string, CcRemovalMeasurement>;
  readOnlyCandidates: string[];
  readOnlyUnchecked: Record<string, CcRemovalMeasurement>;
} {
  const keep: string[] = [];
  const secret: string[] = [];
  const readbackOmitted: string[] = [];
  const unproven: string[] = [];
  const readOnlyProven: Record<string, CcRemovalMeasurement> = {};
  const readOnlyCandidates: string[] = [];
  const readOnlyUnchecked: Record<string, CcRemovalMeasurement> = {};
  const out = {
    keep,
    secret,
    readbackOmitted,
    unproven,
    readOnlyProven,
    readOnlyCandidates,
    readOnlyUnchecked,
  };
  const measured = table.get(resourceType) ?? {};
  if (removedFrom === undefined) return out;
  // A `refusedWhenEmptied` row reads an emptied list as removed (#8169): the
  // handler sends nothing for `[]` either, so AWS would keep the value.
  const restoredHolds = (property: string): boolean => {
    const value = restored?.[property];
    if (!declaresCcProperty(value)) return false;
    return !(
      measured[property]?.refusedWhenEmptied === true &&
      Array.isArray(value) &&
      value.length === 0
    );
  };
  const sort = (property: string): void => {
    const isSecret = secretShaped(removedFrom[property]) || markedSecret(markers, property);
    (isSecret ? secret : keep).push(property);
  };
  for (const [property, measurement] of Object.entries(measured)) {
    if (!refusesRemoval(measurement)) continue;
    if (measurement.onlyViaCloudControl && !viaCloudControl) continue;
    if (restoredHolds(property)) continue;
    if (holdsNothing(removedFrom[property])) continue;
    // A row CloudFormation fails only beside (or only without) a sibling is
    // judged against the restored record, the revert's desired side (#8040).
    const declared = (sibling: string): boolean => declaresCcProperty(restored?.[sibling]);
    if (!refusalAppliesBeside(measurement, declared, (key) => [removedFrom[key], restored?.[key]]))
      continue;
    sort(property);
  }
  if (!viaCloudControl) return out;
  // go-to-k/cdkd#8196: a removal an alternative the revert re-sends supersedes
  // (the restored record declares it with a value the forward record lacked)
  // is no removal AWS keeps, as the plan check judges it forward; keeping it
  // would send both definitions (`Body` and `BodyS3Location`).
  const restoredDeclares = (key: string): boolean => declaresCcProperty(restored?.[key]);
  const superseded = (property: string): boolean =>
    supersedingAlternative(
      resourceType,
      property,
      (sibling) =>
        restoredDeclares(sibling) && !isDeepStrictEqual(restored?.[sibling], removedFrom[sibling]),
      restoredDeclares
    ) !== undefined;
  // go-to-k/cdkd#8100: a required property the top-level pre-flight decides
  // is no row of the table (its `requiredProperty` rows were folded into the
  // pre-flight), but its revert ends the same way: AWS keeps the value
  // (Cloud Control refuses the update, or the handler keeps it, #8082). A
  // record written before #8082 may lack it.
  for (const property of Object.keys(removedFrom)) {
    if (!topLevelRequiredDecides(resourceType, property)) continue;
    if (keep.includes(property) || secret.includes(property)) continue;
    if (restoredHolds(property)) continue;
    if (holdsNothing(removedFrom[property])) continue;
    sort(property);
  }
  for (const property of Object.keys(removedFrom)) {
    // The #8081 ledger's rows only: a #8040 `reset` row on a write-only key is one.
    if (!ccWriteOnlyRemovalLedgerOwns(resourceType, property)) continue;
    if (keep.includes(property) || secret.includes(property)) continue;
    if (restoredHolds(property)) continue;
    if (holdsNothing(removedFrom[property])) continue;
    if (superseded(property)) continue;
    // Judge swaps and bundle sources against the restored record, the revert's desired side.
    const decision = decideCcWriteOnlyRemoval(
      resourceType,
      property,
      undefined,
      (sibling, kind) => swapKeyDeclared(restored, sibling, kind),
      // #8672: a sibling the revert removes with it (the Cognito MFA pair) completes it.
      (sibling) => !holdsNothing(removedFrom[sibling]) && !restoredHolds(sibling)
    );
    if (!decision.refused) continue;
    sort(property);
  }
  // go-to-k/cdkd#8184: a key the type's read model omits, by #8171's
  // provenance on the record the revert removes it from. The decision skips
  // write-only, measured and required-decided keys itself. Judged on the
  // provenance record itself: a key it does not hold (one only a failed op's
  // attempted bag adds) is neither proven nor unproven, as the plan check
  // never asks about a key the record lacks.
  if (provenance !== undefined) {
    for (const property of Object.keys(removedFrom)) {
      if (keep.includes(property) || secret.includes(property)) continue;
      if (restoredHolds(property)) continue;
      if (holdsNothing(removedFrom[property])) continue;
      if (provenance.properties?.[property] === undefined) continue;
      if (superseded(property)) continue;
      const decision = decideCcReadbackOmittedRemoval(resourceType, property, provenance);
      if (decision.refused) {
        readbackOmitted.push(property);
        sort(property);
      } else if (decision.warned) {
        unproven.push(property);
      }
    }
  }
  // go-to-k/cdkd#8811: an unmeasured removal of a block whose read-only
  // member the provenance record's read model holds, which Cloud Control
  // refuses and the plan check refuses forward (#8797). A measured row (any
  // verdict) and a required key decide it instead, as on the forward deploy.
  // One the record cannot prove (a failed op's attempted bag added it) is a
  // `readOnlyCandidates` entry, which only a live readback can prove.
  for (const property of Object.keys(removedFrom)) {
    if (Object.hasOwn(measured, property)) continue;
    if (topLevelRequiredDecides(resourceType, property)) continue;
    if (keep.includes(property) || secret.includes(property)) continue;
    if (restoredHolds(property)) continue;
    if (holdsNothing(removedFrom[property])) continue;
    if (superseded(property)) continue;
    if (!readOnlyRemovalNeedsProof(resourceType, property, removedFrom[property])) continue;
    const refusal =
      provenance === undefined
        ? undefined
        : provenReadOnlyRemovalRefusal(resourceType, property, provenance);
    if (refusal === undefined) {
      // A secret one could never be copied from a read-back: never read.
      const isSecret = secretShaped(removedFrom[property]) || markedSecret(markers, property);
      if (isSecret) {
        readOnlyUnchecked[property] = uncheckedReadOnlyRemoval(property);
        secret.push(property);
      } else readOnlyCandidates.push(property);
      continue;
    }
    readOnlyProven[property] = refusal;
    sort(property);
  }
  return out;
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
  table: RemovalTable,
  readbackOmitted = false
): string {
  const t = removalText(table, logicalId, resourceType, property, 'declare', readbackOmitted);
  return (
    `  Rollback: ${safe(logicalId)} (${safe(resourceType)}): AWS may keep the ` +
    `${safe(property)} the reverted update sent, which the restored record lacks: ` +
    `${t.cause}. ${why}, ` +
    `so the revert sends the recorded properties. If AWS still holds ${safe(property)}, ` +
    `no deploy or drift will show it: ${t.nextStep}.`
  );
}

const SECRET_WHY = 'Its value is a secret reference or masked, which cdkd does not copy';

/**
 * Why the removal cannot be applied and what to do: #8171's text for a proven
 * read-model omission (#8184), else the #8040 row, else the #8081 ledger's.
 */
function removalText(
  table: RemovalTable,
  logicalId: string,
  resourceType: string,
  property: string,
  verb: 'keep' | 'declare',
  readbackOmitted = false
): { cause: string; nextStep: string } {
  if (readbackOmitted) return ccReadbackOmittedRemovalText(logicalId, resourceType, property);
  const m =
    table.get(resourceType)?.[property] ??
    (topLevelRequiredDecides(resourceType, property)
      ? topLevelRequiredRemovalMeasurement(property)
      : undefined);
  if (!refusesRemoval(m) && ccWriteOnlyRemovalLedgerOwns(resourceType, property)) {
    return ccWriteOnlyRemovalText(logicalId, resourceType, property);
  }
  return {
    cause: m?.cause ?? 'AWS cannot apply the removal',
    nextStep: m?.nextStep ?? `${verb} ${safe(property)} in the template`,
  };
}

/** A write-only value a failed op's revert cannot read back (go-to-k/cdkd#8081). */
const WRITE_ONLY_WHY = 'Cloud Control never reads a write-only value back';

/** A key whose read-model omission a failed op's revert cannot read back (go-to-k/cdkd#8184). */
const READBACK_OMITTED_WHY = "Cloud Control's read model of this resource never returns it";

/**
 * The warning for a removal #8171 only warns about (an `'unproven'`
 * omission): the revert sends it, and AWS may keep the value. Names no value.
 */
function unprovenOmissionWarning(
  logicalId: string,
  resourceType: string,
  property: string
): string {
  const name = safe(property);
  return (
    `  Rollback: ${safe(logicalId)} (${safe(resourceType)}): the revert removes ${name}, but ` +
    `this resource's recorded AWS read-back lacks ${name}, so Cloud Control's read model may ` +
    `never return it and AWS may keep the value (go-to-k/cdkd#8171). Check ${name} in AWS ` +
    `afterwards; if it stayed, declare it in the template or replace the resource ` +
    `(--replace-resource ${safe(logicalId)}, with --force-stateful-recreation where cdkd ` +
    `refuses that as stateful) to create it without ${name}.`
  );
}

/** The replay's warning for one kept property. Names no value. */
export function keptRemovalWarning(
  logicalId: string,
  resourceType: string,
  property: string,
  table: RemovalTable = CC_TOP_LEVEL_REMOVALS,
  /** A proven read-model omission (go-to-k/cdkd#8184): #8171's words. */
  readbackOmitted = false
): string {
  const t = removalText(table, logicalId, resourceType, property, 'keep', readbackOmitted);
  // A read-model omission proves Cloud Control cannot read the key back, not
  // that the forward update applied it: AWS MAY hold the value (#8184).
  const holds = readbackOmitted
    ? 'The restored record holds the value the reverted update sent, which AWS may hold and Cloud Control cannot read back'
    : 'The restored record holds the value AWS keeps';
  const row = table.get(resourceType)?.[property];
  // Only a row conditioned on its siblings (the EventBridge archive's) is
  // refused for omitting them all; the rest for omitting this one property.
  // A proof refuses at plan time only while the record holds AWS's read-back
  // (#8797); without one, Cloud Control refuses the update itself.
  const refusal =
    row !== undefined && PROVEN_ROWS.has(row)
      ? `a Cloud Control deploy of a template without ${safe(property)} is refused, before any ` +
        `AWS call while the record holds AWS's read-back of it, else by Cloud Control`
      : !row?.onlyViaCloudControl
        ? `a deploy of a template without ${safe(property)} is refused`
        : row.onlyWhileUndeclared !== undefined
          ? 'Cloud Control deploys are refused if the template omits all mutable settings'
          : `a Cloud Control deploy of a template without ${safe(property)} is refused${besideText(row)}`;
  return (
    `  Rollback: ${safe(logicalId)} (${safe(resourceType)}): ${safe(property)} is kept, not removed: ` +
    `${t.cause}. ${holds}, ` +
    `so ${refusal}. ` +
    `Instead: ${t.nextStep}.`
  );
}

/** The sibling condition of a conditioned refusal, for the warning (#8643, #8673). */
function besideText(row: CcRemovalMeasurement): string {
  const member = row.onlyWhileMemberDeclared;
  if (member) return ` while ${safe(member.property)} declares ${safe(member.member)}`;
  const declared = row.onlyWhileDeclared;
  return declared ? ` while it declares ${declared.map(safe).join(' or ')}` : '';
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

/** A COMPLETED op's revert classification, for {@link keepRecordedCcRemovals}. */
export function classifyRevert(input: {
  resourceType: string;
  restored: ResourceState;
  current: ResourceState;
  table?: RemovalTable;
  viaCloudControl?: boolean;
}): ReturnType<typeof classifyCcRemovals> {
  return classifyCcRemovals(
    input.resourceType,
    input.restored.properties,
    input.current.properties,
    input.table ?? CC_TOP_LEVEL_REMOVALS,
    [input.restored, input.current],
    input.viaCloudControl === true,
    input.current
  );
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
  /** Receives only the names copied into the returned record, as in keepLiveCcRemovals. */
  held?: string[];
  warn: (message: string) => void;
  table?: RemovalTable;
  /** The revert goes through Cloud Control: refused write-only removals count (#8081). */
  viaCloudControl?: boolean;
  /**
   * go-to-k/cdkd#8811: {@link readOnlyProofReadback}'s answer: the read-only
   * blocks the forward record's read model cannot prove (a deploy captures it
   * only after its last op) and AWS's read-back that proves them. Its
   * candidates are judged as computed there, so the two cannot drift.
   */
  readOnlyProof?: ReadOnlyProof | undefined;
  /**
   * {@link classifyRevert}'s answer when the caller already computed it (for
   * {@link readOnlyProofReadback}), so both judge one classification.
   */
  classified?: ReturnType<typeof classifyCcRemovals>;
  /** Receives the kept names the read-back proved, for the op's masker check. */
  readbackHeld?: string[];
}): ResourceState {
  const baseTable = input.table ?? CC_TOP_LEVEL_REMOVALS;
  const currentProps = input.current.properties;
  const {
    keep: kept,
    secret,
    readbackOmitted,
    unproven,
    readOnlyProven,
    readOnlyCandidates,
    readOnlyUnchecked,
  } = input.classified ?? classifyRevert(input);
  // go-to-k/cdkd#8811: what the forward record cannot prove, the read-back
  // can; the kept value is still the forward record's.
  const readbackProven: string[] = [];
  const proof = input.readOnlyProof;
  for (const property of proof?.candidates ?? []) {
    if (!readOnlyCandidates.includes(property)) continue;
    const refusal = readOnlyRemovalRefusalOn(
      input.resourceType,
      property,
      currentProps?.[property],
      proof!.readback
    );
    if (refusal === undefined) continue;
    readOnlyProven[property] = refusal;
    const isSecret =
      secretShaped(currentProps?.[property]) ||
      secretShaped(proof!.readback[property]) ||
      markedSecret([input.restored, input.current], property);
    (isSecret ? secret : kept).push(property);
    if (!isSecret) readbackProven.push(property);
  }
  const table = withProvenRows(baseTable, input.resourceType, {
    ...readOnlyUnchecked,
    ...readOnlyProven,
  });
  const omitted = (property: string): boolean => readbackOmitted.includes(property);
  for (const property of secret) {
    input.warn(
      mayKeepWarning(
        input.logicalId,
        input.resourceType,
        property,
        SECRET_WHY,
        table,
        omitted(property)
      )
    );
  }
  // go-to-k/cdkd#8184 review: the keep is decided on the forward record, but
  // the next deploy judges the RESTORED one (its `provisionedBy`, its observed
  // bag). A proven key that record would not refuse to remove (a pre-v7 or
  // SDK-provisioned previous record) is not kept: the next deploy would drop
  // it silently anyway, so it is warned about like an unproven one.
  const build = (keys: readonly string[]): ResourceState =>
    withCarriedReadbackProof(
      withProperties(input.restored, new Map(keys.map((p) => [p, currentProps![p]]))),
      input.current,
      keys.filter(omitted)
    );
  const trial = build(kept);
  const unrefused = kept.filter(
    (p) => omitted(p) && !decideCcReadbackOmittedRemoval(input.resourceType, p, trial).refused
  );
  const final = kept.filter((p) => !unrefused.includes(p));
  for (const property of [
    ...unproven.filter((p) => !Object.hasOwn(readOnlyProven, p)),
    ...unrefused,
  ]) {
    input.warn(unprovenOmissionWarning(input.logicalId, input.resourceType, property));
  }
  if (final.length === 0) return input.restored;
  input.held?.push(...final);
  input.readbackHeld?.push(...final.filter((p) => readbackProven.includes(p)));
  for (const property of final) {
    input.warn(
      keptRemovalWarning(input.logicalId, input.resourceType, property, table, omitted(property))
    );
  }
  return unrefused.length === 0 ? trial : build(final);
}

/**
 * go-to-k/cdkd#8184: `restored` with the forward record's read-model proof
 * (`ccReadModelOmittedKeys`) for each kept key, carried with the value it
 * copies from that record, so the next deploy without the key is refused as
 * #8171 refuses it. Never minted: a key the forward record does not prove, or
 * a `restored` value differing from the proven record's, carries nothing.
 */
export function withCarriedReadbackProof(
  restored: ResourceState,
  forward: Pick<ResourceState, 'properties' | 'ccReadModelOmittedKeys'>,
  keys: readonly string[]
): ResourceState {
  const carried = keys.filter(
    (key) =>
      forward.ccReadModelOmittedKeys?.includes(key) === true &&
      restored.properties?.[key] !== undefined &&
      isDeepStrictEqual(restored.properties[key], forward.properties?.[key])
  );
  if (carried.length === 0) return restored;
  const proof = [...new Set([...(restored.ccReadModelOmittedKeys ?? []), ...carried])].sort();
  return { ...restored, ccReadModelOmittedKeys: proof };
}

/**
 * go-to-k/cdkd#8811: a revert removing a block that holds read-only members
 * whose read-back failed. Sent, the removal is refused whenever AWS holds such
 * a member, so the op is refused before the update with the read's cause
 * (`cause`, already masked) and the next step. Names schema names only.
 */
export function unreadReadOnlyBlockRefusal(
  logicalId: string,
  resourceType: string,
  properties: readonly string[],
  cause: string
): Error {
  const names = properties.map(safe).join(', ');
  return new Error(
    `Rollback refused for ${safe(logicalId)} (${safe(resourceType)}): the revert removes ${names}, ` +
      `which ${properties.length === 1 ? 'holds' : 'hold'} read-only members, and reading the resource ` +
      `back to tell whether AWS holds them failed (${cause}); Cloud Control refuses such a removal ` +
      `while AWS holds them. Retry the rollback once ${safe(logicalId)} can be read, or keep ${names} ` +
      `in the template and deploy again.`
  );
}

/** The masked cause of a failed read, for {@link unreadReadOnlyBlockRefusal}. */
function readFailureCause(error: unknown, mask: ((text: string) => string) | undefined): string {
  const text = error instanceof Error ? error.message : String(error);
  return (mask ?? ((t: string) => t))(text);
}

const NOT_READ = 'the provider returned no model';

/** A read answering nothing: no model, or an empty one (no resource reads back as `{}`). */
function answeredNothing(read: unknown): read is null | undefined | Record<string, never> {
  return read == null || (typeof read === 'object' && Object.keys(read).length === 0);
}

/** {@link readOnlyProofReadback}'s answer. */
export interface ReadOnlyProof {
  readonly candidates: readonly string[];
  readonly readback: Record<string, unknown>;
}

/**
 * Whether the op's mask changes `value`: its JSON text or any scalar leaf,
 * since a needle the JSON text escapes (a quote) or a short one only matched
 * whole is missed in the text alone.
 */
export function maskChanges(mask: (text: string) => string, value: unknown): boolean {
  const text = JSON.stringify(value) ?? '';
  if (mask(text) !== text) return true;
  const leaves = (node: unknown): unknown[] =>
    Array.isArray(node)
      ? node.flatMap(leaves)
      : node !== null && typeof node === 'object'
        ? Object.values(node).flatMap(leaves)
        : [node];
  return leaves(value).some((leaf) => {
    if (leaf === undefined || leaf === null) return false;
    const raw = String(leaf);
    return raw !== '' && mask(raw) !== raw;
  });
}

/**
 * go-to-k/cdkd#8811: AWS's read-back for a COMPLETED op's revert, read once
 * only when a removal of a block holding read-only members is left that the
 * forward record's read model cannot prove; `undefined` when none is (no
 * AWS call). A failed read refuses the op ({@link unreadReadOnlyBlockRefusal}).
 * A rollback only: an ordinary deploy never reaches it.
 */
export async function readOnlyProofReadback(
  provider: ResourceProvider,
  op: { readonly logicalId: string; readonly resourceType: string },
  physicalId: string,
  restored: ResourceState,
  /** {@link classifyRevert}'s, the one handed to {@link keepRecordedCcRemovals}. */
  readOnlyCandidates: readonly string[],
  mask?: (text: string) => string
): Promise<ReadOnlyProof | undefined> {
  if (readOnlyCandidates.length === 0) return undefined;
  let read: Awaited<ReturnType<NonNullable<ResourceProvider['readCurrentState']>>>;
  try {
    read = await withGuardReadRetry(
      async () =>
        provider.readCurrentState?.(
          physicalId,
          op.logicalId,
          op.resourceType,
          restored.properties ?? {}
        ),
      'kept-removal readback',
      { silent: true }
    );
  } catch (error) {
    throw unreadReadOnlyBlockRefusal(
      op.logicalId,
      op.resourceType,
      readOnlyCandidates,
      readFailureCause(error, mask)
    );
  }
  // Gone from AWS: the update's own not-found error names that, and the
  // rollback's gone-resource handling decides what follows.
  if (read === RESOURCE_NOT_FOUND) return undefined;
  if (answeredNothing(read)) {
    throw unreadReadOnlyBlockRefusal(op.logicalId, op.resourceType, readOnlyCandidates, NOT_READ);
  }
  return { candidates: readOnlyCandidates, readback: read };
}

/**
 * A FAILED op's revert: `removedFrom` is its previous side (the attempted
 * bag, or the record). When a row counts, AWS is read once: each kept
 * property AWS holds is set on `restored` from the readback and warned; one
 * AWS does not hold is left to the revert, which removes nothing live. An
 * unanswered read warns per property and returns `restored` unchanged, or
 * refuses the op when a block holding read-only members is among them
 * (go-to-k/cdkd#8811).
 */
export async function keepLiveCcRemovals(
  provider: ResourceProvider,
  /** `revertVia`: the revert's route; through Cloud Control, write-only removals count (#8081). */
  op: {
    readonly logicalId: string;
    readonly resourceType: string;
    readonly revertVia?: string;
    /**
     * go-to-k/cdkd#8811: on the automatic rollback, the names this op's update
     * left unsettled. Its attempted bag is dropped, so a block it ADDED is in
     * neither bag, yet the convergence puts AWS's value back on the previous
     * side and the revert removes it: such a name is a candidate too, judged
     * on the read-back alone.
     */
    readonly unsettledNames?: ReadonlySet<string> | undefined;
    /**
     * The op's attempted bag, even when `removedFrom` is not it (the automatic
     * rollback): a secret-shaped attempted value makes a kept block a secret,
     * never read into the record.
     */
    readonly attemptedProperties?: Record<string, unknown> | undefined;
  },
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
  const baseTable = options.table ?? CC_TOP_LEVEL_REMOVALS;
  const { logicalId, resourceType } = op;
  const viaCloudControl = op.revertVia !== undefined && op.revertVia !== 'sdk';
  const classified = classifyCcRemovals(
    resourceType,
    restored.properties,
    options.removedFrom,
    baseTable,
    [restored, options.current],
    viaCloudControl,
    // go-to-k/cdkd#8184: the attempted bag carries no provenance of its own;
    // only a key the record the revert addresses holds is judged, by its proof.
    options.current
  );
  let table = withProvenRows(baseTable, resourceType, {
    ...classified.readOnlyUnchecked,
    ...classified.readOnlyProven,
  });
  const omitted = (property: string): boolean => classified.readbackOmitted.includes(property);
  // The readback is plaintext: a secret-shaped attempted value is never read
  // into the record.
  for (const property of classified.secret) {
    options.warn(
      mayKeepWarning(logicalId, resourceType, property, SECRET_WHY, table, omitted(property))
    );
  }
  // A #8171 omission the readback proves a read-only block instead (#8811)
  // is no omission: its warning waits for the read.
  const warnUnproven = (except: ReadonlySet<string> = new Set()): void => {
    for (const property of classified.unproven) {
      if (except.has(property)) continue;
      options.warn(unprovenOmissionWarning(logicalId, resourceType, property));
    }
  };
  // go-to-k/cdkd#8184: a key the read model omits is never in the readback
  // either, so whether the failed update applied it is unknown: warned, never
  // sent, as a write-only one is.
  for (const property of classified.keep.filter(omitted)) {
    options.warn(
      mayKeepWarning(logicalId, resourceType, property, READBACK_OMITTED_WHY, table, true)
    );
  }
  // A write-only value is never in the readback, so whether the failed update
  // applied it is unknown: warned, never sent (#8081).
  // A write-only key the top-level required pre-flight decides is no
  // ledger's (#8100), and its value is never in the readback either.
  const isWriteOnlyRow = (property: string): boolean =>
    (!refusesRemoval(table.get(resourceType)?.[property]) &&
      ccWriteOnlyRemovalLedgerOwns(resourceType, property)) ||
    (snapshotWriteOnlyTopLevelKeys(resourceType).has(property) &&
      topLevelRequiredDecides(resourceType, property));
  for (const property of classified.keep.filter(isWriteOnlyRow)) {
    options.warn(mayKeepWarning(logicalId, resourceType, property, WRITE_ONLY_WHY, table));
  }
  const candidates = classified.keep.filter(
    (property) => !isWriteOnlyRow(property) && !omitted(property)
  );
  const measuredRows = table.get(resourceType) ?? {};
  const unsettledAdded = viaCloudControl
    ? [...(op.unsettledNames ?? [])].filter(
        (property) =>
          !MERGE_SEMANTICS_KEYS.has(property) &&
          !Object.hasOwn(measuredRows, property) &&
          !topLevelRequiredDecides(resourceType, property) &&
          holdsNothing(restored.properties?.[property]) &&
          holdsNothing(options.removedFrom?.[property]) &&
          readOnlyRemovalMayNeedProof(resourceType, property)
      )
    : [];
  const readOnlyCandidates = [...classified.readOnlyCandidates, ...unsettledAdded];
  if (candidates.length === 0 && readOnlyCandidates.length === 0) {
    warnUnproven();
    return restored;
  }
  let live: Record<string, unknown> | undefined;
  let readFailure: string = NOT_READ;
  let gone = false;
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
    gone = read === RESOURCE_NOT_FOUND;
    live = read === RESOURCE_NOT_FOUND || answeredNothing(read) ? undefined : read;
  } catch (error) {
    // Unanswered, as an absent reader is: warned below, never sent.
    live = undefined;
    readFailure = readFailureCause(error, options.mask);
  }
  if (live === undefined) {
    // go-to-k/cdkd#8811: a removal of a block holding read-only members is
    // refused by Cloud Control whenever AWS holds one, so the op is refused
    // here, with the read's cause, rather than sent.
    // A resource gone from AWS is not refused here: the rollback's
    // gone-resource handling decides it.
    if (readOnlyCandidates.length > 0 && !gone) {
      throw unreadReadOnlyBlockRefusal(logicalId, resourceType, readOnlyCandidates, readFailure);
    }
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
    warnUnproven();
    return restored;
  }
  // go-to-k/cdkd#8811: a block only the attempted bag holds is proven by the
  // readback, as the plan check proves it on a record's read model.
  const liveProven: Record<string, CcRemovalMeasurement> = {};
  for (const property of readOnlyCandidates) {
    // A name only AWS holds (`unsettledAdded`) is judged on its live value.
    const recorded = unsettledAdded.includes(property)
      ? live[property]
      : options.removedFrom?.[property];
    const refusal = readOnlyRemovalRefusalOn(resourceType, property, recorded, live);
    if (refusal === undefined) continue;
    liveProven[property] = refusal;
  }
  table = withProvenRows(table, resourceType, liveProven);
  warnUnproven(new Set(Object.keys(liveProven)));
  // A secret-shaped attempted value or a secrecy marker on either record
  // makes it a secret, as `sort` does: never read into the record.
  for (const property of Object.keys(liveProven)) {
    if (
      !secretShaped(options.removedFrom?.[property]) &&
      !secretShaped(op.attemptedProperties?.[property]) &&
      !markedSecret([restored, options.current], property)
    ) {
      continue;
    }
    delete liveProven[property];
    options.warn(mayKeepWarning(logicalId, resourceType, property, SECRET_WHY, table));
  }
  const held: string[] = [];
  for (const property of [...candidates, ...Object.keys(liveProven)]) {
    if (holdsNothing(live[property])) continue;
    // A readback the op's mask changes is plaintext of a known secret: never
    // copied into the record.
    // The attempted bag's secrecy holds on every arm: the automatic rollback's
    // `removedFrom` is the record, not the bag the failed update sent.
    if (
      secretShaped(live[property]) ||
      secretShaped(op.attemptedProperties?.[property]) ||
      (options.mask !== undefined && maskChanges(options.mask, live[property]))
    ) {
      options.warn(mayKeepWarning(logicalId, resourceType, property, SECRET_WHY, table));
      continue;
    }
    held.push(property);
    options.warn(keptRemovalWarning(logicalId, resourceType, property, table));
  }
  options.held?.push(...held);
  if (held.length === 0) return restored;
  // #8724: a value read from AWS, not declared by a template.
  return withAwsReadRecordedKeys(
    withProperties(restored, new Map(held.map((p) => [p, live[p]]))),
    held
  );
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
    if (!maskChanges(mask, desired?.[property])) continue;
    throw new Error(
      `Rollback refused for ${logicalId}: the value kept for ${property} is a secret, ` +
        `which cdkd does not copy into the record. Set ${property} in the template and deploy again.`
    );
  }
}
