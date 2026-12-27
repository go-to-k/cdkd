import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import { displayMasked } from '../masking-display.js';
import { rememberLogTwin } from '../masking.js';
import { type RedactedAttributeRead, type ResolverContext } from '../support.js';
import type { RecordedSecretValues } from '../../secret-redaction/pairs.js';
import {
  carriesSecretMask,
  crossStackSourceKey,
  recordFreshNoEchoValuesIn,
  MIN_NEEDLE_LENGTH,
  noteSubFloorNoEchoRead,
  recordLogOnlyValue,
  subFloorAttributeOwnerKey,
  subFloorLeavesOf,
  SECRET_MASK,
  wholeStringLeavesOf,
} from '../../secret-redaction.js';
import { credentialAttributeLeavesOf } from '../../../provisioning/secret-physical-id.js';
import {
  hasPassProvenance,
  passProvenanceFor,
  recordReferenceProvenanceEntry,
} from '../../secret-redaction/reference-provenance.js';

/**
 * De-dupe on the whole tuple, not `display`: a colliding entry of another `kind` would suppress a
 * refusal.
 */
export function pushRedactedAttributeRead(
  _resolver: IntrinsicFunctionResolver,
  context: ResolverContext,
  read: RedactedAttributeRead
): void {
  const bag = context.redactedAttributeReads;
  if (bag === undefined) return;
  const duplicate = bag.some(
    (entry) =>
      entry.kind === read.kind &&
      entry.logicalId === read.logicalId &&
      entry.key === read.key &&
      entry.display === read.display
  );
  if (duplicate) return;
  bag.push(read);
}

export function publicNoEchoTokens(
  resolver: IntrinsicFunctionResolver,
  context: ResolverContext,
  producer?: string
): ReadonlySet<string> {
  const tokens = new Set<string>([resolver.resolverRegion]);
  if (context.stackName !== undefined) tokens.add(context.stackName);
  const serviceToken =
    producer === undefined || !Object.hasOwn(context.resources, producer)
      ? undefined
      : context.resources[producer]?.properties?.['ServiceToken'];
  if (typeof serviceToken === 'string') {
    tokens.add(serviceToken);
    for (const segment of serviceToken.split(':')) tokens.add(segment);
  }
  const resources = context.template.Resources ?? {};
  if (producer !== undefined && Object.hasOwn(resources, producer)) {
    const walk = (node: unknown): void => {
      if (typeof node === 'string') {
        if (!node.includes('{{resolve:')) tokens.add(node);
        return;
      }
      if (node === null || typeof node !== 'object') return;
      for (const child of Object.values(node as Record<string, unknown>)) walk(child);
    };
    walk(resources[producer]?.Properties);
  }
  return tokens;
}

/**
 * Call for every value served from persisted state, BEFORE any log line prints it. Never rewrite
 * the value.
 */
export function noteAttributeSecrecy(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  attributeName: string,
  value: unknown,
  context: ResolverContext
): unknown {
  const override = carriesSecretMask(value)
    ? context.noEchoAttributeOverrides?.get(logicalId)
    : undefined;
  const served = override !== undefined && Object.hasOwn(override, attributeName);
  if (served) value = override[attributeName];
  recordSecretNamedRead(logicalId, value, context);
  recordCredentialAttributeRead(
    Object.hasOwn(context.resources, logicalId)
      ? context.resources[logicalId]?.resourceType
      : undefined,
    attributeName,
    value,
    context
  );
  recordProducerSecretPairs(logicalId, value, context);
  noteEchoedProducerSecrets(logicalId, attributeName, value, context);
  const declared = context.noEchoAttributeResources?.get(logicalId);
  const attributeIsDeclared =
    served || declared === true || (declared !== undefined && declared.has(attributeName));
  if (attributeIsDeclared && context.recordedSecretValues) {
    const publicTokens = publicNoEchoTokens(resolver, context, logicalId);
    recordFreshNoEchoValuesIn(value, context.recordedSecretValues, undefined, publicTokens);
    // No needle finds it: its log twin and the read's position hide it.
    // The read is the declared one: a value equal to a public token is hidden here too.
    const subFloor = subFloorLeavesOf(value, new Set());
    for (const leaf of subFloor) rememberLogTwin(resolver, context, leaf, SECRET_MASK);
    if (subFloor.length > 0) {
      const reads = context.subFloorNoEchoReads;
      noteSubFloorNoEchoRead(
        reads,
        crossStackSourceKey({ 'Fn::GetAtt': [logicalId, attributeName] })
      );
      noteSubFloorNoEchoRead(reads, subFloorAttributeOwnerKey(logicalId));
    }
  }
  if (context.redactedAttributeReads !== undefined && carriesSecretMask(value)) {
    // `logicalId` stays raw (it is the routing key and the `--resource` id); only `display` is
    // sanitized.
    const maskedAttributeName = displayMasked(resolver, attributeName, context);
    const record = Object.hasOwn(context.resources, logicalId)
      ? context.resources[logicalId]
      : undefined;
    const names = record?.noEchoAttributeNames as unknown;
    const declaredNoEcho = Array.isArray(names) && names.includes(attributeName);
    pushRedactedAttributeRead(resolver, context, {
      kind: 'attribute',
      logicalId,
      key: maskedAttributeName,
      ...(declaredNoEcho && { declaredNoEcho: true as const }),
      display: `${displayMasked(resolver, logicalId, context)}.${maskedAttributeName}`,
    });
  }
  return value;
}

