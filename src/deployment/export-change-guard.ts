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
  computedGetAttOwners,
  extractGetAttRefs,
  hasComputedGetAtt,
  inPlaceMoveVerdict,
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
import { heldVersionSources, holdVersion } from './same-content-versions.js';
import { importableOutputKeys } from '../types/state.js';
import { canonicalizeRegion } from '../utils/aws-partition.js';
import { producerRecordKey } from '../state/record-keys.js';
import { SECRET_MASK } from './secret-redaction/pairs.js';
import {
  holdsUnsourcedProperty,
  isHiddenUnsourced,
  maskedTextFits,
  sameText,
} from './secret-redaction/masked-sources/records.js';
import { referenceTokensIn } from './reference-provenance-record.js';
import {
  attributeParts,
  builtParts,
  cutsPastTheFirst,
  holdsSecretPart,
  partsMove,
  partsOf,
  publicTextsIn,
  writtenParts,
} from './moved-source-reads.js';
import { recordedAttribute } from './nested-output-reads.js';
import type { ResourceChange, StackState } from '../types/state.js';
import type { MaskedSource } from '../types/state/resource-state.js';
import {
  type ExportPlan,
  maskedExportVerdict,
  publishedParts,
  readsSecretsOf,
  templateExportMove,
  type PublishedState,
} from './masked-exports.js';
import type { CloudFormationTemplate, TemplateOutput } from '../types/resource.js';

export interface AffectedExport {
  exportName: string;
  reason: 'removed' | 'changed' | 'deferred';
  value?: unknown;
  respelledRefs?: ReadonlyArray<readonly [string, string]>;
  /** What a value that holds a secret was built from; its text cannot be compared. */
  parts?: readonly MaskedSource[];
  /** Only a rotated secret can still move it. */
  versionsOnly?: true;
  /** The update of what it reads cannot be rolled back, so it must be judged before. */
  oneWay?: true;
  /** Only what a resource further up answers can move it, which no plan knows. */
  upstreamOnly?: true;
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
  sentTexts,
  givesSameText,
  readsHidden,
  unproven,
}: {
  template: CloudFormationTemplate;
  conditions: Record<string, boolean>;
  changes: ReadonlyMap<string, ResourceChange>;
  currentState: PublishedState &
    Pick<StackState, 'exportNames'> &
    Partial<Pick<StackState, 'resources'>>;
  resolve: (value: unknown) => Promise<unknown>;
  replaces: (logicalId: string) => boolean;
  legacyMaskedReads?: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined;
  /** Filled with every export not reported as `changed` or `removed`. */
  unmoved?: UnmovedExport[];
  /** What an output that reads `owners` can give after this deploy, with its secrets shown: `undefined` without any. */
  sentTexts?: (
    value: unknown,
    owners: Iterable<string>
  ) => Promise<ReadonlySet<unknown> | undefined>;
  /** Whether two recipes give one text: `undefined` where a secret version cannot be read. */
  givesSameText?: (
    now: readonly MaskedSource[],
    held: readonly MaskedSource[]
  ) => Promise<boolean | undefined>;
  /** Whether a mask in what `value` gives is cdkd's, not text the user wrote. */
  readsHidden?: (value: unknown) => Promise<boolean>;
  /** Told of each export that nothing proves unmoved: one in the clear, or a piece of a secret. */
  unproven?: (exportName: string, why: 'clear' | 'unread') => void;
}): Promise<AffectedExport[]> {
  const published = importableOutputKeys(currentState);
  if (published.length === 0) return [];
  const publishedSet = new Set(published);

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
    const compared: Compared = { equal: false };
    const recorded = publishedParts(currentState, exportName);
    // Where no record shows a secret in what the template gives now, a value that is not masked is
    // compared as any other is.
    const parts =
      mentionsMask(currentState.outputs[exportName]) ||
      readsSecretsOf(takenFnIfArms(output.Value, conditions), currentState.resources ?? {})
        ? recorded
        : undefined;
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
      parts,
      (id) =>
        takenFnIfArms(template.Resources?.[id]?.Properties, conditions) as
          | Record<string, unknown>
          | undefined,
      isHiddenUnsourced(currentState, exportName),
      sentTexts,
      givesSameText,
      readsHidden
    );
    if (compared.unproven) unproven?.(exportName, compared.unproven);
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
    else if (verdict === 'deferred') {
      affected.push({
        exportName,
        reason: 'deferred',
        value: output.Value,
        ...(respelledRefs.length > 0 ? { respelledRefs } : {}),
        ...(parts !== undefined && { parts }),
        ...(compared.versionsOnly === true && { versionsOnly: true }),
        ...(compared.oneWay === true && { oneWay: true }),
        ...(compared.upstreamOnly === true && { upstreamOnly: true }),
      });
    }
  }
  return affected;
}

