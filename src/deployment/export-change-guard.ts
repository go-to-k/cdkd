import {
  siblingMovedOwners,
  siblingMoversOf,
} from '../analyzer/diff-calculator/sibling-moved-attrs.js';
import { referencedLogicalIds } from '../analyzer/skipped-outputs.js';
import {
  isMaskLeaf,
  mentionsMask,
  valueMentionsDynamicReference,
} from './secret-redaction/recorded-secrecy.js';
import { isDeepStrictEqual } from 'node:util';
import {
  extractGetAttRefs,
  hasComputedGetAtt,
  recordedAndDesiredOf,
} from '../analyzer/diff-calculator/in-place-promotion.js';
import {
  HAND_IN_PLACE_UPDATE_REVISION_ATTRS,
  HAND_IN_PLACE_UPDATE_STATUS_ATTRS,
  IN_PLACE_UPDATE_DERIVED_ATTRS,
  IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES,
  REF_READ,
  attributeMovedByChangedProperty,
} from '../analyzer/diff-calculator/shared.js';
import { CC_IN_PLACE_UPDATE_DERIVED_ATTRS } from '../analyzer/diff-calculator/in-place-cc-derived-attrs.generated.js';
import {
  REF_ARN_ATTRIBUTE_HEALED,
  snsTopicPolicyRefFromPhysicalId,
} from './intrinsic-resolver/ref-values/type-refs.js';
import { refStateLookupFromResource } from './intrinsic-resolver/ref-values.js';
import {
  ANOMALY_DETECTOR_ID_ATTRIBUTES,
  ANOMALY_DETECTOR_TYPE,
} from '../provisioning/anomaly-detector-id.js';
import { importableOutputKeys } from '../types/state.js';
import { canonicalizeRegion } from '../utils/aws-partition.js';
import { producerRecordKey } from '../state/record-keys.js';
import { SECRET_MASK } from './secret-redaction/pairs.js';
import type { ResourceChange, StackState } from '../types/state.js';
import type { CloudFormationTemplate, TemplateOutput } from '../types/resource.js';

/**
 * go-to-k/cdkd#6088: which of a stack's published exports a deploy's plan
 * would CHANGE or REMOVE. CloudFormation refuses such an update while another
 * stack imports the export (`Export ... cannot be updated as it is in use`);
 * cdkd refuses it from the consumers its state records (see
 * `refuseInUseExportChanges` in `deploy-engine/deploy-flow/plan-checks.ts`).
 *
 * This half reads no state bucket, so the everyday deploy never pays the
 * O(stacks) consumer scan: a stack that exports nothing returns at once, and
 * the scan runs only when this returns a non-empty list. A stack that does
 * export resolves each exported value against the plan's resolver context,
 * the same reads its outputs pass makes anyway.
 *
 * The verdict leans toward "affected" wherever it cannot decide, since an
 * affected export only triggers the scan and refuses only when a consumer
 * really imports it:
 *
 * - An export the record publishes that no condition-true template output
 *   names any more is REMOVED. An `Export.Name` that does not resolve to a
 *   string proves no name, so it keeps none.
 * - An export whose output references a resource this plan creates, deletes
 *   or replaces CHANGES: the new value is known only after deploy. The
 *   caller's `replaces` decides replacement.
 * - So does one reading an attribute an IN-PLACE update may move, by the
 *   diff calculator's own promotion rule (`in-place-promotion.ts`, arms 1-3):
 *   an attribute named after a changed property, or a derived attribute of
 *   the type (a launch template's version, a nested stack's `Outputs.*`, an
 *   RDS master secret's ARN when `ManageMasterUserPassword` changes). The
 *   diff context still holds the OLD value there, so resolving it would
 *   compare equal.
 * - One reading a CUSTOM RESOURCE this plan updates in place is DEFERRED
 *   (go-to-k/cdkd#6865): only the handler knows what it returns, and
 *   CloudFormation runs the update and refuses only when the export's value
 *   then differs (measured: it updates the custom resource, fails the stack,
 *   and its rollback re-invokes the handler with the old properties). The
 *   deploy re-checks it once the custom resources are updated
 *   (`refuseDeferredExportChanges`). It is `changed` up front instead when
 *   the value cannot be compared later (a published value holding `***`, a
 *   dynamic reference) or already differs at plan time.
 *   The caller (`refuseInUseExportChanges`) also keeps it `changed` when the
 *   plan replaces or deletes anything or updates a nested stack: those act
 *   irreversibly before the post-update check could run.
 * - Otherwise the value is resolved and compared with the published one. A
 *   value that does not resolve counts as changing only when it references a
 *   resource this plan touches. A published `***` (a `NoEcho` source) cannot
 *   be compared and is left alone.
 * - Nothing holding a `{{resolve:...}}` dynamic reference is resolved: this
 *   check must not issue a lookup, let alone read a secret. Such a name proves
 *   no name, and such a value is judged by the resources it references alone.
 *
 * Not seen: a replacement decided only while provisioning (an update AWS
 * refuses, replaced instead), and a change to a dynamic reference's own text.
 */
