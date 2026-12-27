import { isKnownText, noteEarlierText } from '../../secret-redaction/masked-sources.js';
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
import { boundParameterText } from '../../../utils/parameter-types.js';
import { isPhysicalNameText, namesResource } from './physical-name-text.js';
import { pushRedactedAttributeRead } from './secrecy.js';
import { rememberLogTwin } from '../masking.js';
import { displayMasked, logOperand } from '../masking-display.js';
import { NESTED_STACK_RESOURCE_TYPE, type ResolverContext } from '../support.js';
import {
  MIN_NEEDLE_LENGTH,
  SECRET_MASK,
  carriesInheritedRedaction,
  carriesSecretMask,
  dynamicReferenceTokens,
  inheritNestedStackParameterAssociations,
  noteReadPosition,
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
  isNestedNameAttribute,
  recordPhysicalNameCopy,
} from '../../secret-redaction/physical-name-copies.js';
import { recordedProvenanceOf, referenceTokensIn } from '../../reference-provenance-record.js';
import { dynamicReferenceSpans } from '../../secret-redaction/redact-path.js';
import {
  derivedSecretTextOf,
  isPublicPiece,
  noteSecretEcho,
  secretReferencesConsumedBy,
  withDetachedConsumption,
} from '../../secret-redaction/consumed-references.js';
import {
  carryGivenNow,
  passProvenanceFor,
  recordReferenceProvenanceEntry,
} from '../../secret-redaction/reference-provenance.js';
import {
  builtFromSecretReference,
  propertyNamedBy,
  unwalkedPropertyOf,
} from '../../secret-redaction/repeated-property.js';
import {
  flattenComposedSecretText,
  holdsDerivedPiece,
  valueCarriesSecretText,
} from '../../secret-redaction/derived-secret-leaves.js';
import { noEchoParametersOf } from '../cross-stack/derived-name.js';
import {
  mentionsDynamicReference,
  valueMentionsDynamicReference,
} from '../../secret-redaction/recorded-secrecy.js';
import { isCustomResourceType } from '../../secret-redaction/secret-attribute-keys.js';
import {
  canonicalJson,
  maskAtCoordinates,
  noEchoCoordinatesOf,
} from '../../secret-redaction/noecho-leaves.js';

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
    if (!Object.hasOwn(stored, key)) continue;
    const inner = derivedTextIn(child, (stored as Record<string, unknown>)[key]);
    if (inner !== undefined) found = [...(found ?? []), ...inner];
  }
  return found;
}

