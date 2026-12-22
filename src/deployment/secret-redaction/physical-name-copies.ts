import { type RecordedSecretValues } from './pairs.js';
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
