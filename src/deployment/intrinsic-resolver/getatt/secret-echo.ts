import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import { isCreateOnlyCredentialAttribute } from '../../../provisioning/create-only-credential-attributes.js';
import {
  cachedCreateOnlyPropertyPaths,
  createOnlyLookupFellBack,
  getCreateOnlyPropertyPaths,
} from '../../../provisioning/create-only-properties.js';
import type { ResourceState } from '../../../types/state.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { rememberLogTwin } from '../masking.js';
import { displayMasked } from '../masking-display.js';
import { NESTED_STACK_RESOURCE_TYPE, type ResolverContext } from '../support.js';
import {
  MIN_NEEDLE_LENGTH,
  SECRET_MASK,
  carriesInheritedRedaction,
  carriesSecretMask,
  dynamicReferenceTokens,
  hasMaskableValues,
  inheritNestedStackParameterAssociations,
  recordCrossStackExpression,
  recordDerivedMaskOnlyValue,
  recordLogOnlyValue,
  recordSecretResolution,
  redactForState,
  wholeStringLeavesOf,
  type RecordedSecretValues,
} from '../../secret-redaction.js';
import { resolvedPlaintextOf } from '../../secret-redaction/pairs.js';
import {
  derivedSecretTextOf,
  noteSecretEcho,
  secretReferencesConsumedBy,
  withDetachedConsumption,
} from '../../secret-redaction/consumed-references.js';
import {
  passProvenanceFor,
  recordReferenceProvenanceEntry,
} from '../../secret-redaction/reference-provenance.js';
import {
  builtFromSecretReference,
  propertyNamedBy,
} from '../../secret-redaction/repeated-property.js';
import { valueMentionsDynamicReference } from '../../secret-redaction/recorded-secrecy.js';
import { isCustomResourceType } from '../../secret-redaction/secret-attribute-keys.js';
import { canonicalJson } from '../../secret-redaction/noecho-leaves.js';

function scalarLeaves(value: unknown): string[] {
  if (typeof value === 'number' || typeof value === 'boolean') return [String(value)];
  if (value === null || typeof value !== 'object') return typeof value === 'string' ? [value] : [];
  return Object.values(value).flatMap(scalarLeaves);
}

/** Text of `value` whose stored form is the mask, or `undefined` where nothing is masked. */
function derivedTextIn(value: unknown, stored: unknown): string[] | undefined {
  if (stored === SECRET_MASK) return value === SECRET_MASK ? undefined : scalarLeaves(value);
  if (value === null || typeof value !== 'object') return undefined;
  if (stored === null || typeof stored !== 'object') return undefined;
  let found: string[] | undefined;
  for (const [key, child] of Object.entries(value)) {
    const inner = derivedTextIn(child, (stored as Record<string, unknown>)[key]);
    if (inner !== undefined) found = [...(found ?? []), ...inner];
  }
  return found;
}

function carryConsumedPairs(
  source: unknown,
  from: RecordedSecretValues,
  to: RecordedSecretValues
): void {
  const consumed =
    source !== null && typeof source === 'object'
      ? secretReferencesConsumedBy(from, source)
      : new Set<string>();
  for (const [plaintext, expression] of [...from]) {
    if (!expression.startsWith('{{resolve:')) continue;
    if (consumed.size > 0 && !consumed.has(expression)) continue;
    recordSecretResolution(to, expression, plaintext, { pairEvidence: true });
  }
}

function hideFromLines(
  resolver: IntrinsicFunctionResolver,
  text: readonly string[],
  bag: RecordedSecretValues,
  context: ResolverContext
): void {
  const printing = context.secretNameSink ?? context.printingSecrets ?? bag;
  for (const leaf of text) {
    recordLogOnlyValue(printing, leaf);
    // The needle scan has a length floor; the twin of a whole value has none.
    rememberLogTwin(resolver, context, leaf, SECRET_MASK);
  }
}

/**
 * Give the reader's pass what the producer's record will say about `value`, so both records agree
 * and an unchanged redeploy compares equal.
 */
