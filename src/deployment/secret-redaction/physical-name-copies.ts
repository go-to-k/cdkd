import type { ResourceState } from '../../types/state.js';
import { SECRET_MASK, type RecordedSecretValues } from './pairs.js';
import { sideSetOf } from './mask-only.js';

/**
 * Physical ids stay plaintext: the value scan keeps matches inside them, else destroy sends
 * `{{resolve:` text to AWS.
 */
export const physicalNameCopiesOf = new WeakMap<RecordedSecretValues, Set<string>>();

export function recordPhysicalNameCopy(secrets: RecordedSecretValues, physicalId: string): void {
  if (physicalId === '') return;
  sideSetOf(physicalNameCopiesOf, secrets).add(physicalId);
}

/** Read for the attributes walk ONLY: the row's `properties` must keep their reference form. */
export const attributeIdCopiesOf = new WeakMap<RecordedSecretValues, Set<string>>();

export function recordAttributeIdCopy(secrets: RecordedSecretValues, physicalId: string): void {
  if (physicalId === '') return;
  sideSetOf(attributeIdCopiesOf, secrets).add(physicalId);
}

/** Of a nested stack that ran: what `nestedNameAttributes` will say, with each value. */
const nestedNameAttributesOf = new WeakMap<RecordedSecretValues, ReadonlyMap<string, string>>();

export function recordNestedNameAttributes(
  secrets: RecordedSecretValues,
  names: ReadonlyMap<string, string>
): void {
  nestedNameAttributesOf.set(secrets, names);
}

type NestedRow = {
  attributes?: ResourceState['attributes'];
  nestedNameAttributes?: ResourceState['nestedNameAttributes'];
};

/**
 * Whether the child said that the attribute holds a name of its own. By attribute: another one
 * with the same text may be secret.
 */
export function isNestedNameAttribute(
  attributeName: string,
  value: unknown,
  secrets: RecordedSecretValues | undefined,
  row?: NestedRow
): value is string {
  if (typeof value !== 'string' || value === SECRET_MASK) return false;
  const ran = secrets && nestedNameAttributesOf.get(secrets);
  if (ran !== undefined) return ran.get(attributeName) === value;
  const recorded: unknown = row?.nestedNameAttributes;
  return (
    Array.isArray(recorded) &&
    recorded.includes(attributeName) &&
    row?.attributes?.[attributeName] === value
  );
}

/** The row with the attributes that hold a name listed. */
export function withNestedNameAttributes<T extends NestedRow>(
  record: T,
  secrets: RecordedSecretValues
): T {
  const names = Object.entries(record.attributes ?? {}).flatMap(([name, value]) =>
    isNestedNameAttribute(name, value, secrets, record) ? [name] : []
  );
  const { nestedNameAttributes: _before, ...rest } = record;
  return (names.length > 0 ? { ...rest, nestedNameAttributes: names } : rest) as T;
}

export function physicalNameSpans(
  names: ReadonlySet<string> | undefined,
  value: string
): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  if (names === undefined) return spans;
  for (const name of names) {
    for (let at = value.indexOf(name); at !== -1; at = value.indexOf(name, at + 1)) {
      spans.push({ start: at, end: at + name.length });
    }
  }
  return spans;
}