export interface AffectedExport {
  exportName: string;
  reason: 'removed' | 'changed' | 'deferred';
  /** `deferred` only: the output's `Value`, resolved again after provisioning. */
  value?: unknown;
  /**
   * `deferred` only (go-to-k/cdkd#7285): the plan-time `[arn, physicalId]`
   * respellings of the `Ref`s the value reads, so the post-update check passes
   * a value that moved only its spelling.
   */
  respelledRefs?: ReadonlyArray<readonly [string, string]>;
}

export async function findAffectedExports({
  template,
  conditions,
  changes,
  currentState,
  resolve,
  replaces,
  legacyMaskedReads,
}: {
  template: CloudFormationTemplate;
  conditions: Record<string, boolean>;
  changes: ReadonlyMap<string, ResourceChange>;
  currentState: Pick<StackState, 'outputs' | 'exportNames'> &
    Partial<Pick<StackState, 'resources'>>;
  resolve: (value: unknown) => Promise<unknown>;
  /** Whether the plan replaces `logicalId` (a `NO_CHANGE` row included). */
  replaces: (logicalId: string) => boolean;
  /**
   * go-to-k/cdkd#7097: the legacy nested-row reads this deploy rewrote from
   * plaintext to the mask (`maskLegacyTaintedRowOutputs`). Only an export
   * reading one of them may move from plaintext to the mask unchanged.
   */
  legacyMaskedReads?: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined;
}): Promise<AffectedExport[]> {
  const published = importableOutputKeys(currentState);
  if (published.length === 0) return [];
  const publishedSet = new Set(published);

  // The export names today's template still declares, with their output.
  // A record written before `exportNames` (schema v9) counts every outputs
  // key as importable, a plain output's own name included: such a key is
  // still published while today's template declares that output.
  const declared = new Map<string, TemplateOutput>();
  const legacy = currentState.exportNames === undefined;
  for (const [outputKey, output] of Object.entries(template.Outputs ?? {})) {
    if (output === null || typeof output !== 'object') continue;
    if (typeof output.Condition === 'string' && conditions[output.Condition] === false) continue;
    if (legacy && publishedSet.has(outputKey)) declared.set(outputKey, output);
    const exportName = (output.Export as { Name?: unknown } | undefined)?.Name;
    if (exportName === undefined) continue;
    let name: unknown = exportName;
    if (typeof name !== 'string') {
      if (holdsDynamicReference(exportName)) continue;
      try {
        name = await resolve(exportName);
      } catch {
        continue;
      }
    }
    if (typeof name === 'string' && publishedSet.has(name)) declared.set(name, output);
  }

  const affected: AffectedExport[] = [];
  for (const exportName of published) {
    const output = declared.get(exportName);
    if (output === undefined) {
      affected.push({ exportName, reason: 'removed' });
      continue;
    }
    const respelledRefs: Array<readonly [string, string]> = [];
    const verdict = await valueMayChange(
      output,
      currentState.outputs[exportName],
      changes,
      conditions,
      resolve,
      replaces,
      legacyMaskedReads,
      currentState.resources,
      respelledRefs
    );
    if (verdict === 'changed') affected.push({ exportName, reason: 'changed' });
    else if (verdict === 'deferred') {
      affected.push({
        exportName,
        reason: 'deferred',
        value: output.Value,
        ...(respelledRefs.length > 0 ? { respelledRefs } : {}),
      });
    }
  }
  return affected;
}