function carryStoredForm(
  resolver: IntrinsicFunctionResolver,
  value: unknown,
  stored: unknown,
  source: unknown,
  from: RecordedSecretValues,
  to: RecordedSecretValues,
  context: ResolverContext,
  sourceKey: string | undefined
): void {
  const hiddenText = derivedTextIn(value, stored);
  const derived = hiddenText ?? [];
  let masked = hiddenText !== undefined;
  let whole = false;
  for (const leaf of wholeStringLeavesOf(stored)) {
    for (const token of dynamicReferenceTokens(leaf)) {
      const plaintext = resolvedPlaintextOf(from, token);
      if (plaintext === undefined || plaintext.length < MIN_NEEDLE_LENGTH) {
        masked = true;
        derived.push(...scalarLeaves(value));
        continue;
      }
      whole = true;
      recordSecretResolution(to, token, plaintext, { pairEvidence: true });
      const provenance = passProvenanceFor(from, token);
      if (provenance !== undefined) {
        recordReferenceProvenanceEntry(to, token, provenance, 'read');
        if (context.provenanceSink !== undefined) {
          recordReferenceProvenanceEntry(context.provenanceSink, token, provenance, 'read');
        }
      }
      if (sourceKey !== undefined && leaf === token && value === plaintext) {
        recordCrossStackExpression(to, sourceKey, token, plaintext);
      }
    }
  }
  for (const leaf of derived) {
    if (from.get(leaf) === SECRET_MASK) recordDerivedMaskOnlyValue(to, leaf);
  }
  // As if the reader had consumed them itself: readers of a pass take one without a pair as one
  // that met no secret.
  if (masked) carryConsumedPairs(source, from, to);
  if (!masked && !whole) return;
  const text = derived.filter((leaf) => leaf !== '');
  hideFromLines(resolver, text, to, context);
  noteSecretEcho(to, masked ? text : undefined);
}

/**
 * A value a producer of THIS run holds in the clear. Its own pass knows which text is secret, so
 * nothing is looked up. Call before any line that prints the value.
 */
export function noteFreshSecretEcho(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  attributeName: string,
  value: unknown,
  context: ResolverContext,
  sourceKey: string | undefined
): void {
  const bag = context.recordedSecretValues;
  const producer = context.producerSecrets?.(logicalId);
  if (bag === undefined || producer === undefined || producer === bag) return;
  if (!hasMaskableValues(producer) && derivedSecretTextOf(producer).size === 0) return;
  if (value === undefined || carriesSecretMask(value) || valueMentionsDynamicReference(value)) {
    return;
  }
  const record = Object.hasOwn(context.resources, logicalId)
    ? context.resources[logicalId]
    : undefined;
  const source = propertyNamedBy(context.producerTemplateProperties?.(logicalId), attributeName);
  const sent = propertyNamedBy(record?.properties, attributeName);
  const repeats =
    source !== undefined &&
    sent !== undefined &&
    canonicalJson(scalarLeaves(sent.value)) === canonicalJson(scalarLeaves(value));
  const stored = repeats
    ? storedForm(value, source.value, producer)
    : redactForState(value, { provenance: 'value-scan', secrets: producer });
  if (holdsProducerName(value, stored, producer, record)) return;
  carryStoredForm(resolver, value, stored, source?.value, producer, bag, context, sourceKey);
}

function storedForm(value: unknown, source: unknown, secrets: RecordedSecretValues): unknown {
  return redactForState(
    { value },
    {
      provenance: 'template-derived',
      secrets,
      source: { value: source },
      generation: 'same-generation',
    }
  ).value;
}

/** A whole secret inside the producer's physical id is placed by the physical-name rules. */
function holdsProducerName(
  value: unknown,
  stored: unknown,
  producer: RecordedSecretValues,
  record: ResourceState | undefined
): boolean {
  if (derivedTextIn(value, stored) !== undefined) return false;
  const physicalId = typeof record?.physicalId === 'string' ? record.physicalId.toLowerCase() : '';
  return [...wholeStringLeavesOf(stored)].some((leaf) =>
    dynamicReferenceTokens(leaf).some((token) => {
      const plaintext = resolvedPlaintextOf(producer, token);
      return plaintext !== undefined && physicalId.includes(plaintext.toLowerCase());
    })
  );
}

function declaresNoEchoAttribute(resource: ResourceState, attributeName: string): boolean {
  const names = resource.noEchoAttributeNames as unknown;
  return Array.isArray(names) && names.includes(attributeName);
}

/**
 * A record that holds the mask or a reference where the producer repeats a property: evaluate that
 * property's own expression again. `undefined` leaves the value to the caller's refusals.
 */
