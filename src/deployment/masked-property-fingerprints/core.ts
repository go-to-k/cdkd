import { createHash } from 'node:crypto';
import {
  MIN_NEEDLE_LENGTH,
  printingCorpusOf,
  type RecordedSecretValues,
} from '../secret-redaction.js';

import { isPublicCut } from '../secret-redaction/masked-sources.js';

const FINGERPRINT_LAYOUT = 1;
export const INPUT_FINGERPRINT_LAYOUT = 2;
export const SPELLED_FINGERPRINT_LAYOUT = 1;

export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export const REFUSED_FINGERPRINT = 'refused:secret-in-template';

export const FINGERPRINT_PREFIX = 'sha256:';
export const INPUT_FINGERPRINT_PREFIX = 'inputs-sha256:';
export const REFERENCE_FINGERPRINT_PREFIX = 'refs-sha256:';
export const SPELLED_FINGERPRINT_PREFIX = 'spelled-sha256:';
export const TEXT_HALF_SEPARATOR = '+';

/** An input half no walk produces, so the property is sent again whatever its inputs hold. */
export function unprovenInputFingerprint(entry: string): string {
  const { text } = splitInputFingerprint(entry);
  return `${INPUT_FINGERPRINT_PREFIX}unproven${TEXT_HALF_SEPARATOR}${text ?? ''}`;
}

export function isUnprovenInputFingerprint(entry: string): boolean {
  return splitInputFingerprint(entry).input === `${INPUT_FINGERPRINT_PREFIX}unproven`;
}

export function splitInputFingerprint(entry: string): { input: string; text: string | undefined } {
  const at = entry.indexOf(TEXT_HALF_SEPARATOR);
  if (at < 0) return { input: entry, text: undefined };
  const text = entry.slice(at + 1);
  return {
    input: entry.slice(0, at),
    text: text.startsWith(FINGERPRINT_PREFIX) ? text : undefined,
  };
}

/** Keeps the entries bound to the input fingerprint the same record holds. */
export function boundSpelledFingerprints(
  inputs: ReadonlyMap<string, string>,
  spelled: Readonly<Record<string, unknown>> | undefined
): Record<string, string> | undefined {
  const entries = Object.entries(spelled ?? {}).filter((entry): entry is [string, string] => {
    const [key, value] = entry;
    const input = inputs.get(key);
    return (
      typeof value === 'string' &&
      value.startsWith(SPELLED_FINGERPRINT_PREFIX) &&
      input !== undefined &&
      value.endsWith(`${TEXT_HALF_SEPARATOR}${input}`)
    );
  });
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function templateCarriesNeedle(
  templateValue: unknown,
  secrets: RecordedSecretValues
): boolean {
  const text = canonicalJson(templateValue);
  for (const needle of printingCorpusOf(secrets).keys()) {
    if (needle.length < MIN_NEEDLE_LENGTH || isPublicCut(needle)) continue;
    if (text.includes(needle) || text.includes(JSON.stringify(needle).slice(1, -1))) return true;
  }
  return false;
}

export function maskedPropertyFingerprint(templateValue: unknown): string {
  const digest = createHash('sha256')
    .update(canonicalJson({ layout: FINGERPRINT_LAYOUT, value: templateValue }))
    .digest('hex');
  return `${FINGERPRINT_PREFIX}${digest}`;
}