async function valueMayChange(
  output: TemplateOutput,
  publishedValue: unknown,
  changes: ReadonlyMap<string, ResourceChange>,
  conditions: Readonly<Record<string, boolean>>,
  resolve: (value: unknown) => Promise<unknown>,
  replaces: (logicalId: string) => boolean,
  legacyMaskedReads: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined,
  resources: StackState['resources'] | undefined,
  respelledRefs: Array<readonly [string, string]>
): Promise<'changed' | 'deferred' | 'unchanged'> {
  let touchesChangedResource = false;
  // A value known only after the update: a custom resource's (#6865), or a
  // Cloud Control attribute any update MAY move (#7007: whether a tag edit
  // stamps an update time is the handler's choice, and CloudFormation refuses
  // only a value that moved).
  let readsUpdatedCustomResource = false;
  // go-to-k/cdkd#7097: the legacy plaintexts of the row outputs this deploy
  // masked that the value reads.
  const legacyPlaintexts: string[] = [];
  // go-to-k/cdkd#7285: `respelledRefs` collects the `Ref` spellings that moved
  // from a physical id to the ARN recorded beside it, `[arn, physicalId]`.
  // go-to-k/cdkd#8604: the AnomalyDetectors whose `Ref` / id attribute it
  // reads, respelled from the descriptor to the AWS id once `desired` resolves.
  const anomalyDetectorReads: string[] = [];
  for (const [logicalId, reads] of extractGetAttRefs(output.Value)) {
    if (reads.has(REF_READ)) {
      const respelled = respelledRefOf(resources?.[logicalId]);
      if (respelled !== undefined) respelledRefs.push(respelled);
    }
    // go-to-k/cdkd#8625: a TopicPolicy's `Ref` / `Id` moved from the joined
    // topic ARNs to the one ARN CloudFormation returns.
    if ([REF_READ, 'Id'].some((read) => reads.has(read))) {
      const respelled = topicPolicyRespelling(resources?.[logicalId]);
      if (respelled !== undefined) respelledRefs.push(respelled);
    }
    if (
      resources?.[logicalId]?.resourceType === ANOMALY_DETECTOR_TYPE &&
      [REF_READ, ...ANOMALY_DETECTOR_ID_ATTRIBUTES].some((read) => reads.has(read))
    ) {
      anomalyDetectorReads.push(logicalId);
    }
    const masked = legacyMaskedReads?.get(logicalId);
    for (const read of reads) {
      const plaintext = masked?.get(read);
      if (plaintext !== undefined) legacyPlaintexts.push(plaintext);
    }
    if (replaces(logicalId)) return 'changed';
    const change = changes.get(logicalId);
    if (change === undefined || change.changeType === 'NO_CHANGE') continue;
    if (change.changeType !== 'UPDATE') return 'changed';
    touchesChangedResource = true;
    if (isCustomResourceType(change.resourceType)) {
      readsUpdatedCustomResource = true;
      continue;
    }
    const verdict = inPlaceUpdateMayMove(
      change,
      reads,
      changes,
      replaces,
      conditions,
      resources?.[logicalId]?.attributes
    );
    if (verdict === 'changed') return 'changed';
    if (verdict === 'after-update') readsUpdatedCustomResource = true;
  }
  // A custom resource's new value is known only after its update; a value
  // that cannot be compared then is judged now, as every in-place custom
  // resource read was before go-to-k/cdkd#6865.
  if (isMaskLeaf(publishedValue)) return readsUpdatedCustomResource ? 'changed' : 'unchanged';
  // A value published with a mask inside it (a nested child's inherited
  // secret) compares the redacted plan-time value; the post-update compare
  // would see the real one and refuse a value that did not move.
  if (readsUpdatedCustomResource && mentionsMask(publishedValue)) {
    return 'changed';
  }
  if (holdsDynamicReference(output.Value)) return touchesChangedResource ? 'changed' : 'unchanged';
  let desired: unknown;
  try {
    desired = await resolve(output.Value);
  } catch {
    return touchesChangedResource ? 'changed' : 'unchanged';
  }
  if (desired === undefined) return touchesChangedResource ? 'changed' : 'unchanged';
  // go-to-k/cdkd#7097: a value published in plaintext by a record from before
  // cdkd masked it, now resolving to (or composed over) the mask, moves only
  // its persisted spelling: no import blocks it. Only a value reading an
  // output this deploy rewrote that way, and only where the rest of the value
  // still matches what was published around the mask: any other export newly
  // resolving to the mask (a template edit pointing it at a secret) really
  // moves. One bound, stated: such a first deploy that ALSO edits the masked
  // source's live value is judged unchanged, where the published side would
  // have shown the move; after it the published side holds the mask and the
  // rule above applies as always.
  if (onlyTheMaskMoved(desired, publishedValue, legacyPlaintexts)) return 'unchanged';
  for (const logicalId of anomalyDetectorReads) {
    const respelled = await anomalyDetectorRespelling(logicalId, resources, resolve);
    if (respelled !== undefined) respelledRefs.push(respelled);
  }
  // go-to-k/cdkd#7285: a value published by a cdkd whose `Ref` served the
  // physical id where CloudFormation's is the recorded ARN moves only its
  // spelling; a consumer still reads the old one until its own deploy, as it
  // did. A value moving for any other reason is judged below.
  if (onlyTheRefRespelled(desired, publishedValue, respelledRefs)) {
    return readsUpdatedCustomResource ? 'deferred' : 'unchanged';
  }
  if (!isDeepStrictEqual(desired, publishedValue)) return 'changed';
  return readsUpdatedCustomResource ? 'deferred' : 'unchanged';
}

