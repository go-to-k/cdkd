import { dispatchedIntrinsicKeyOf } from './dispatched-intrinsic.js';
import { valueMentionsDynamicReference } from './recorded-secrecy.js';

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

/** Whether `source` is built from a dynamic reference, also through attributes that repeat one. */
export function builtFromDynamicReference(
  source: unknown,
  propertiesOf: (logicalId: string) => unknown,
  seen: Set<string> = new Set()
): boolean {
  if (valueMentionsDynamicReference(source)) return true;
  return attributeReadsOf(source).some(([logicalId, attribute]) => {
    const step = `${logicalId}.${attribute}`;
    if (seen.has(step)) return false;
    seen.add(step);
    const inner = propertyNamedBy(propertiesOf(logicalId), attribute);
    return inner !== undefined && builtFromDynamicReference(inner.value, propertiesOf, seen);
  });
}