interface Compared {
  equal: boolean;
  unproven?: 'clear' | 'unread';
  versionsOnly?: boolean;
  oneWay?: boolean;
  upstreamOnly?: boolean;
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
  compared: Compared,
  parts: readonly MaskedSource[] | undefined,
  propertiesOf: ExportPlan['propertiesOf'],
  /** Published as `***` with nothing that says what it is built from. */
  hidden: boolean,
  sentTexts: Parameters<typeof findAffectedExports>[0]['sentTexts'],
  givesSameText: Parameters<typeof findAffectedExports>[0]['givesSameText'],
  readsHidden: Parameters<typeof findAffectedExports>[0]['readsHidden']
): Promise<'changed' | 'deferred' | 'unchanged'> {
  let touchesChangedResource = false;
  let readsUpdatedCustomResource = false;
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
    if (verdict === 'changed') return 'changed';
    if (verdict === 'after-update') readsUpdatedCustomResource = true;
  }
  if (parts !== undefined && refs.size === 0 && !readsSecretsOf(read, resources ?? {})) {
    // The published value holds a secret, and the text given now none.
    const text = await resolve(output.Value).catch(() => undefined);
    if (typeof text === 'string' && !mentionsMask(text) && !holdsDynamicReference(text)) {
      return 'changed';
    }
  }
  if (parts !== undefined) {
    const records = resources ?? {};
    const texts = await publicTextsIn(read, { records }, async (node) => {
      const text = await resolve(node).catch(() => undefined);
      if (typeof text === 'number') return String(text);
      const isPublic =
        typeof text === 'string' && !mentionsMask(text) && !holdsDynamicReference(text);
      return isPublic ? text : undefined;
    });
    const { move, now } = templateExportMove(parts, read, records, texts);
    // Only the secret itself tells whether a piece of it is all of it.
    const same = move === 'unknown' && now ? await givesSameText?.(now, parts) : move === 'same';
    if (same === false) return 'changed';
    if (same === undefined) compared.unproven = 'unread';
    const verdict = maskedExportVerdict(parts, refs, {
      changes,
      records: resources ?? {},
      propertiesOf,
      answersFreely: (id) => {
        const type = resources?.[id]?.resourceType ?? '';
        return isCustomResourceType(type) || type === 'AWS::CloudFormation::Stack';
      },
    });
    compared.versionsOnly = verdict === 'versions';
    compared.oneWay = [...refs.keys()].some((id) => {
      const record = resources?.[id];
      return (
        changes.get(id)?.changeType === 'UPDATE' &&
        record !== undefined &&
        holdsUnsourcedProperty(record)
      );
    });
    compared.upstreamOnly = verdict === 'upstream';
    return verdict === 'versions' || verdict === 'upstream' ? 'deferred' : verdict;
  }
  if (hidden && touchesChangedResource) return 'changed';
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
    desired = undefined;
  }
  const masked = mentionsMask(desired) && (await readsHidden?.(output.Value)) !== false;
  if (hidesPublished(desired, masked, publishedValue, read)) {
    // Public text beside a secret, judged like any text that the records show.
    const inputs = { records: resources ?? {} };
    const built = builtParts(read, inputs);
    const cutsSecret = holdsSecretPart(writtenParts(read, inputs) ?? []);
    if (built && cutsSecret && !holdsSecretPart(built) && built.join('') === publishedValue) {
      compared.equal = true;
      return readsUpdatedCustomResource ? 'deferred' : 'unchanged';
    }
    const sent = await sentTexts?.(read, refs.keys());
    if (sent?.has(publishedValue)) {
      compared.equal = true;
      return readsUpdatedCustomResource ? 'deferred' : 'unchanged';
    }
    if (sent !== undefined && !touchesChangedResource) {
      // It would be published with a mask inside its text, and nothing could rebuild it.
      const records = resources ?? {};
      const unsourced = [...refs].some(([id, reads]) =>
        [...reads].some(
          (name) =>
            mentionsMask(Object.hasOwn(records, id) && recordedAttribute(records[id]!, name)) &&
            attributeParts(records, id, name) === undefined
        )
      );
      if (
        unsourced &&
        typeof desired === 'string' &&
        !isMaskLeaf(desired) &&
        !onlyTheMaskMoved(desired, publishedValue, legacyPlaintexts)
      ) {
        return 'changed';
      }
      compared.unproven = 'clear';
      return 'unchanged';
    }
  }
  // The cut of a mask says nothing about a value that an older cdkd published in the clear.
  if (desired === undefined || (masked && cutsPastTheFirst(read)))
    return touchesChangedResource ? 'changed' : 'unchanged';
  if (onlyTheMaskMoved(desired, publishedValue, legacyPlaintexts)) return 'unchanged';
  for (const logicalId of anomalyDetectorReads) {
    const respelled = await anomalyDetectorRespelling(logicalId, resources, resolve);
    if (respelled !== undefined) respelledRefs.push(respelled);
  }
  if (onlyTheRefRespelled(desired, publishedValue, respelledRefs)) {
    compared.equal = true;
    return readsUpdatedCustomResource ? 'deferred' : 'unchanged';
  }
  if (!isDeepStrictEqual(desired, publishedValue)) return 'changed';
  compared.equal = true;
  return readsUpdatedCustomResource ? 'deferred' : 'unchanged';
}

