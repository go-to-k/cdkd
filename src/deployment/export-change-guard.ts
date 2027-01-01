import { topLevelStackName } from '../state/stack-registry.js';
import {
  siblingMovedOwners,
  followsPlannedMover,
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
  computedGetAttOwners,
  extractGetAttRefs,
  hasComputedGetAtt,
  inPlaceMoveVerdict,
  type InPlaceMoveVerdict,
  recordedAndDesiredOf,
} from '../analyzer/diff-calculator/in-place-promotion.js';
import { REF_READ } from '../analyzer/diff-calculator/shared.js';
import {
  REF_ARN_ATTRIBUTE_HEALED,
  snsTopicPolicyRefFromPhysicalId,
} from './intrinsic-resolver/ref-values/type-refs.js';
import { refStateLookupFromResource } from './intrinsic-resolver/ref-values.js';
import {
  ANOMALY_DETECTOR_ID_ATTRIBUTES,
  ANOMALY_DETECTOR_TYPE,
} from '../provisioning/anomaly-detector-id.js';
import { takenFnIfArms } from './recreate-target-readers.js';
import { declaresNoEcho } from './noecho-declared.js';
import { exportNameNoEchoParameters } from './outputs-export-alias.js';
import { exportNameText } from './intrinsic-resolver/number-text.js';
import { heldVersionSources, holdVersion } from './same-content-versions.js';
import { importableOutputKeys } from '../types/state.js';
import { canonicalizeRegion } from '../utils/aws-partition.js';
import { producerRecordKey } from '../state/record-keys.js';
import { SECRET_MASK } from './secret-redaction/pairs.js';
import type { ResourceChange, StackState } from '../types/state.js';
import type { CloudFormationTemplate, TemplateOutput } from '../types/resource.js';

export interface AffectedExport {
  exportName: string;
  reason: 'removed' | 'changed' | 'deferred';
  /** Deferred only because no audit says whether the value moves: no ground for a refusal. */
  unmeasured?: true;
  /** With `unmeasured`: a nested stack's own plan says every value read stays. */
  planned?: true;
  /** The deploy cannot be fully rolled back once the value is known, so only warn. */
  warnOnly?: true;
  value?: unknown;
  respelledRefs?: ReadonlyArray<readonly [string, string]>;
}

/** An export the plan does not move, so only a replacement decided during the deploy can. */
export interface UnmovedExport {
  exportName: string;
  value: unknown;
  reads: ReadonlySet<string>;
  /** False when the published value cannot be compared later (masked, or a dynamic reference). */
  comparable: boolean;
  respelledRefs: ReadonlyArray<readonly [string, string]>;
}

export interface LateExportWatch {
  readonly unmoved: readonly UnmovedExport[];
  /** Replacements the plan's export check already judged. */
  readonly planned: ReadonlySet<string>;
  /** Set once the deploy replaces a resource outside `planned`. */
  replacedLate: boolean;
}

/** Whether an updating nested stack keeps the values of the `Outputs.` attributes in `reads`. */
export type NestedOutputsStay = (
  logicalId: string,
  reads: ReadonlySet<string>,
  /** The whole value the reads are part of. */
  value?: unknown
) => Promise<boolean>;

