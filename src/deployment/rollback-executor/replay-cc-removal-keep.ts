/**
 * A revert must not send a removal Cloud Control drops or refuses: keep AWS's value on the
 * restored record and warn. Never copy a secret or masked value.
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
  removalKeepsSetting,
  decideCcWriteOnlyRemoval,
  swapKeyDeclared,
} from '../../provisioning/cc-write-only-removals.js';
import {
  ccReadbackOmittedRemovalText,
  completedUnreadRemovalText,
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
import { completeLiveRead } from '../complete-live-read.js';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../secret-redaction/recorded-secrecy.js';

type RemovalTable = ReadonlyMap<string, Readonly<Record<string, CcRemovalMeasurement>>>;

const PROVEN_ROWS = new WeakSet<CcRemovalMeasurement>();

function withProvenRows(
  table: RemovalTable,
  resourceType: string,
  proven: Readonly<Record<string, CcRemovalMeasurement>>
): RemovalTable {
  if (Object.keys(proven).length === 0) return table;
  for (const row of Object.values(proven)) PROVEN_ROWS.add(row);
  return new Map([...table, [resourceType, { ...table.get(resourceType), ...proven }]]);
}

function holdsNothing(value: unknown): boolean {
  return value === undefined || value === null || (Array.isArray(value) && value.length === 0);
}

function secretShaped(value: unknown): boolean {
  return mentionsMask(value) || valueMentionsDynamicReference(value);
}

type MarkerRecords = readonly (
  | Pick<ResourceState, 'noEchoLeaves' | 'derivedSecretLeaves' | 'observedMaskedLeaves'>
  | undefined
)[];

function markedSecret(records: MarkerRecords, property: string): boolean {
  return records.some((record) =>
    [record?.noEchoLeaves, record?.derivedSecretLeaves, record?.observedMaskedLeaves].some(
      (leaves) => Array.isArray(leaves) && leaves.some((path) => path?.[0] === property)
    )
  );
}

export function classifyCcRemovals(
  resourceType: string,
  restored: Record<string, unknown> | undefined,
  removedFrom: Record<string, unknown> | undefined,
  table: RemovalTable = CC_TOP_LEVEL_REMOVALS,
  markers: MarkerRecords = [],
  viaCloudControl = false,
  provenance?: ReadbackRecord
): {
  keep: string[];
  secret: string[];
  readbackOmitted: string[];
  unproven: string[];
  settingsLeft: string[];
  readOnlyProven: Record<string, CcRemovalMeasurement>;
  readOnlyCandidates: string[];
  readOnlyUnchecked: Record<string, CcRemovalMeasurement>;
} {
  const keep: string[] = [];
  const secret: string[] = [];
  const readbackOmitted: string[] = [];
  const unproven: string[] = [];
  const settingsLeft: string[] = [];
  const readOnlyProven: Record<string, CcRemovalMeasurement> = {};
  const readOnlyCandidates: string[] = [];
  const readOnlyUnchecked: Record<string, CcRemovalMeasurement> = {};
  const out = {
    keep,
    secret,
    readbackOmitted,
    unproven,
    settingsLeft,
    readOnlyProven,
    readOnlyCandidates,
    readOnlyUnchecked,
  };
  const measured = table.get(resourceType) ?? {};
  if (removedFrom === undefined) return out;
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
    const declared = (sibling: string): boolean => declaresCcProperty(restored?.[sibling]);
    // The two records are parsed apart: hand over one reference when a sibling holds the same value.
    const sides = (key: string): readonly [unknown, unknown] => {
      const held = removedFrom[key];
      const wanted = restored?.[key];
      return isDeepStrictEqual(held, wanted) ? [held, held] : [held, wanted];
    };
    if (!refusalAppliesBeside(measurement, declared, sides)) continue;
    sort(property);
  }
  if (!viaCloudControl) return out;
  // A superseding alternative is no removal; keeping it would send both definitions (Body and
  // BodyS3Location).
  const restoredDeclares = (key: string): boolean => declaresCcProperty(restored?.[key]);
  const superseded = (property: string): boolean =>
    supersedingAlternative(
      resourceType,
      property,
      (sibling) =>
        restoredDeclares(sibling) && !isDeepStrictEqual(restored?.[sibling], removedFrom[sibling]),
      restoredDeclares
    ) !== undefined;
  for (const property of Object.keys(removedFrom)) {
    if (!topLevelRequiredDecides(resourceType, property)) continue;
    if (keep.includes(property) || secret.includes(property)) continue;
    if (restoredHolds(property)) continue;
    if (holdsNothing(removedFrom[property])) continue;
    sort(property);
  }
  for (const property of Object.keys(removedFrom)) {
    if (!ccWriteOnlyRemovalLedgerOwns(resourceType, property)) continue;
    if (keep.includes(property) || secret.includes(property)) continue;
    if (restoredHolds(property)) continue;
    if (holdsNothing(removedFrom[property])) continue;
    if (superseded(property)) continue;
    const decision = decideCcWriteOnlyRemoval(
      resourceType,
      property,
      undefined,
      (sibling, kind) => swapKeyDeclared(restored, sibling, kind),
      (sibling) => !holdsNothing(removedFrom[sibling]) && !restoredHolds(sibling)
    );
    if (!decision.refused) {
      if (removalKeepsSetting(resourceType, property)) settingsLeft.push(property);
      continue;
    }
    sort(property);
  }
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

export function ccRemovalsAwsKeeps(
  resourceType: string,
  restored: Record<string, unknown> | undefined,
  removedFrom: Record<string, unknown> | undefined,
  table: RemovalTable = CC_TOP_LEVEL_REMOVALS
): string[] {
  return classifyCcRemovals(resourceType, restored, removedFrom, table).keep;
}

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

const WRITE_ONLY_WHY = 'Cloud Control never reads a write-only value back';

const READBACK_OMITTED_WHY = "Cloud Control's read model of this resource never returns it";

function settingLeftWarning(
  logicalId: string,
  resourceType: string,
  property: string,
  applied: boolean
): string {
  return (
    `  Rollback: ${safe(logicalId)} (${safe(resourceType)}): the restored template does not declare ` +
    `${safe(property)}, and AWS ${applied ? 'keeps' : 'may keep'} the setting the reverted deploy sent. ` +
    `Declare ${safe(property)} with the setting you want and deploy again.`
  );
}

function unprovenOmissionWarning(
  logicalId: string,
  resourceType: string,
  property: string
): string {
  const name = safe(property);
  const measured = completedUnreadRemovalText(resourceType, property);
  if (measured !== undefined) {
    return (
      `  Rollback: ${safe(logicalId)} (${safe(resourceType)}): the revert removes ${name}. ` +
      measured
    );
  }
  return (
    `  Rollback: ${safe(logicalId)} (${safe(resourceType)}): the revert removes ${name}, but ` +
    `this resource's recorded AWS read-back lacks ${name}, so Cloud Control's read model may ` +
    `never return it and AWS may keep the value (go-to-k/cdkd#8171). Check ${name} in AWS ` +
    `afterwards; if it stayed, declare it in the template or replace the resource ` +
    `(--replace-resource ${safe(logicalId)}, with --force-stateful-recreation where cdkd ` +
    `refuses that as stateful) to create it without ${name}.`
  );
}

export function keptRemovalWarning(
  logicalId: string,
  resourceType: string,
  property: string,
  table: RemovalTable = CC_TOP_LEVEL_REMOVALS,
  readbackOmitted = false
): string {
  const t = removalText(table, logicalId, resourceType, property, 'keep', readbackOmitted);
  const holds = readbackOmitted
    ? 'The restored record holds the value the reverted update sent, which AWS may hold and Cloud Control cannot read back'
    : 'The restored record holds the value AWS keeps';
  const row = table.get(resourceType)?.[property];
  const refusal =
    row !== undefined && PROVEN_ROWS.has(row)
      ? `a Cloud Control deploy of a template without ${safe(property)} is refused, before any ` +
        `AWS call while the record holds AWS's read-back of it, else by Cloud Control`
      : !row?.onlyViaCloudControl
        ? `a deploy of a template without ${safe(property)} is refused${row ? besideText(row) : ''}`
        : row.onlyWhileRecordedMember !== undefined
          ? `a Cloud Control deploy of a template without ${safe(property)} is refused` +
            (row.onlyWhileUndeclared
              ? ` while it omits ${row.onlyWhileUndeclared.map(safe).join(' and ')} too`
              : '')
          : row.onlyWhileUndeclared !== undefined && row.onlyWhileUndeclared.length > 1
            ? 'Cloud Control deploys are refused if the template omits all mutable settings'
            : `a Cloud Control deploy of a template without ${safe(property)} is refused${besideText(row)}`;
  return (
    `  Rollback: ${safe(logicalId)} (${safe(resourceType)}): ${safe(property)} is kept, not removed: ` +
    `${t.cause}. ${holds}, ` +
    `so ${refusal}. ` +
    `Instead: ${t.nextStep}.`
  );
}

function besideText(row: CcRemovalMeasurement): string {
  const member = row.onlyWhileMemberDeclared;
  const sibling = row.onlyWhileSiblingValue;
  const conditions = [
    member && `${safe(member.property)} declares ${safe(member.member)}`,
    row.onlyWhileDeclared && `it declares ${row.onlyWhileDeclared.map(safe).join(' or ')}`,
    row.onlyWhileUndeclared && `it omits ${row.onlyWhileUndeclared.map(safe).join(' and ')} too`,
    sibling &&
      `it sets ${safe(sibling.property)} to ${sibling.values.map(String).map(safe).join(' or ')}` +
        (sibling.orUndeclared ? ', or omits it' : ''),
  ].filter((text) => text !== undefined);
  const others = row.unlessSiblingChanges;
  return (
    (conditions.length > 0 ? ` while ${conditions.join(' and ')}` : '') +
    (others ? ` unless it also changes ${others.map(safe).join(' or ')}` : '') +
    (row.liftNeedsUnchanged ? ` and leaves ${safe(row.liftNeedsUnchanged)} unchanged` : '')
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

export function keepRecordedCcRemovals(input: {
  logicalId: string;
  resourceType: string;
  restored: ResourceState;
  current: ResourceState;
  held?: string[];
  warn: (message: string) => void;
  table?: RemovalTable;
  viaCloudControl?: boolean;
  readOnlyProof?: ReadOnlyProof | undefined;
  classified?: ReturnType<typeof classifyCcRemovals>;
  readbackHeld?: string[];
}): ResourceState {
  const baseTable = input.table ?? CC_TOP_LEVEL_REMOVALS;
  const currentProps = input.current.properties;
  const {
    keep: kept,
    secret,
    readbackOmitted,
    unproven,
    settingsLeft,
    readOnlyProven,
    readOnlyCandidates,
    readOnlyUnchecked,
  } = input.classified ?? classifyRevert(input);
  const readbackProven: string[] = [];
  for (const property of settingsLeft) {
    input.warn(settingLeftWarning(input.logicalId, input.resourceType, property, true));
  }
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
  // The next deploy judges the RESTORED record, so keep a proven key only if that record would
  // also refuse its removal.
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

/** Carry the forward record's read-model proof with the copied value; never mint one. */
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

