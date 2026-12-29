import { type RecordedSecretValues, SECRET_MASK } from './pairs.js';
import { isPlainObject } from './rules.js';
import { isMaskLeaf } from './recorded-secrecy.js';

/** Holds plaintext: in memory only, never log or persist it. */
const attributeSecretTexts = new WeakMap<RecordedSecretValues, Set<string>>();

/** Notes a text around a secret that an attribute (a nested stack's output) was read as. */
export function noteAttributeSecretText(secrets: RecordedSecretValues, text: string): void {
  const texts = attributeSecretTexts.get(secrets) ?? new Set<string>();
  texts.add(text);
  attributeSecretTexts.set(secrets, texts);
}

/**
 * `desired` as an older cdkd recorded it, where `recorded` is its mask of a leaf that reads such a
 * text: compared as anything else, every such property is sent, or replaced, after an upgrade.
 */
export function asMaskedByOlderRecord(
  desired: Record<string, unknown>,
  recorded: unknown,
  resolved: unknown,
  secrets: RecordedSecretValues
): Record<string, unknown> {
  const texts = attributeSecretTexts.get(secrets);
  if (texts === undefined) return desired;
  const at = (bag: unknown, key: string): unknown =>
    isPlainObject(bag) && Object.hasOwn(bag, key) ? bag[key] : undefined;
  const walk = (value: unknown, before: unknown, sent: unknown): unknown => {
    if (typeof value === 'string') {
      const masked =
        isMaskLeaf(before) &&
        typeof sent === 'string' &&
        [...texts].some((text) => sent.includes(text));
      return masked ? SECRET_MASK : value;
    }
    if (Array.isArray(value)) {
      if (!Array.isArray(before) || !Array.isArray(sent)) return value;
      if (before.length !== value.length || sent.length !== value.length) return value;
      const out = value.map((item, i) => walk(item, before[i], sent[i]));
      return out.some((item, i) => item !== value[i]) ? out : value;
    }
    if (!isPlainObject(value)) return value;
    const entries = Object.entries(value).map(([key, item]): [string, unknown] => [
      key,
      walk(item, at(before, key), at(sent, key)),
    ]);
    return entries.some(([key, item]) => item !== value[key]) ? Object.fromEntries(entries) : value;
  };
  return walk(desired, recorded, resolved) as Record<string, unknown>;
}