/**
 * Is `desired` exactly the published value once each legacy plaintext it
 * reads is spelled as the mask? An exact compare: text around the mask that
 * moved, or a sibling that was dropped, is a real move.
 */
function onlyTheMaskMoved(
  desired: unknown,
  published: unknown,
  legacyPlaintexts: readonly string[]
): boolean {
  if (legacyPlaintexts.length === 0) return false;
  const publishedText = JSON.stringify(published);
  const desiredText = JSON.stringify(desired);
  if (publishedText === undefined || desiredText === undefined) return false;
  if (mentionsMask(publishedText)) return false;
  let respelled = publishedText;
  // Longest first, so a plaintext inside another is not replaced in it.
  for (const plaintext of [...new Set(legacyPlaintexts)].sort((a, b) => b.length - a.length)) {
    if (plaintext === '') continue;
    const spelled = JSON.stringify(plaintext).slice(1, -1);
    respelled = respelled.split(spelled).join(SECRET_MASK);
  }
  return respelled === desiredText;
}

/**
 * `[arn, physicalId]` when `record` is a {@link REF_ARN_ATTRIBUTE_HEALED} type
 * whose physical id is not the ARN its `Ref` now resolves to, recorded as that
 * attribute (go-to-k/cdkd#6243, #7285); `undefined` otherwise.
 */
function respelledRefOf(
  record: StackState['resources'][string] | undefined
): readonly [string, string] | undefined {
  if (record === undefined || !REF_ARN_ATTRIBUTE_HEALED.has(record.resourceType)) {
    return undefined;
  }
  const attribute = REF_ARN_ATTRIBUTE_HEALED.get(record.resourceType)!;
  const arn = record.attributes?.[attribute] ?? record.properties?.[attribute];
  if (typeof arn !== 'string' || !arn.startsWith('arn:') || arn === record.physicalId) {
    return undefined;
  }
  return [arn, record.physicalId];
}

/**
 * `[ref, physicalId]` for an `AWS::SNS::TopicPolicy` whose `Ref` and `Id` a
 * cdkd before go-to-k/cdkd#8625 served as its `,`-joined physical id, and
 * which now resolve to one topic ARN; `undefined` otherwise (one topic: the
 * value did not move).
 */
function topicPolicyRespelling(
  record: StackState['resources'][string] | undefined
): readonly [string, string] | undefined {
  if (record?.resourceType !== 'AWS::SNS::TopicPolicy') return undefined;
  if (typeof record.physicalId !== 'string') return undefined;
  const ref = snsTopicPolicyRefFromPhysicalId(
    record.physicalId,
    refStateLookupFromResource(record)
  );
  return ref !== record.physicalId ? [ref, record.physicalId] : undefined;
}

/**
 * `[awsId, physicalId]` for an AnomalyDetector whose `Ref` and id attribute a
 * cdkd before go-to-k/cdkd#8604 served as the descriptor physical id, and
 * which now resolve to the AWS id; `undefined` otherwise. The id is resolved
 * as the export is (`resolve`), so a record written before #8604 is healed by
 * the same memoized read, never a second one.
 */
async function anomalyDetectorRespelling(
  logicalId: string,
  resources: StackState['resources'] | undefined,
  resolve: (value: unknown) => Promise<unknown>
): Promise<readonly [string, string] | undefined> {
  const physicalId = resources?.[logicalId]?.physicalId;
  if (typeof physicalId !== 'string') return undefined;
  let awsId: unknown;
  try {
    awsId = await resolve({ 'Fn::GetAtt': [logicalId, 'AnomalyDetectorId'] });
  } catch {
    return undefined;
  }
  return typeof awsId === 'string' && awsId !== '' && awsId !== physicalId
    ? [awsId, physicalId]
    : undefined;
}