/**
 * Copy pairs only if the producer keeps its physical id; else a reader of a replaced producer is
 * wrongly skipped as unchanged.
 */
function recordProducerSecretPairs(
  logicalId: string,
  value: unknown,
  context: ResolverContext
): void {
  const bag = context.recordedSecretValues;
  if (bag === undefined || context.producerSecrets === undefined) return;
  const producer = context.producerSecrets(logicalId);
  if (producer === undefined || producer === bag || producer.size === 0) return;
  if (hasPassProvenance(producer)) {
    const served = [...wholeStringLeavesOf(value)];
    for (const [plaintext, expression] of producer) {
      if (plaintext.length < MIN_NEEDLE_LENGTH || !expression.startsWith('{{resolve:')) continue;
      if (!served.some((leaf) => leaf.includes(plaintext))) continue;
      copyReadProvenance(producer, expression, context);
    }
  }
  const preRun = context.producerPreRunPhysicalId?.(logicalId);
  const record = Object.hasOwn(context.resources, logicalId)
    ? context.resources[logicalId]
    : undefined;
  if (typeof preRun !== 'string' || record?.physicalId !== preRun) return;
  const physicalId = preRun.toLowerCase();
  const leaves = [...wholeStringLeavesOf(value)];
  if (leaves.length === 0) return;
  for (const [plaintext, expression] of producer) {
    if (plaintext.length < MIN_NEEDLE_LENGTH || bag.has(plaintext)) continue;
    if (typeof expression !== 'string' || !expression.startsWith('{{resolve:')) continue;
    if (!physicalId.includes(plaintext.toLowerCase())) continue;
    if (leaves.some((leaf) => leaf.includes(plaintext))) bag.set(plaintext, expression);
  }
}

function copyReadProvenance(
  producer: RecordedSecretValues,
  expression: string,
  context: ResolverContext
): void {
  const entry = passProvenanceFor(producer, expression);
  if (entry === undefined) return;
  for (const bag of [context.recordedSecretValues, context.provenanceSink]) {
    if (bag !== undefined) recordReferenceProvenanceEntry(bag, expression, entry, 'read');
  }
}

function noteEchoedProducerSecrets(
  logicalId: string,
  attributeName: string,
  value: unknown,
  context: ResolverContext
): void {
  const echoed = context.echoedProducerSecrets;
  const producer = context.producerSecrets?.(logicalId);
  if (echoed === undefined || producer === undefined || typeof value !== 'string') return;
  const properties = Object.hasOwn(context.resources, logicalId)
    ? context.resources[logicalId]?.properties
    : undefined;
  if (!properties || !Object.hasOwn(properties, attributeName)) return;
  if (properties[attributeName] !== value) return;
  for (const [plaintext, expression] of producer) {
    if (!expression.startsWith('{{resolve:')) continue;
    const holds =
      plaintext.length < MIN_NEEDLE_LENGTH ? value === plaintext : value.includes(plaintext);
    if (!holds) continue;
    echoed.set(plaintext, expression);
    copyReadProvenance(producer, expression, context);
  }
}

/** Makes the record hold the reference the producer's own record holds, or the next diff differs. */
export function recordEchoedProducerSecrets(
  context: Pick<ResolverContext, 'echoedProducerSecrets' | 'recordedSecretValues'>
): void {
  const bag = context.recordedSecretValues;
  if (bag === undefined) return;
  for (const [plaintext, expression] of context.echoedProducerSecrets ?? []) {
    if (!bag.has(plaintext)) bag.set(plaintext, expression);
  }
}

/**
 * LOG-ONLY needles. Keep the `secretNameNeedles` gate: a context without it may make decisions
 * from its bag's log-only needles.
 */
export function recordCredentialAttributeRead(
  resourceType: string | undefined,
  attributeName: string,
  value: unknown,
  context: ResolverContext
): void {
  const bag = context.secretNameSink ?? context.printingSecrets ?? context.recordedSecretValues;
  if (bag === undefined || context.secretNameNeedles === undefined) return;
  // No `isLogRedactedAttribute` pre-check: a container it does not name (custom resource `Data`)
  // can hold a member the name rule does.
  const record = { resourceType, attributes: { [attributeName]: value } };
  for (const leaf of credentialAttributeLeavesOf(record)) recordLogOnlyValue(bag, leaf);
}

/** LOG-ONLY: the value is persisted and sent unchanged. Call before any line that prints it. */
export function recordSecretNamedRead(
  logicalId: string,
  value: unknown,
  context: ResolverContext
): void {
  const bag = context.secretNameSink ?? context.printingSecrets ?? context.recordedSecretValues;
  if (bag === undefined || context.secretNameNeedles === undefined) return;
  const needles = context.secretNameNeedles(logicalId);
  if (needles === undefined) return;
  for (const needle of needles) recordLogOnlyValue(bag, needle);
  for (const leaf of wholeStringLeavesOf(value)) {
    for (const needle of needles) {
      if (needle.length >= MIN_NEEDLE_LENGTH && leaf.includes(needle)) {
        recordLogOnlyValue(bag, leaf);
        break;
      }
    }
  }
}