function readFailureCause(error: unknown, mask: ((text: string) => string) | undefined): string {
  const text = error instanceof Error ? error.message : String(error);
  return (mask ?? ((t: string) => t))(text);
}

const NOT_READ = 'the provider returned no model';

function answeredNothing(read: unknown): read is null | undefined | Record<string, never> {
  return read == null || (typeof read === 'object' && Object.keys(read).length === 0);
}

export interface ReadOnlyProof {
  readonly candidates: readonly string[];
  readonly readback: Record<string, unknown>;
}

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

export async function readOnlyProofReadback(
  provider: ResourceProvider,
  op: { readonly logicalId: string; readonly resourceType: string },
  physicalId: string,
  restored: ResourceState,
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
    await completeLiveRead(provider, { ...op, physicalId }, read, restored);
  } catch (error) {
    throw unreadReadOnlyBlockRefusal(
      op.logicalId,
      op.resourceType,
      readOnlyCandidates,
      readFailureCause(error, mask)
    );
  }
  if (read === RESOURCE_NOT_FOUND) return undefined;
  if (answeredNothing(read)) {
    throw unreadReadOnlyBlockRefusal(op.logicalId, op.resourceType, readOnlyCandidates, NOT_READ);
  }
  return { candidates: readOnlyCandidates, readback: read };
}

