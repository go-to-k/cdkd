import {
  type Node as YamlNode,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  parse as parseYaml,
  parseDocument,
} from 'yaml';
import type { JsonPatchOp } from './json-patch-generator.js';
import { isPlainObject, parsePointer, schemaPathOverlaps, toPointer } from './cc-patch-model.js';

export interface RespelledKey {
  /**
   * Top-level mapping key the read model strips from the declared document; revert wraps the
   * read-back in it again.
   */
  readonly readBackUnwraps: string;
}

// Only measured keys are sent up front. Any other declared document string is re-sent only after a
// content refusal, and a scalar never is.
export const CC_READ_BACK_RESPELLED_KEYS: Readonly<
  Record<string, Readonly<Record<string, RespelledKey>>>
> = {
  'AWS::Amplify::App': { CustomHeaders: { readBackUnwraps: 'customHeaders' } },
};

export function isDocumentString(text: unknown): text is string {
  if (typeof text !== 'string') return false;
  try {
    const parsed: unknown = parseYaml(text, { logLevel: 'error' });
    return parsed !== null && typeof parsed === 'object';
  } catch {
    return false;
  }
}

function touched(patch: readonly JsonPatchOp[], key: string): boolean {
  return patch.some((op) => {
    const tokens = parsePointer(op.path);
    return tokens === undefined || tokens.length === 0 || tokens[0] === key;
  });
}

function declaredSpelling(
  patch: readonly JsonPatchOp[],
  desired: Record<string, unknown>,
  liveModel: Record<string, unknown>,
  key: string
): JsonPatchOp | undefined {
  if (!Object.hasOwn(desired, key) || !Object.hasOwn(liveModel, key)) return undefined;
  const declared = desired[key];
  const live = liveModel[key];
  if (typeof declared !== 'string' || typeof live !== 'string' || declared === live)
    return undefined;
  if (touched(patch, key)) return undefined;
  return { op: 'replace', path: toPointer([key]), value: declared };
}

export function withMeasuredRespelledKeysDeclared(
  resourceType: string,
  patch: readonly JsonPatchOp[],
  desired: Record<string, unknown>,
  liveModel: Record<string, unknown> | undefined
): readonly JsonPatchOp[] {
  const keys = Object.hasOwn(CC_READ_BACK_RESPELLED_KEYS, resourceType)
    ? Object.keys(CC_READ_BACK_RESPELLED_KEYS[resourceType]!)
    : [];
  if (keys.length === 0 || liveModel === undefined) return patch;
  const extra = keys.flatMap((key): JsonPatchOp[] => {
    if (Object.hasOwn(desired, key))
      return [declaredSpelling(patch, desired, liveModel, key) ?? []].flat();
    return typeof liveModel[key] === 'string' && !touched(patch, key)
      ? [{ op: 'remove', path: toPointer([key]) }]
      : [];
  });
  return extra.length === 0 ? patch : [...patch, ...extra];
}

export type ReplaceableKey = (key: string) => boolean;

export function replaceableKeysOf(
  schema: unknown,
  immutable: ReadonlyArray<readonly string[]> = []
): ReplaceableKey {
  const root = isPlainObject(schema) ? schema : {};
  const properties = isPlainObject(root['properties']) ? root['properties'] : {};
  const guarded = ['createOnlyProperties', 'readOnlyProperties', 'writeOnlyProperties']
    .flatMap((name) => (Array.isArray(root[name]) ? (root[name] as unknown[]) : []))
    .filter((p): p is string => typeof p === 'string' && p.startsWith('/properties/'))
    .map((p) => parsePointer(p.slice('/properties'.length))!)
    .concat(immutable.map((p) => [...p]));
  return (key) =>
    Object.hasOwn(properties, key) && !guarded.some((p) => schemaPathOverlaps(p, [key]));
}

export function respelledDocumentReplaces(
  patch: readonly JsonPatchOp[],
  desired: Record<string, unknown>,
  liveModel: Record<string, unknown>,
  replaceable: ReplaceableKey
): JsonPatchOp[] {
  return Object.keys(desired).flatMap((key) => {
    if (!isDocumentString(desired[key]) || !replaceable(key)) return [];
    return declaredSpelling(patch, desired, liveModel, key) ?? [];
  });
}

