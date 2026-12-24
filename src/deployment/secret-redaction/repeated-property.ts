import { dispatchedIntrinsicKeyOf } from './dispatched-intrinsic.js';
import { canonicalJson } from './noecho-leaves.js';
import {
  holdsMaskLeaf,
  mentionsDynamicReferenceTo,
  mentionsMask,
  valueMentionsDynamicReference,
} from './recorded-secrecy.js';

/** The property an attribute repeats, by name: `Value`, or `Endpoint.Port` inside `Endpoint`. */
export function propertyNamedBy(
  properties: unknown,
  attributeName: string
): { value: unknown } | undefined {
  if (properties === null || typeof properties !== 'object') return undefined;
  if (Object.hasOwn(properties, attributeName)) {
    return { value: (properties as Record<string, unknown>)[attributeName] };
  }
  let cursor: unknown = properties;
  for (const part of attributeName.split('.')) {
    if (cursor === null || typeof cursor !== 'object' || Array.isArray(cursor)) return undefined;
    if (dispatchedIntrinsicKeyOf(cursor) !== undefined || !Object.hasOwn(cursor, part)) {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return { value: cursor };
}

function attributeReadsOf(node: unknown): Array<[string, string]> {
  if (node === null || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(attributeReadsOf);
  const record = node as Record<string, unknown>;
  const reads: Array<[string, string]> = [];
  const add = (text: string): void => {
    const dot = text.indexOf('.');
    if (dot > 0) reads.push([text.slice(0, dot), text.slice(dot + 1)]);
  };
  const getAtt = record['Fn::GetAtt'];
  if (typeof getAtt === 'string') add(getAtt);
  else if (Array.isArray(getAtt) && getAtt.every((part) => typeof part === 'string')) {
    add(getAtt.join('.'));
  }
  const sub = record['Fn::Sub'];
  const text: unknown = Array.isArray(sub) ? sub[0] : sub;
  if (typeof text === 'string') {
    for (const match of text.matchAll(/\$\{([^!}][^}]*)\}/g)) add(match[1]!);
  }
  return [...reads, ...Object.values(record).flatMap(attributeReadsOf)];
}

/** A plain `ssm` reference may be public: only the record of a property it filled tells. */
function namesSecretService(source: unknown): boolean {
  const text = JSON.stringify(source) ?? '';
  return ['secretsmanager', 'ssm-secure'].some((service) =>
    mentionsDynamicReferenceTo(text, service)
  );
}

/** Whether `source` is built from a secret reference, also through attributes that repeat one. */
export function builtFromSecretReference(
  source: unknown,
  propertiesOf: (logicalId: string) => { template: unknown; recorded: unknown },
  seen: Set<string> = new Set()
): boolean {
  if (namesSecretService(source)) return true;
  return attributeReadsOf(source).some(([logicalId, attribute]) => {
    const step = `${logicalId}.${attribute}`;
    if (seen.has(step)) return false;
    seen.add(step);
    const { template, recorded } = propertiesOf(logicalId);
    const held = propertyNamedBy(recorded, attribute)?.value;
    if (mentionsMask(held) || valueMentionsDynamicReference(held)) return true;
    const inner = propertyNamedBy(template, attribute);
    return inner !== undefined && builtFromSecretReference(inner.value, propertiesOf, seen);
  });
}

/**
 * Mask an attribute or a readback that repeats a masked property by name and value: position
 * decides, since the value scan has a length floor. The resource's own physical id is kept.
 */
export function withRepeatedPropertiesMasked<
  T extends {
    physicalId?: string;
    properties: Record<string, unknown>;
    attributes?: Record<string, unknown>;
    observedProperties?: Record<string, unknown>;
  },
>(raw: T, scrubbed: T): T {
  let next = scrubbed;
  for (const field of ['attributes', 'observedProperties'] as const) {
    const bag = scrubbed[field];
    if (bag === undefined || bag === null) continue;
    let masked: Record<string, unknown> | undefined;
    for (const [name, value] of Object.entries(bag)) {
      if (value === undefined || value === null || holdsMaskLeaf(value)) continue;
      if (value === raw.physicalId) continue;
      const stored = propertyNamedBy(scrubbed.properties, name);
      if (stored === undefined || !holdsMaskLeaf(stored.value)) continue;
      const sent = propertyNamedBy(raw.properties, name);
      if (sent === undefined || canonicalJson(sent.value) !== canonicalJson(value)) continue;
      masked ??= { ...bag };
      masked[name] = stored.value;
    }
    if (masked !== undefined) next = { ...next, [field]: masked };
  }
  return next;
}

/**
 * A value read from AWS for a property the record holds as a mask or a reference is that secret, or
 * AWS's own form of it. Neither may be recorded, so the attribute stays absent and is read again.
 */
export function withoutRepeatedSecrets(
  attributes: Readonly<Record<string, unknown>>,
  properties: unknown
): Readonly<Record<string, unknown>> {
  const kept = Object.entries(attributes).filter(([name]) => {
    const held = propertyNamedBy(properties, name)?.value;
    return !mentionsMask(held) && !valueMentionsDynamicReference(held);
  });
  return kept.length === Object.keys(attributes).length ? attributes : Object.fromEntries(kept);
}