export async function keepLiveCcRemovals(
  provider: ResourceProvider,
  op: {
    readonly logicalId: string;
    readonly resourceType: string;
    readonly revertVia?: string;
    readonly unsettledNames?: ReadonlySet<string> | undefined;
    readonly attemptedProperties?: Record<string, unknown> | undefined;
  },
  physicalId: string,
  restored: ResourceState,
  options: {
    removedFrom: Record<string, unknown> | undefined;
    current?: ResourceState | undefined;
    mask?: (text: string) => string;
    warn: (message: string) => void;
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
    options.current
  );
  let table = withProvenRows(baseTable, resourceType, {
    ...classified.readOnlyUnchecked,
    ...classified.readOnlyProven,
  });
  const omitted = (property: string): boolean => classified.readbackOmitted.includes(property);
  for (const property of classified.secret) {
    options.warn(
      mayKeepWarning(logicalId, resourceType, property, SECRET_WHY, table, omitted(property))
    );
  }
  for (const property of classified.settingsLeft) {
    options.warn(settingLeftWarning(logicalId, resourceType, property, false));
  }
  const warnUnproven = (except: ReadonlySet<string> = new Set()): void => {
    for (const property of classified.unproven) {
      if (except.has(property)) continue;
      options.warn(unprovenOmissionWarning(logicalId, resourceType, property));
    }
  };
  // A key the read model omits is never in the readback, so whether the failed update applied it
  // is unknown: warn, never send it.
  for (const property of classified.keep.filter(omitted)) {
    options.warn(
      mayKeepWarning(logicalId, resourceType, property, READBACK_OMITTED_WHY, table, true)
    );
  }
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
    const read = await withGuardReadRetry(
      async () =>
        provider.readCurrentState?.(physicalId, logicalId, resourceType, restored.properties ?? {}),
      'kept-removal readback',
      { silent: true }
    );
    await completeLiveRead(
      provider,
      { logicalId, physicalId, resourceType },
      read,
      options.current ?? restored
    );
    gone = read === RESOURCE_NOT_FOUND;
    live = read === RESOURCE_NOT_FOUND || answeredNothing(read) ? undefined : read;
  } catch (error) {
    live = undefined;
    readFailure = readFailureCause(error, options.mask);
  }
  if (live === undefined) {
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
  const liveProven: Record<string, CcRemovalMeasurement> = {};
  for (const property of readOnlyCandidates) {
    const recorded = unsettledAdded.includes(property)
      ? live[property]
      : options.removedFrom?.[property];
    const refusal = readOnlyRemovalRefusalOn(resourceType, property, recorded, live);
    if (refusal === undefined) continue;
    liveProven[property] = refusal;
  }
  table = withProvenRows(table, resourceType, liveProven);
  warnUnproven(new Set(Object.keys(liveProven)));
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
  return withAwsReadRecordedKeys(
    withProperties(restored, new Map(held.map((p) => [p, live[p]]))),
    held
  );
}

/**
 * The masker is only full after op resolution, so re-check kept values here before the provider
 * call or record.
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
