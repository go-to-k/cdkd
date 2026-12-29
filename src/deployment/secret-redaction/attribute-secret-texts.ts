import { type RecordedSecretValues, SECRET_MASK } from './pairs.js';
import { isPlainObject } from './rules.js';
import { isMaskLeaf } from './recorded-secrecy.js';

/** Spelled as their references, never plaintext. */
const unmovedOutputTexts = new WeakMap<RecordedSecretValues, Set<string>>();

/** Notes a text around a secret that was read from a nested stack's output this run left as it was. */
export function noteUnmovedOutputText(secrets: RecordedSecretValues, spelled: string): void {
  const texts = unmovedOutputTexts.get(secrets) ?? new Set<string>();
  texts.add(spelled);
  unmovedOutputTexts.set(secrets, texts);
}

/**
 * `desired` as an older cdkd recorded it, where `recorded` is its mask of a leaf that reads such a
 * text: compared as anything else, every such property is sent, or replaced, after an upgrade.
 */
export function asMaskedByOlderRecord(
  desired: Record<string, unknown>,
  recorded: unknown,
  secrets: RecordedSecretValues
): Record<string, unknown> {
  const texts = unmovedOutputTexts.get(secrets);
  if (texts === undefined) return desired;
  const walk = (value: unknown, before: unknown): unknown => {
    if (typeof value === 'string') {
      return isMaskLeaf(before) && [...texts].some((text) => value.includes(text))
        ? SECRET_MASK
        : value;
    }
    if (Array.isArray(value)) {
      if (!Array.isArray(before) || before.length !== value.length) return value;
      return value.map((item, i) => walk(item, before[i]));
    }
    if (!isPlainObject(value) || !isPlainObject(before)) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        Object.hasOwn(before, key) ? walk(item, before[key]) : item,
      ])
    );
  };
  return walk(desired, recorded) as Record<string, unknown>;
}