function respelledRow(resourceType: string, key: string): RespelledKey | undefined {
  if (!Object.hasOwn(CC_READ_BACK_RESPELLED_KEYS, resourceType)) return undefined;
  const row = CC_READ_BACK_RESPELLED_KEYS[resourceType]!;
  return Object.hasOwn(row, key) ? row[key] : undefined;
}

export function respelledKeysOf(resourceType: string): readonly string[] {
  return Object.hasOwn(CC_READ_BACK_RESPELLED_KEYS, resourceType)
    ? Object.keys(CC_READ_BACK_RESPELLED_KEYS[resourceType]!)
    : [];
}

/**
 * Non-string scalars compare by source spelling: parsed numbers can make different values equal
 * (long numbers round).
 */
class ScalarSource {
  readonly source: string;
  constructor(source: string) {
    this.source = source;
  }
}

function nodeValue(node: YamlNode | null): unknown {
  if (node === null) return new ScalarSource('');
  if (isScalar(node)) {
    return typeof node.value === 'string'
      ? node.value
      : new ScalarSource(node.source ?? String(node.value));
  }
  if (isSeq(node)) {
    const items = node.items.map((item) => nodeValue(item as YamlNode | null));
    return items.includes(undefined) ? undefined : items;
  }
  if (isMap(node)) {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const pair of node.items) {
      const key = isScalar(pair.key) ? pair.key.value : undefined;
      if (typeof key !== 'string') return undefined;
      const value = nodeValue(pair.value as YamlNode | null);
      if (value === undefined) return undefined;
      out[key] = value;
    }
    return out;
  }
  if (isAlias(node)) return undefined;
  return undefined;
}

function documentValue(row: RespelledKey, text: unknown): { value: unknown } | undefined {
  if (typeof text !== 'string') return undefined;
  let parsed: unknown;
  try {
    const doc = parseDocument(text, { logLevel: 'error' });
    if (doc.errors.length > 0) return undefined;
    parsed = nodeValue(doc.contents as YamlNode | null);
  } catch {
    return undefined;
  }
  if (parsed === undefined || parsed instanceof ScalarSource || typeof parsed !== 'object')
    return undefined;
  if (
    isPlainObject(parsed) &&
    Object.keys(parsed).length === 1 &&
    Object.hasOwn(parsed, row.readBackUnwraps)
  ) {
    return { value: parsed[row.readBackUnwraps] };
  }
  return { value: parsed };
}

function sameDocument(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof ScalarSource || b instanceof ScalarSource) {
    return a instanceof ScalarSource && b instanceof ScalarSource && a.source === b.source;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((v, i) => sameDocument(v, b[i]))
    );
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && sameDocument(a[k], b[k]))
  );
}

export function respelledDocumentsEqual(
  resourceType: string,
  key: string,
  a: unknown,
  b: unknown
): boolean {
  const row = respelledRow(resourceType, key);
  if (row === undefined) return false;
  const aDoc = documentValue(row, a);
  const bDoc = aDoc === undefined ? undefined : documentValue(row, b);
  return aDoc !== undefined && bDoc !== undefined && sameDocument(aDoc.value, bDoc.value);
}

export function respelledRevertSpelling(
  resourceType: string,
  key: string,
  declared: unknown,
  baseline: unknown
): string | undefined {
  const row = respelledRow(resourceType, key);
  if (row === undefined || typeof baseline !== 'string') return undefined;
  if (
    typeof declared === 'string' &&
    respelledDocumentsEqual(resourceType, key, declared, baseline)
  )
    return declared;
  let parsed: unknown;
  try {
    parsed = JSON.parse(baseline);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object') return undefined;
  if (
    isPlainObject(parsed) &&
    Object.keys(parsed).length === 1 &&
    Object.hasOwn(parsed, row.readBackUnwraps)
  )
    return undefined;
  return `{${JSON.stringify(row.readBackUnwraps)}:${baseline}}`;
}