/** Whether `value` names a reference, sent as its text, and holds the plaintext of none. */
function holdsReferenceTextOnly(value: unknown, secrets: RecordedSecretValues): boolean {
  if (!valueMentionsDynamicReference(value)) return false;
  const leaves = scalarLeaves(value);
  return ![...secrets].some(
    ([plaintext, form]) =>
      form.startsWith('{{resolve:') &&
      plaintext.length >= MIN_NEEDLE_LENGTH &&
      leaves.some((leaf) => leaf.includes(plaintext))
  );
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
 * The text `token` stands for in `value`. A nested stack's parameter reaches its pass without a
 * pair, and a pass that met two versions of a secret may have sent the older one.
 */
function plaintextIn(
  value: unknown,
  token: string,
  from: RecordedSecretValues
): string | undefined {
  const leaves = scalarLeaves(value);
  const held = (plaintext: string): boolean => leaves.some((leaf) => leaf.includes(plaintext));
  const resolved = resolvedPlaintextOf(from, token);
  if (resolved !== undefined && held(resolved)) return resolved;
  return (
    [...from].find(
      ([plaintext, form]) => form === token && plaintext !== '' && held(plaintext)
    )?.[0] ?? resolved
  );
}

/**
 * Text recorded as the mask that a value scan would not record so: a short one, or a piece with the
 * letters of a whole secret. It is hidden by where it is read: every record of the reader masks
 * that place. What a reference gave has its recipe instead.
 */
function positionRead(
  context: ResolverContext,
  bag: RecordedSecretValues,
  hidden: readonly string[],
  readKey: string | undefined
): void {
  const unfound = (leaf: string): boolean =>
    leaf !== '' &&
    (mentionsDynamicReference(bag.get(leaf) ?? '') ||
      (leaf.length < MIN_NEEDLE_LENGTH && !isKnownText(leaf)));
  if (hidden.some(unfound)) noteReadPosition(context.subFloorNoEchoReads, readKey);
}

/**
 * Give the reader's pass what the producer's record will say about `value`, so both records agree
 * and an unchanged redeploy compares equal.
 */
export function carryStoredForm(
  resolver: IntrinsicFunctionResolver,
  value: unknown,
  stored: unknown,
  source: unknown,
  from: RecordedSecretValues,
  to: RecordedSecretValues,
  context: ResolverContext,
  sourceKey: string | undefined,
  {
    composed = false,
    throughNestedStack = false,
    producer,
    readKey = sourceKey,
  }: {
    composed?: boolean;
    throughNestedStack?: boolean;
    /** Whose attribute it is: its physical name is public. */
    producer?: ResourceState | undefined;
    /** Where the reader reads it, if the template computes the name of the source. */
    readKey?: string | undefined;
  } = {}
): void {
  carryGivenNow(from, to, throughNestedStack);
  const isName = isPhysicalNameText(value, producer, from);
  const hiddenText = isName ? undefined : derivedTextIn(value, stored);
  const derived = [...(hiddenText ?? [])];
  let masked = hiddenText !== undefined;
  const whole: string[] = [];
  for (const leaf of wholeStringLeavesOf(stored)) {
    for (const token of dynamicReferenceTokens(leaf)) {
      const plaintext = plaintextIn(value, token, from);
      // The producer was sent the text of the reference, which holds no secret.
      if (plaintext === undefined && scalarLeaves(value).some((text) => text.includes(token))) {
        continue;
      }
      if (plaintext === undefined || plaintext.length < MIN_NEEDLE_LENGTH) {
        if (isName) continue;
        masked = true;
        derived.push(...scalarLeaves(value));
        continue;
      }
      whole.push(plaintext);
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
  positionRead(context, to, hiddenText ?? [], readKey);
  if (isName || (!masked && whole.length === 0)) return;
  const text = derived.filter((leaf) => leaf !== '');
  hideFromLines(resolver, text, to, context);
  noteSecretEcho(to, masked ? text : undefined, whole, { composed: composed && masked });
}

/**
 * A value a producer of THIS run holds in the clear. Its own pass knows which text is secret, so
 * nothing is looked up. Call before any line that prints the value. Returns whether the value
 * repeats a property, so its secrecy is settled.
 */
export function noteFreshSecretEcho(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  attributeName: string,
  value: unknown,
  context: ResolverContext,
  sourceKey: string | undefined
): boolean {
  const bag = context.recordedSecretValues;
  const producer = context.producerSecrets?.(logicalId);
  if (bag === undefined || producer === undefined || producer === bag) return false;
  if (!carriesInheritedRedaction(producer) && derivedSecretTextOf(producer).size === 0) {
    return false;
  }
  if (value === undefined || carriesSecretMask(value) || holdsReferenceTextOnly(value, producer)) {
    return false;
  }
  const record = Object.hasOwn(context.resources, logicalId)
    ? context.resources[logicalId]
    : undefined;
  const template = context.producerTemplateProperties?.(logicalId);
  const source = propertyNamedBy(template, attributeName, context.conditions);
  const sent = propertyNamedBy(record?.properties, attributeName);
  const holdsSent =
    sent !== undefined &&
    canonicalJson(scalarLeaves(sent.value)) === canonicalJson(scalarLeaves(value));
  if (
    source === undefined &&
    holdsSent &&
    unwalkedSecret(template, logicalId, attributeName, context)
  ) {
    maskWhole(resolver, value, bag, context, sourceKey);
    return true;
  }
  const repeats = source !== undefined && holdsSent;
  const stored = repeats
    ? storedForm(value, source.value, producer)
    : flattenComposedSecretText(
        redactForState(value, { provenance: 'value-scan', secrets: producer }),
        producer,
        [record?.physicalId]
      );
  const hides = derivedTextIn(value, stored) !== undefined;
  if (hides && isPhysicalNameText(value, record, producer)) return repeats;
  if (isNestedNameAttribute(attributeName, value, producer, record)) {
    recordPhysicalNameCopy(bag, value);
    return true;
  }
  if (
    holdsProducerName(value, stored, producer, [
      record?.physicalId,
      repeats ? undefined : context.producerPreRunPhysicalId?.(logicalId),
    ])
  ) {
    return repeats;
  }
  if (!repeats && !mayCarryPairs(value, stored, producer)) return false;
  carryStoredForm(resolver, value, stored, source?.value, producer, bag, context, sourceKey, {
    composed: !repeats,
  });
  if (!repeats) maskComposedText(value, stored, producer, bag, record?.physicalId);
  return repeats;
}

/**
 * An output has no record of derived leaves, so text composed around a `NoEcho` value needs its own
 * pair. A physical id is public, and so is text that holds the same name.
 */
function maskComposedText(
  value: unknown,
  stored: unknown,
  from: RecordedSecretValues,
  to: RecordedSecretValues,
  physicalId: string | undefined
): void {
  const id = physicalId?.toLowerCase() ?? '';
  for (const leaf of derivedTextIn(value, stored) ?? []) {
    const held = [...from].some(
      ([plaintext, form]) =>
        form === SECRET_MASK &&
        plaintext.length >= MIN_NEEDLE_LENGTH &&
        leaf.includes(plaintext) &&
        !id.includes(plaintext.toLowerCase())
    );
    if (held || holdsDerivedPiece(leaf, from, [physicalId])) recordDerivedMaskOnlyValue(to, leaf);
  }
}

/**
 * Under another name the producer's secrets are found by value: text every ARN of a service holds
 * is no evidence.
 */
function mayCarryPairs(value: unknown, stored: unknown, from: RecordedSecretValues): boolean {
  if (derivedTextIn(value, stored) !== undefined) return true;
  const text = scalarLeaves(value).map((leaf) => leaf.replace(ARN_FRAME, ''));
  let found = false;
  for (const leaf of wholeStringLeavesOf(stored)) {
    for (const token of dynamicReferenceTokens(leaf)) {
      const plaintext = plaintextIn(value, token, from);
      if (plaintext === undefined) continue;
      if (!text.some((part) => part.includes(plaintext))) return false;
      found = true;
    }
  }
  return found;
}

const ARN_FRAME = /^arn:[^:]*:[^:]*:[^:]*:[^:]*:/;

export function maskWhole(
  resolver: IntrinsicFunctionResolver,
  value: unknown,
  bag: RecordedSecretValues,
  context: ResolverContext,
  sourceKey: string | undefined
): void {
  const text = scalarLeaves(value).filter((leaf) => leaf !== '');
  hideFromLines(resolver, text, bag, context);
  for (const leaf of text) recordDerivedMaskOnlyValue(bag, leaf);
  positionRead(context, bag, text, sourceKey);
  noteSecretEcho(bag, text);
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
  physicalIds: readonly unknown[]
): boolean {
  if (derivedTextIn(value, stored) !== undefined) return false;
  const ids = physicalIds.flatMap((id) => (typeof id === 'string' ? [id.toLowerCase()] : []));
  return [...wholeStringLeavesOf(stored)].some((leaf) =>
    dynamicReferenceTokens(leaf).some((token) => {
      const plaintext = plaintextIn(value, token, producer);
      return plaintext !== undefined && ids.some((id) => id.includes(plaintext.toLowerCase()));
    })
  );
}

function declaresNoEchoAttribute(resource: ResourceState, attributeName: string): boolean {
  const names = resource.noEchoAttributeNames as unknown;
  return Array.isArray(names) && names.includes(attributeName);
}

/** The template properties of a producer whose attributes cdkd may evaluate. */
function evaluableProperties(
  resource: ResourceState,
  logicalId: string,
  attributeName: string,
  context: ResolverContext
): Record<string, unknown> | undefined {
  if (
    isCustomResourceType(resource.resourceType) ||
    resource.resourceType === NESTED_STACK_RESOURCE_TYPE ||
    isCreateOnlyCredentialAttribute(resource.resourceType, attributeName)
  ) {
    return undefined;
  }
  const template = context.template?.Resources;
  const producer =
    template !== undefined && Object.hasOwn(template, logicalId) ? template[logicalId] : undefined;
  if (producer?.Type !== resource.resourceType) return undefined;
  return producer.Properties;
}

/** Whether the attribute is a path into a property that holds a secret and cannot be walked. */
function unwalkedSecret(
  properties: unknown,
  logicalId: string,
  attributeName: string,
  context: ResolverContext
): boolean {
  return (
    unwalkedPropertyOf(properties, attributeName, context.conditions) !== undefined &&
    repeatsSecret(logicalId, attributeName, context)
  );
}

function repeatsSecret(
  logicalId: string,
  attributeName: string,
  context: ResolverContext
): boolean {
  const template = context.template?.Resources ?? {};
  return builtFromSecretReference(
    { 'Fn::GetAtt': [logicalId, attributeName] },
    (id) => ({
      template: Object.hasOwn(template, id) ? template[id]?.Properties : undefined,
      recorded: Object.hasOwn(context.resources, id)
        ? context.resources[id]?.properties
        : undefined,
    }),
    context.conditions
  );
}

/** Call before a line that prints a value read from AWS. */
export function hideRepeatedSecretFromLines(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  attributeName: string,
  value: unknown,
  context: ResolverContext
): void {
  const bag = context.recordedSecretValues;
  if (bag === undefined || !repeatsSecret(logicalId, attributeName, context)) return;
  const producer = Object.hasOwn(context.resources, logicalId)
    ? context.resources[logicalId]
    : undefined;
  if (isPhysicalNameText(value, producer, bag)) return;
  hideFromLines(resolver, scalarLeaves(value), bag, context);
}

/**
 * A value read from AWS, for a producer this run did not write. Returns what to serve: the value,
 * or in the diff phase, which looks nothing up, the producer's stored form.
 */
export async function settleLiveSecretEcho(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  attributeName: string,
  value: unknown,
  resource: ResourceState,
  context: ResolverContext,
  sourceKey: string | undefined
): Promise<unknown> {
  const bag = context.recordedSecretValues;
  if (bag === undefined || context.provenanceCapture || value === undefined) return value;
  if (carriesSecretMask(value) || valueMentionsDynamicReference(value)) return value;
  const properties = evaluableProperties(resource, logicalId, attributeName, context);
  const source = propertyNamedBy(properties, attributeName, context.conditions);
  if (source === undefined) {
    if (unwalkedSecret(properties, logicalId, attributeName, context)) {
      maskWhole(resolver, value, bag, context, sourceKey);
    }
    return value;
  }
  if (!repeatsSecret(logicalId, attributeName, context)) return value;
  if (context.skipDynamicReferences) {
    const held = propertyNamedBy(resource.properties, attributeName)?.value;
    if (!isPhysicalNameText(value, resource, bag)) {
      hideFromLines(resolver, scalarLeaves(value), bag, context);
    }
    if (carriesSecretMask(held)) return held;
    if (!valueMentionsDynamicReference(held)) return value;
    noteSecretEcho(bag, undefined);
    return held;
  }
  const evaluated = await evaluateSource(
    resolver,
    logicalId,
    attributeName,
    source.value,
    context,
    {
      warn: false,
    }
  );
  if (evaluated !== undefined && holdsPublicText(source.value, evaluated, context)) return value;
  if (
    evaluated !== undefined &&
    (carriesSecretMask(evaluated.stored) || valueMentionsDynamicReference(evaluated.stored)) &&
    canonicalJson(scalarLeaves(evaluated.value)) === canonicalJson(scalarLeaves(value))
  ) {
    const { stored, own } = evaluated;
    carryStoredForm(resolver, value, stored, source.value, own, bag, context, sourceKey, {
      producer: resource,
    });
    return value;
  }
  // A `NoEcho` value, or a secret from before a rotation: no reference renders it.
  if (evaluated !== undefined) {
    carryConsumedPairs(source.value, evaluated.own, bag);
    noteEarlierText(value, evaluated.value);
  }
  maskWhole(resolver, value, bag, context, sourceKey);
  return value;
}

/** The property only names a secret: no text of one reaches its value. */
function holdsPublicText(
  source: unknown,
  { stored, own }: { stored: unknown; own: RecordedSecretValues },
  context: ResolverContext
): boolean {
  return (
    !carriesSecretMask(stored) &&
    !valueMentionsDynamicReference(stored) &&
    !valueCarriesSecretText(source, own, noEchoParametersOf(context), context.conditions)
  );
}

/** A parameter binds its text trimmed, which no template text can say of a secret. */
function bindsAsWritten(value: unknown): boolean {
  return value !== undefined && (typeof value !== 'string' || boundParameterText(value) === value);
}

/** The value and stored form of a producer property's own expression, in a bag of its own. */
async function evaluateSource(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  attributeName: string,
  source: unknown,
  context: ResolverContext,
  options: { warn: boolean; pins?: ReadonlyMap<string, string>; asWritten?: true }
): Promise<{ value: unknown; stored: unknown; own: RecordedSecretValues } | undefined> {
  const reads: NonNullable<ResolverContext['redactedAttributeReads']> = [];
  const own: RecordedSecretValues = new Map();
  if (context.inheritedSecrets && carriesInheritedRedaction(context.inheritedSecrets)) {
    inheritNestedStackParameterAssociations(own, context.inheritedSecrets);
  }
  const { provenanceSink: _reader, ...rest } = context;
  const positioned = context.subFloorNoEchoReads ?? new Set<string>();
  const ownContext = {
    ...rest,
    recordedSecretValues: own,
    redactedAttributeReads: reads,
    unresolvedReads: undefined,
    subFloorNoEchoReads: positioned,
    ...(options.pins !== undefined && { referencePins: options.pins }),
  };
  let value: unknown;
  try {
    value = await withDetachedConsumption(() => resolver.resolveValue(source, ownContext));
    if (options.asWritten !== true && context.valueAsSent !== undefined && value !== undefined) {
      const path = attributeName.split('.');
      value = await context.valueAsSent({ logicalId, path, source }, value, own);
    }
  } catch (error) {
    // A deploy goes on to refuse the mask, and this is the cause it cannot name.
    const line = safeMsg`Could not evaluate the property ${displayMasked(resolver, logicalId, context)}.${displayMasked(resolver, attributeName, context)} repeats: ${logOperand(resolver, describeAwsFailure(error).detail, ownContext, { render: 'plain' })}`;
    if (options.warn) resolver.logger.warn(line);
    else resolver.logger.debug(line);
    return undefined;
  }
  if (reads.length > 0 || value === undefined) return undefined;
  const hidden = noEchoCoordinatesOf(source, value, {
    parameters: noEchoParametersOf(context),
    subFloorReads: positioned,
    isPublicPiece: (node) => isPublicPiece(own, node),
    ...(context.conditions !== undefined && { conditions: context.conditions }),
  });
  return { value, stored: maskAtCoordinates(storedForm(value, source, own), hidden), own };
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
  // A piece cut from a reference compares as a masked one, though nothing is looked up.
  const noteUnreadReference = (): void => {
    if (hidden && !carriesSecretMask(recorded)) noteSecretEcho(bag, undefined);
  };
  if (hidden && context.skipDynamicReferences !== true) {
    const bound: unknown[] = [];
    const text = context.nestedOutputText?.(logicalId, attributeName, bound);
    const evaluate = (written: unknown) =>
      evaluateSource(resolver, logicalId, attributeName, written, context, {
        warn: true,
        asWritten: true,
      });
    let evaluated = text === undefined ? undefined : await evaluate(text);
    for (const passed of evaluated === undefined ? [] : bound) {
      if (!bindsAsWritten((await evaluate(passed))?.value)) evaluated = undefined;
    }
    if (evaluated !== undefined) {
      const { value, stored, own } = evaluated;
      carryStoredForm(resolver, value, stored, text, own, bag, context, sourceKey, {
        throughNestedStack: true,
      });
      return { value };
    }
  }
  const properties = evaluableProperties(resource, logicalId, attributeName, context);
  const property =
    properties !== undefined && Object.hasOwn(properties, attributeName)
      ? attributeName
      : attributeName.split('.')[0]!;
  const provenHeld = context.producerProvenHeld?.(logicalId, property) === true;
  // Served from a readback of AWS or refused, never from a parameter value that may have moved.
  if (!provenHeld && declaresNoEchoAttribute(resource, attributeName)) return undefined;
  const source = propertyNamedBy(properties, attributeName, context.conditions);
  if (source === undefined) {
    if (!hidden && unwalkedSecret(properties, logicalId, attributeName, context)) {
      maskWhole(resolver, recorded, bag, context, sourceKey);
      return { value: recorded };
    }
    // The deploy resolves the reference before it cuts, whatever the attribute's name.
    if (properties !== undefined && context.skipDynamicReferences) noteUnreadReference();
    return undefined;
  }
  // An older cdkd recorded this in the clear: keep it out of the lines until a deploy repairs it.
  const older = !hidden && repeatsSecret(logicalId, attributeName, context);
  if (older && !isPhysicalNameText(recorded, resource, bag)) {
    hideFromLines(resolver, scalarLeaves(recorded), bag, context);
  }
  if (context.skipDynamicReferences) {
    noteUnreadReference();
    return undefined;
  }
  if (!hidden && context.bestEffort !== true) {
    // A producer of this run is settled from its own pass, without a lookup.
    if (!older || context.producerSecrets?.(logicalId) !== undefined) return undefined;
    return {
      value: await settleLiveSecretEcho(
        resolver,
        logicalId,
        attributeName,
        recorded,
        resource,
        context,
        sourceKey
      ),
    };
  }
  if (!hidden && canonicalJson(recorded) === canonicalJson(source.value)) return undefined;

  // What the producer holds, not what the secret holds today.
  const pins = sentVersions(resource);
  const evaluate = (
    written: unknown
  ): Promise<{ value: unknown; stored: unknown; own: RecordedSecretValues } | undefined> =>
    evaluateSource(resolver, logicalId, attributeName, written, context, {
      warn: hidden && context.bestEffort !== true,
      pins,
    });
  let evaluated = await evaluate(source.value);
  if (
    evaluated !== undefined &&
    !isStoredForm(recorded, evaluated) &&
    spellsReferencesOf(source.value, recorded)
  ) {
    // The template moved on, and this producer was not sent the change: it holds what its record
    // names.
    evaluated = await evaluate(recorded);
  }
  if (evaluated === undefined) return undefined;
  const { value, stored, own } = evaluated;
  const unsure =
    hidden &&
    !provenHeld &&
    [...referenceTokensIn([...own.values()])].some((ref) => !pins.has(ref));
  // The same value may have been written another way, which the record masked.
  const holdsEvaluated =
    isStoredForm(recorded, evaluated) ||
    (recorded === SECRET_MASK &&
      (provenHeld || (await context.producerHoldsTemplateValue?.(logicalId, property)) === true));
  if (!holdsEvaluated) {
    if (hidden || canonicalJson(scalarLeaves(value)) !== canonicalJson(scalarLeaves(recorded))) {
      return undefined;
    }
  }
  if (hidden) {
    const held = await stillHeldByProducer(value, stored, attributeName, resource);
    if (held === false) return undefined;
    // Today's value, which the producer may not hold: a reader that holds it is left as it is, and
    // no other is sent it.
    if (unsure && held !== 'proven') {
      const key = displayMasked(resolver, attributeName, context);
      pushRedactedAttributeRead(resolver, context, {
        kind: 'attribute',
        logicalId,
        key,
        display: `${displayMasked(resolver, logicalId, context)}.${key}`,
      });
    }
  }
  carryStoredForm(resolver, value, stored, source.value, own, bag, context, sourceKey, {
    producer: resource,
  });
  return { value: hidden ? value : recorded };
}

/**
 * Whether `recorded` is a stored form of the evaluated value. An attribute may keep a reference
 * where the property walk masks the leaf, as under an `Fn::If`.
 */
function isStoredForm(
  recorded: unknown,
  { value, stored, own }: { value: unknown; stored: unknown; own: RecordedSecretValues }
): boolean {
  const [held, forms, plain] = [recorded, stored, value].map(scalarLeaves) as [
    string[],
    string[],
    string[],
  ];
  return (
    held.length === forms.length &&
    held.length === plain.length &&
    held.every(
      (leaf, i) =>
        leaf === forms[i] ||
        (forms[i] === SECRET_MASK && plaintextOfReferencesIn(leaf, own) === plain[i])
    )
  );
}

/** `leaf` with each reference replaced by its value, or `undefined` where one is not known. */
export function plaintextOfReferencesIn(
  leaf: string,
  own: RecordedSecretValues
): string | undefined {
  let out = '';
  let from = 0;
  for (const { start, end } of dynamicReferenceSpans(leaf)) {
    const plaintext = resolvedPlaintextOf(own, leaf.slice(start, end));
    if (plaintext === undefined) return undefined;
    out += leaf.slice(from, start) + plaintext;
    from = end;
  }
  return from === 0 ? undefined : out + leaf.slice(from);
}

/** Whether `recorded` holds whole references only, each one spelled in `source`. */
function spellsReferencesOf(source: unknown, recorded: unknown): boolean {
  if (carriesSecretMask(recorded) || !valueMentionsDynamicReference(recorded)) return false;
  const written = [...wholeStringLeavesOf(source)];
  return [...wholeStringLeavesOf(recorded)].every((leaf) =>
    dynamicReferenceTokens(leaf).every((token) => written.some((text) => text.includes(token)))
  );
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
): Promise<boolean | 'proven'> {
  const leaves = derivedTextIn(value, stored) ?? scalarLeaves(value);
  if (leaves.length > 0 && leaves.every((leaf) => namesResource(resource.physicalId, leaf))) {
    return 'proven';
  }
  const property = attributeName.split('.')[0];
  const paths = await (
    cachedCreateOnlyPropertyPaths(resource.resourceType) ??
    getCreateOnlyPropertyPaths(resource.resourceType)
  ).catch(() => undefined);
  if (paths === undefined) return false;
  // A failed lookup answers from the bundled snapshot; a type outside it stays unknown.
  if (
    createOnlyLookupFellBack(resource.resourceType) &&
    cachedCreateOnlyPropertyPaths(resource.resourceType) === undefined
  ) {
    return false;
  }
  return !paths.some((path) => path[0] === property);
}

/** The version of each reference the producer was sent, where its record names one. */
function sentVersions(resource: ResourceState): ReadonlyMap<string, string> {
  const pins = new Map<string, string>();
  for (const ref of Object.keys(resource.referenceProvenance ?? {})) {
    const versions = recordedProvenanceOf(resource, ref)?.versions;
    if (versions?.length === 1) pins.set(ref, versions[0]!);
  }
  return pins;
}

/** The secrets a recorded text was served with, so that the reader's cut of it is masked. */
export function noteServedReferences(recorded: unknown, context: ResolverContext): void {
  const bag = context.recordedSecretValues;
  if (bag === undefined || !valueMentionsDynamicReference(recorded)) return;
  const tokens = new Set([...wholeStringLeavesOf(recorded)].flatMap(dynamicReferenceTokens));
  // Every version read: the one it was served with may not be the one the reference has now.
  const whole = [...bag].flatMap(([text, token]) => (tokens.has(token) ? [text] : []));
  if (whole.length > 0) noteSecretEcho(bag, undefined, whole);
}

/** Whether a reference in `recorded` was served with a value too short for a needle. */
export function holdsShortSecret(recorded: unknown, context: ResolverContext): boolean {
  const bag = context.recordedSecretValues;
  return (
    bag !== undefined &&
    [...referenceTokensIn(recorded)].some(
      (token) => (resolvedPlaintextOf(bag, token)?.length ?? 0) < MIN_NEEDLE_LENGTH
    )
  );
}

/**
 * Whether the producer itself is sent the text of each reference `served` holds, as a `Ref` to a
 * parameter holding one sends it: AWS then returns that text, which is no secret.
 */
export async function sentAsReferenceText(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  served: unknown,
  context: ResolverContext
): Promise<boolean> {
  const resource = Object.hasOwn(context.resources, logicalId)
    ? context.resources[logicalId]
    : undefined;
  if (resource === undefined || context.recordedSecretValues === undefined) return false;
  const missing = referenceTokensIn(served);
  for (const [name, recorded] of Object.entries(resource.properties ?? {})) {
    const held = [...referenceTokensIn(recorded)].filter((token) => missing.has(token));
    const properties = evaluableProperties(resource, logicalId, name, context);
    if (held.length === 0 || properties === undefined || !Object.hasOwn(properties, name)) continue;
    const evaluated = await evaluateSource(resolver, logicalId, name, properties[name], context, {
      warn: false,
    });
    if (evaluated === undefined) return false;
    const sent = referenceTokensIn(evaluated.value);
    for (const token of held) {
      // Beside a property that resolves it, the attribute may hold the secret.
      if (!sent.has(token) || resolvedPlaintextOf(evaluated.own, token) !== undefined) return false;
      missing.delete(token);
    }
  }
  return missing.size === 0;
}

/** Whether a read serves a recorded reference that cdkd could not resolve. */
export function leavesRepeatedReference(served: unknown, context: ResolverContext): boolean {
  if (context.bestEffort === true || context.skipDynamicReferences || context.provenanceCapture) {
    return false;
  }
  return valueMentionsDynamicReference(served);
}