/**
 * Is `desired` exactly the published value once each respelled `Ref` ARN is
 * spelled as the physical id a cdkd before go-to-k/cdkd#6243 / #7285 served?
 * An exact compare, as {@link onlyTheMaskMoved}.
 */
function onlyTheRefRespelled(
  desired: unknown,
  published: unknown,
  respelled: ReadonlyArray<readonly [string, string]>
): boolean {
  if (respelled.length === 0) return false;
  const publishedText = JSON.stringify(published);
  let desiredText = JSON.stringify(desired);
  if (publishedText === undefined || desiredText === undefined) return false;
  if (publishedText === desiredText) return false;
  for (const [arn, physicalId] of respelled) {
    desiredText = desiredText
      .split(JSON.stringify(arn).slice(1, -1))
      .join(JSON.stringify(physicalId).slice(1, -1));
  }
  return desiredText === publishedText;
}

export function isCustomResourceType(type: string): boolean {
  return type.startsWith('Custom::') || type === 'AWS::CloudFormation::CustomResource';
}

/**
 * go-to-k/cdkd#6865: the `deferred` exports whose value moved, judged once
 * the custom resources they read are updated. `resolve` resolves against the
 * deploy's records as they stand after the create / update phase. A value
 * that does not resolve, or resolves to nothing, counts as changed: the
 * outputs pass will fail on it too, and a consumer must not be left behind.
 */
export async function findChangedDeferredExports(
  deferred: readonly AffectedExport[],
  currentState: Pick<StackState, 'outputs'>,
  resolve: (value: unknown) => Promise<unknown>
): Promise<AffectedExport[]> {
  const changed: AffectedExport[] = [];
  for (const entry of deferred) {
    if (entry.reason !== 'deferred') continue;
    let value: unknown;
    try {
      value = await resolve(entry.value);
    } catch {
      value = undefined;
    }
    const publishedValue = currentState.outputs[entry.exportName];
    if (
      value === undefined ||
      (!isDeepStrictEqual(value, publishedValue) &&
        // go-to-k/cdkd#7285: the plan-time ARN, so a revision the update
        // minted still counts as a move.
        !onlyTheRefRespelled(value, publishedValue, entry.respelledRefs ?? []))
    ) {
      changed.push({ exportName: entry.exportName, reason: 'changed' });
    }
  }
  return changed;
}

/**
 * Whether an in-place `change` of a resource that is not a custom resource
 * may move one of `reads` (attribute names, or `REF_READ`):
 * `promoteInPlaceAttributeDependents`'s arms 1-3 and 6. Arm 4, any read of a custom
 * resource, is deferred by the caller (go-to-k/cdkd#6865).
 */
function inPlaceUpdateMayMove(
  change: ResourceChange,
  reads: ReadonlySet<string>,
  changes: ReadonlyMap<string, ResourceChange>,
  replaces: (logicalId: string) => boolean,
  conditions: Readonly<Record<string, boolean>>,
  // go-to-k/cdkd#7575: the upstream record's attributes, for a move test.
  recordedAttributes?: Readonly<Record<string, unknown>>
): 'changed' | 'after-update' | 'unchanged' {
  const type = change.resourceType;
  // A generated Cloud Control row, or an SDK type's operational status
  // (go-to-k/cdkd#7007), is judged against the value the update recorded.
  const afterUpdate = [
    ...(Object.hasOwn(CC_IN_PLACE_UPDATE_DERIVED_ATTRS, type)
      ? CC_IN_PLACE_UPDATE_DERIVED_ATTRS[type]!
      : []),
    ...(Object.hasOwn(HAND_IN_PLACE_UPDATE_STATUS_ATTRS, type)
      ? HAND_IN_PLACE_UPDATE_STATUS_ATTRS[type]!
      : []),
    // go-to-k/cdkd#7285: a revision ARN, which the type's `Ref` is too.
    ...(Object.hasOwn(HAND_IN_PLACE_UPDATE_REVISION_ATTRS, type)
      ? [...HAND_IN_PLACE_UPDATE_REVISION_ATTRS[type]!, REF_READ]
      : []),
  ];
  let deferred = false;
  const changed = new Set((change.propertyChanges ?? []).map((pc) => pc.path));
  const derived = Object.hasOwn(IN_PLACE_UPDATE_DERIVED_ATTRS, type)
    ? IN_PLACE_UPDATE_DERIVED_ATTRS[type]
    : undefined;
  const prefixes = Object.hasOwn(IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES, type)
    ? IN_PLACE_UPDATE_DERIVED_ATTR_PREFIXES[type]
    : undefined;
  for (const attr of reads) {
    if (attr === REF_READ && !afterUpdate.includes(attr)) continue;
    if (changed.has(attr)) return 'changed';
    if (derived?.has(attr) === true && !afterUpdate.includes(attr)) return 'changed';
    if (
      attributeMovedByChangedProperty(
        type,
        attr,
        changed,
        (prop) => recordedAndDesiredOf(change, prop, changes, replaces, conditions),
        recordedAttributes
      )
    ) {
      return 'changed';
    }
    if (prefixes?.some((prefix) => attr.startsWith(prefix)) === true) return 'changed';
    // A generated Cloud Control row or an SDK status (only one) is judged
    // against the value the update recorded; a hand row above is a known move.
    if (afterUpdate.includes(attr)) deferred = true;
  }
  return deferred ? 'after-update' : 'unchanged';
}

