import { substitutedSpellingOf, type RecordedSecretValues } from '../pairs.js';
import { isPlainObject } from '../rules.js';
import { rendersLiteralTo } from '../positions.js';
import { dynamicReferenceSpans } from '../redact-path.js';
import { NESTED_STACK_RESOURCE_TYPE } from './parameter-tables.js';

export interface RowTagSpelling {
  readonly value: string;
  readonly spelling: string;
  readonly fromLiteral: boolean;
}

const rowTagSpellings = new WeakMap<RecordedSecretValues, Map<string, RowTagSpelling | null>>();

/** Never enumerate or log the bag's keys: they are secret plaintext. */
export function recordNestedStackRowTagSpellings(
  secrets: RecordedSecretValues,
  resourceType: string,
  resolvedProperties: unknown,
  sourceProperties: unknown
): void {
  if (resourceType !== NESTED_STACK_RESOURCE_TYPE) return;
  if (!isPlainObject(resolvedProperties) || !isPlainObject(sourceProperties)) return;
  if (!Object.hasOwn(resolvedProperties, 'Tags') || !Object.hasOwn(sourceProperties, 'Tags')) {
    return;
  }
  const resolvedTags = resolvedProperties['Tags'];
  const sourceTags = sourceProperties['Tags'];
  if (!Array.isArray(resolvedTags) || !Array.isArray(sourceTags)) return;
  const sourceByKey = new Map<string, unknown>();
  const repeated = new Set<string>();
  for (const item of sourceTags) {
    if (!isPlainObject(item)) return;
    const key = item['Key'];
    if (typeof key !== 'string') return;
    if (sourceByKey.has(key)) repeated.add(key);
    sourceByKey.set(key, item['Value']);
  }
  const table = new Map<string, RowTagSpelling | null>();
  for (const item of resolvedTags) {
    if (!isPlainObject(item)) continue;
    const key = item['Key'];
    const value = item['Value'];
    if (typeof key !== 'string' || typeof value !== 'string' || !sourceByKey.has(key)) continue;
    if (repeated.has(key) || table.has(key)) {
      table.set(key, null);
      continue;
    }
    const spelling = certifiedSpelling(secrets, sourceByKey.get(key), value);
    if (spelling !== undefined) table.set(key, spelling);
  }
  if (table.size > 0) rowTagSpellings.set(secrets, table);
  else rowTagSpellings.delete(secrets);
}

function certifiedSpelling(
  secrets: RecordedSecretValues,
  source: unknown,
  value: string
): RowTagSpelling | undefined {
  if (typeof source === 'string') {
    if (dynamicReferenceSpans(source).length === 0) {
      return source === value ? { value, spelling: source, fromLiteral: true } : undefined;
    }
    return rendersLiteralTo(source, secrets, value)
      ? { value, spelling: source, fromLiteral: true }
      : undefined;
  }
  if (!isPlainObject(source)) return undefined;
  const spelling = substitutedSpellingOf(secrets, source, value);
  return spelling === undefined ? undefined : { value, spelling, fromLiteral: false };
}

export function nestedStackRowTagSpellingOf(
  secrets: RecordedSecretValues,
  key: string,
  value: string
): RowTagSpelling | undefined {
  const entry = rowTagSpellings.get(secrets)?.get(key);
  return entry !== undefined && entry !== null && entry.value === value ? entry : undefined;
}