// Never resolve a `{{resolve:...}}` here: this check must not issue a lookup or read a secret.
export async function findAffectedExports({
  template,
  conditions,
  changes,
  currentState,
  resolve,
  replaces,
  legacyMaskedReads,
  unmoved,
  mayMove = () => false,
  nestedOutputsStay,
  exact = false,
}: {
  template: CloudFormationTemplate;
  conditions: Record<string, boolean>;
  changes: ReadonlyMap<string, ResourceChange>;
  currentState: Pick<StackState, 'outputs' | 'exportNames'> &
    Partial<Pick<StackState, 'resources'>>;
  resolve: (value: unknown) => Promise<unknown>;
  replaces: (logicalId: string) => boolean;
  legacyMaskedReads?: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined;
  /** Resources whose update only an unmeasured attribute brings into the plan. */
  mayMove?: (logicalId: string) => boolean;
  nestedOutputsStay?: NestedOutputsStay | undefined;
  /** Count a value that only changes its spelling as changed. */
  exact?: boolean;
  /** Filled with every export not reported as `changed` or `removed`. */
  unmoved?: UnmovedExport[];
}): Promise<AffectedExport[]> {
  const published = importableOutputKeys(currentState);
  if (published.length === 0) return [];
  const publishedSet = new Set(published);

  const noEcho = new Set(
    Object.entries(template.Parameters ?? {}).flatMap(([name, definition]) =>
      declaresNoEcho(definition) ? [name] : []
    )
  );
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
      // The deploy refuses to publish under such a name.
      if (exportNameNoEchoParameters(exportName, { parameters: noEcho, conditions }).length > 0) {
        continue;
      }
      try {
        name = exportNameText(await resolve(exportName));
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
    const compared = { equal: false };
    const verdict = await valueMayChange(
      output,
      currentState.outputs[exportName],
      changes,
      conditions,
      resolve,
      replaces,
      legacyMaskedReads,
      currentState.resources,
      respelledRefs,
      compared,
      mayMove,
      nestedOutputsStay,
      exact,
      followsPlannedMover(
        takenFnIfArms(output.Value, conditions),
        changes,
        template,
        currentState.resources ?? {}
      )
    );
    if (verdict !== 'changed') {
      unmoved?.push({
        exportName,
        value: output.Value,
        reads: referencedLogicalIds({ Value: takenFnIfArms(output.Value, conditions) }),
        // The later comparison resolves plaintext, which a redacted record never equals.
        comparable:
          compared.equal &&
          !mentionsMask(currentState.outputs[exportName]) &&
          !valueMentionsDynamicReference(currentState.outputs[exportName]),
        respelledRefs,
      });
    }
    if (verdict === 'changed') affected.push({ exportName, reason: 'changed' });
    else if (verdict !== 'unchanged') {
      affected.push({
        exportName,
        reason: 'deferred',
        ...((verdict === 'unmeasured' || verdict === 'planned') && { unmeasured: true }),
        ...(verdict === 'planned' && { planned: true }),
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
  respelledRefs: Array<readonly [string, string]>,
  compared: { equal: boolean },
  mayMove: (logicalId: string) => boolean,
  nestedOutputsStay: NestedOutputsStay | undefined,
  exact: boolean,
  readsMovedMember: boolean
): Promise<'changed' | 'deferred' | 'unmeasured' | 'planned' | 'unchanged'> {
  let unmeasured = false;
  let planned = false;
  let touchesChangedResource = readsMovedMember;
  let readsUpdatedCustomResource = readsMovedMember;
  const legacyPlaintexts: string[] = [];
  const anomalyDetectorReads: string[] = [];
  // A read whose attribute name is not a literal still names its resource.
  const read = takenFnIfArms(output.Value, conditions);
  const refs = extractGetAttRefs(read);
  const computed = new Set(computedGetAttOwners(read));
  for (const logicalId of referencedLogicalIds({ Value: read })) {
    if (refs.has(logicalId) && !computed.has(logicalId)) continue;
    if (replaces(logicalId)) return 'changed';
    // Any attribute may be the one read, so compare after the update.
    if (changes.get(logicalId)?.changeType === 'UPDATE') {
      touchesChangedResource = true;
      readsUpdatedCustomResource = true;
    }
  }
  for (const [logicalId, reads] of refs) {
    if (reads.has(REF_READ)) {
      const respelled = respelledRefOf(resources?.[logicalId]);
      if (respelled !== undefined) respelledRefs.push(respelled);
    }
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
    if (verdict === 'changed') {
      if ((await nestedOutputsStay?.(logicalId, reads, read)) !== true) return 'changed';
      planned = true;
    }
    if (verdict === 'after-update') readsUpdatedCustomResource = true;
    if (verdict === 'unmeasured') unmeasured = true;
  }
  unmeasured ||= [...referencedLogicalIds({ Value: read })].some(mayMove);
  // A nested stack's plan lifts the refusal only when nothing else in the value is in doubt.
  if (planned && (unmeasured || readsUpdatedCustomResource || mentionsMask(publishedValue))) {
    return 'changed';
  }
  // Nothing may be claimed about a value the later comparison cannot see.
  const settled = (): 'deferred' | 'unmeasured' | 'planned' | 'unchanged' => {
    if (readsUpdatedCustomResource) return 'deferred';
    if (mentionsMask(publishedValue)) return 'unchanged';
    if (unmeasured) return 'unmeasured';
    // Only a plan: the value is compared after the update too.
    return planned ? 'planned' : 'unchanged';
  };
  if (isMaskLeaf(publishedValue)) return readsUpdatedCustomResource ? 'changed' : 'unchanged';
  // A masked published value would compare unequal to the real one after the update, so judge it
  // now.
  if (readsUpdatedCustomResource && mentionsMask(publishedValue)) {
    return 'changed';
  }
  if (holdsDynamicReference(read)) return touchesChangedResource ? 'changed' : 'unchanged';
  let desired: unknown;
  try {
    desired = await holdVersion(
      output.Value,
      await resolve(output.Value),
      publishedValue,
      heldVersionSources(resources ?? {}),
      resolve
    );
  } catch {
    return touchesChangedResource ? 'changed' : 'unchanged';
  }
  if (desired === undefined) return touchesChangedResource ? 'changed' : 'unchanged';
  // The tolerances below are for a value no update of this deploy touches.
  if ((planned || exact) && !isDeepStrictEqual(desired, publishedValue)) return 'changed';
  if (onlyTheMaskMoved(desired, publishedValue, legacyPlaintexts)) return 'unchanged';
  for (const logicalId of anomalyDetectorReads) {
    const respelled = await anomalyDetectorRespelling(logicalId, resources, resolve);
    if (respelled !== undefined) respelledRefs.push(respelled);
  }
  if (onlyTheRefRespelled(desired, publishedValue, respelledRefs)) {
    compared.equal = true;
    return settled();
  }
  if (!isDeepStrictEqual(desired, publishedValue)) return 'changed';
  compared.equal = true;
  return settled();
}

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

export async function findChangedDeferredExports(
  deferred: readonly AffectedExport[],
  currentState: Pick<StackState, 'outputs'>,
  resolve: (value: unknown) => Promise<unknown>,
  /** The records after the updates. */
  resources?: StackState['resources']
): Promise<AffectedExport[]> {
  const changed: AffectedExport[] = [];
  for (const entry of deferred) {
    if (entry.reason !== 'deferred') continue;
    const publishedValue = currentState.outputs[entry.exportName];
    let value: unknown;
    try {
      value = await holdVersion(
        entry.value,
        await resolve(entry.value),
        publishedValue,
        heldVersionSources(resources ?? {}),
        resolve
      );
    } catch {
      value = undefined;
    }
    if (
      value === undefined ||
      (!isDeepStrictEqual(value, publishedValue) &&
        !onlyTheRefRespelled(value, publishedValue, entry.respelledRefs ?? []))
    ) {
      changed.push({
        exportName: entry.exportName,
        reason: 'changed',
        ...(entry.warnOnly && { warnOnly: true }),
      });
    }
  }
  return changed;
}

export function inPlaceUpdateMayMove(
  change: ResourceChange,
  reads: ReadonlySet<string>,
  changes: ReadonlyMap<string, ResourceChange>,
  replaces: (logicalId: string) => boolean,
  conditions: Readonly<Record<string, boolean>>,
  recordedAttributes?: Readonly<Record<string, unknown>>
): InPlaceMoveVerdict {
  return inPlaceMoveVerdict(
    change.resourceType,
    reads,
    new Set((change.propertyChanges ?? []).map((pc) => pc.path)),
    (prop) =>
      recordedAndDesiredOf(change, prop, changes, { replaces, conditions, unmeasured: false }),
    () => recordedAttributes
  );
}

function holdsDynamicReference(value: unknown): boolean {
  return valueMentionsDynamicReference(value);
}

export function inRunStackKey(stackName: string, region: string): string {
  return producerRecordKey(stackName, canonicalizeRegion(region));
}

/**
 * The run's key for a consumer record: a nested stack deploys with its root. One under the
 * producer's own root keeps its own name, which no run key matches: nothing orders the two.
 */
export function inRunConsumerKey(consumer: string, region: string, producer: string): string {
  const root = topLevelStackName(consumer);
  return inRunStackKey(root === topLevelStackName(producer) ? consumer : root, region);
}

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

export function outputsDependOnPendingChanges(
  template: CloudFormationTemplate,
  changes: ReadonlyMap<string, ResourceChange>,
  state: StackState,
  conditions: Readonly<Record<string, boolean>> | undefined,
  recreateTargets?: ReadonlySet<string>
): boolean {
  const { resources } = state;
  // A forced replacement can have a NO_CHANGE row and still invalidate a previously resolved Ref.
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
    if (
      followsPlannedMover(takenFnIfArms(output, conditions ?? {}), changes, template, resources)
    ) {
      return true;
    }
    const references = extractGetAttRefs(output);
    for (const id of referencedLogicalIds(output)) {
      const change = changes.get(id);
      const record = Object.hasOwn(resources, id) ? resources[id] : undefined;
      const reads = references.get(id);
      // An association can change a GetAtt even if its owner has no update.
      if (
        record &&
        reads &&
        [...reads].some((attr) =>
          siblingMoversOf(record.resourceType, attr)?.some((mover) => mover.namedByOwner !== true)
        )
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