/** Whether `published` may be the text that `desired` hides: an older cdkd showed it. */
function hidesPublished(
  desired: unknown,
  masked: boolean,
  published: unknown,
  read: unknown
): boolean {
  if (typeof published !== 'string' || mentionsMask(published)) return false;
  if (valueMentionsDynamicReference(published)) return false;
  if (desired === undefined) return true;
  if (typeof desired !== 'string') return valueMentionsDynamicReference(desired);
  if (!masked && !valueMentionsDynamicReference(desired)) return false;
  if (cutsPastTheFirst(read)) return true;
  const hidden = [...referenceTokensIn(desired)].reduce(
    (text, token) => text.split(token).join(SECRET_MASK),
    desired
  );
  return maskedTextFits(hidden, published);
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
  resources?: StackState['resources'],
  /** What this run built a value that holds a secret from. */
  sourceOfValue?: (value: string) => MaskedSource | undefined,
  givesSameText?: Parameters<typeof findAffectedExports>[0]['givesSameText']
): Promise<AffectedExport[]> {
  const changed: AffectedExport[] = [];
  for (const entry of deferred) {
    if (entry.reason !== 'deferred') continue;
    const publishedValue = currentState.outputs[entry.exportName];
    let value: unknown;
    if (entry.parts !== undefined) {
      try {
        value = await resolve(entry.value);
      } catch {
        value = undefined;
      }
      const source = typeof value === 'string' ? sourceOfValue?.(value) : undefined;
      const now = source === undefined ? undefined : partsOf(source);
      // A cut of a value that holds a secret may give public text, which has no source.
      const same =
        (now !== undefined && partsMove(now, entry.parts) === 'same') ||
        (typeof value === 'string' &&
          !mentionsMask(value) &&
          (sameText(value, [...entry.parts]) ?? (await givesSameText?.([value], entry.parts))) ===
            true);
      if (!same) {
        const { exportName, upstreamOnly } = entry;
        changed.push({ exportName, reason: 'changed', ...(upstreamOnly && { upstreamOnly }) });
      }
      continue;
    }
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
      changed.push({ exportName: entry.exportName, reason: 'changed' });
    }
  }
  return changed;
}

function inPlaceUpdateMayMove(
  change: ResourceChange,
  reads: ReadonlySet<string>,
  changes: ReadonlyMap<string, ResourceChange>,
  replaces: (logicalId: string) => boolean,
  conditions: Readonly<Record<string, boolean>>,
  recordedAttributes?: Readonly<Record<string, unknown>>
): 'changed' | 'after-update' | 'unchanged' {
  return inPlaceMoveVerdict(
    change.resourceType,
    reads,
    new Set((change.propertyChanges ?? []).map((pc) => pc.path)),
    (prop) => recordedAndDesiredOf(change, prop, changes, replaces, conditions),
    () => recordedAttributes
  );
}

function holdsDynamicReference(value: unknown): boolean {
  return valueMentionsDynamicReference(value);
}

export function inRunStackKey(stackName: string, region: string): string {
  return producerRecordKey(stackName, canonicalizeRegion(region));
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