export async function evaluateRecordedSecretEcho(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  attributeName: string,
  recorded: unknown,
  resource: ResourceState,
  context: ResolverContext,
  sourceKey: string | undefined
): Promise<{ value: unknown } | undefined> {
  const bag = context.recordedSecretValues;
  if (bag === undefined || context.provenanceCapture) return undefined;
  const hidden = carriesSecretMask(recorded) || valueMentionsDynamicReference(recorded);
  if (
    isCustomResourceType(resource.resourceType) ||
    resource.resourceType === NESTED_STACK_RESOURCE_TYPE ||
    isCreateOnlyCredentialAttribute(resource.resourceType, attributeName) ||
    // Served from a readback of AWS or refused, never from today's parameter value.
    declaresNoEchoAttribute(resource, attributeName)
  ) {
    return undefined;
  }
  const template = context.template?.Resources;
  const producer =
    template !== undefined && Object.hasOwn(template, logicalId) ? template[logicalId] : undefined;
  if (producer?.Type !== resource.resourceType) return undefined;
  const source = propertyNamedBy(producer.Properties, attributeName);
  if (source === undefined) return undefined;
  // An older cdkd recorded this in the clear: keep it out of the lines until a deploy repairs it.
  if (
    !hidden &&
    builtFromSecretReference({ 'Fn::GetAtt': [logicalId, attributeName] }, (id) => ({
      template: Object.hasOwn(template!, id) ? template![id]?.Properties : undefined,
      recorded: Object.hasOwn(context.resources, id)
        ? context.resources[id]?.properties
        : undefined,
    }))
  ) {
    hideFromLines(resolver, scalarLeaves(recorded), bag, context);
  }
  if (context.skipDynamicReferences) return undefined;
  // Only `cdkd scrub` reads records an older cdkd wrote before anything repaired them.
  if (!hidden && context.bestEffort !== true) return undefined;
  if (!hidden && canonicalJson(recorded) === canonicalJson(source.value)) return undefined;

  const reads: NonNullable<ResolverContext['redactedAttributeReads']> = [];
  const own: RecordedSecretValues = new Map();
  if (context.inheritedSecrets && carriesInheritedRedaction(context.inheritedSecrets)) {
    inheritNestedStackParameterAssociations(own, context.inheritedSecrets);
  }
  const { provenanceSink: _reader, ...rest } = context;
  const ownContext = { ...rest, recordedSecretValues: own, redactedAttributeReads: reads };
  let value: unknown;
  try {
    value = await withDetachedConsumption(() => resolver.resolveValue(source.value, ownContext));
  } catch (error) {
    // A deploy goes on to refuse the mask, and this is the cause it cannot name.
    const report = hidden && context.bestEffort !== true ? 'warn' : 'debug';
    resolver.logger[report](
      safeMsg`Could not evaluate the property ${displayMasked(resolver, logicalId, context)}.${displayMasked(resolver, attributeName, context)} repeats: ${displayMasked(resolver, describeAwsFailure(error).detail, ownContext)}`
    );
    return undefined;
  }
  if (reads.length > 0 || value === undefined) return undefined;
  const stored = storedForm(value, source.value, own);
  if (canonicalJson(scalarLeaves(stored)) !== canonicalJson(scalarLeaves(recorded))) {
    if (hidden || canonicalJson(scalarLeaves(value)) !== canonicalJson(scalarLeaves(recorded))) {
      return undefined;
    }
  }
  if (hidden && !(await stillHeldByProducer(value, stored, attributeName, resource))) {
    return undefined;
  }
  carryStoredForm(resolver, value, stored, source.value, own, bag, context, sourceKey);
  return { value: hidden ? value : recorded };
}

/**
 * A create-only property keeps its creation-time value, so after a rotation today's value is not
 * what the producer holds. The physical id proves it where it carries the value.
 */
async function stillHeldByProducer(
  value: unknown,
  stored: unknown,
  attributeName: string,
  resource: ResourceState
): Promise<boolean> {
  const physicalId =
    typeof resource.physicalId === 'string' ? resource.physicalId.toLowerCase() : '';
  const leaves = derivedTextIn(value, stored) ?? scalarLeaves(value);
  if (leaves.length > 0 && leaves.every((leaf) => physicalId.includes(leaf.toLowerCase()))) {
    return true;
  }
  const property = attributeName.split('.')[0];
  const paths = await (
    cachedCreateOnlyPropertyPaths(resource.resourceType) ??
    getCreateOnlyPropertyPaths(resource.resourceType)
  ).catch(() => undefined);
  if (paths === undefined || createOnlyLookupFellBack(resource.resourceType)) return false;
  return !paths.some((path) => path[0] === property);
}