function holdsDynamicReference(value: unknown): boolean {
  return valueMentionsDynamicReference(value);
}

/**
 * The `DeployEngineOptions.inRunStacks` key of a stack (name, region): the
 * record key, over the region canonicalized as the consumer scan compares it.
 */
export function inRunStackKey(stackName: string, region: string): string {
  return producerRecordKey(stackName, canonicalizeRegion(region));
}

// As on the no-change path, a pre-v9 record only backfills its export list.
export function exportNamesChanged(state: StackState, next: ReadonlySet<string>): boolean {
  const previous = state.exportNames;
  if (previous === undefined) return false;
  return (
    !Array.isArray(previous) ||
    previous.length !== next.size ||
    previous.some((name) => typeof name !== 'string' || !next.has(name)) ||
    new Set(previous).size !== next.size
  );
}

/** Even if --allow-change covers the resources, it never covers their
 * Outputs. An old Ref or GetAtt is not evidence that the output stays put. */
export function outputsDependOnPendingChanges(
  template: CloudFormationTemplate,
  changes: ReadonlyMap<string, ResourceChange>,
  state: StackState,
  conditions: Readonly<Record<string, boolean>> | undefined,
  recreateTargets?: ReadonlySet<string>
): boolean {
  const { resources } = state;
  // Also check indirect reads in recordedAndDesiredOf. A forced replacement
  // can have a NO_CHANGE row and still invalidate a previously resolved Ref.
  const replaces = (id: string): boolean => {
    const change = changes.get(id);
    return (
      recreateTargets?.has(id) === true ||
      change?.providerReplacement !== undefined ||
      change?.propertyChanges?.some((pc) => pc.requiresReplacement) === true ||
      (change?.changeType === 'UPDATE' &&
        Object.hasOwn(resources, id) &&
        resources[id]?.resourceType !== change.resourceType)
    );
  };
  let movedOwners: string[] | undefined;
  for (const output of Object.values(template.Outputs ?? {})) {
    if (output.Condition !== undefined && conditions?.[output.Condition] === false) continue;
    if (valueMentionsDynamicReference(output) || hasComputedGetAtt(output)) return true;
    const references = extractGetAttRefs(output);
    for (const id of referencedLogicalIds(output)) {
      const change = changes.get(id);
      const record = Object.hasOwn(resources, id) ? resources[id] : undefined;
      const reads = references.get(id);
      // An association can change a GetAtt even if its owner has no update.
      if (
        record &&
        reads &&
        [...reads].some((attr) => siblingMoversOf(record.resourceType, attr))
      ) {
        movedOwners ??= siblingMovedOwners(
          template,
          state,
          new Set(
            [...changes.values()]
              .filter((c) => c.changeType !== 'NO_CHANGE')
              .map((c) => c.logicalId)
          )
        );
        if (movedOwners.includes(id)) return true;
      }
      if (replaces(id)) return true;
      if (!change || change.changeType === 'NO_CHANGE') continue;
      if (
        change.changeType !== 'UPDATE' ||
        !record ||
        isCustomResourceType(change.resourceType) ||
        reads === undefined ||
        inPlaceUpdateMayMove(
          change,
          reads,
          changes,
          replaces,
          conditions ?? {},
          record.attributes
        ) !== 'unchanged'
      )
        return true;
    }
  }
  return false;
}
