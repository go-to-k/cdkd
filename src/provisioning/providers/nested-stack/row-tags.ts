/**
 * Turn secrets back into {{resolve:...}} so the child never persists plaintext. Never log or
 * enumerate the bag's keys.
 */

import { literalRowTags } from '../../stack-tags.js';
import { logOnlyValuesOf } from '../../../deployment/secret-redaction/log-only.js';
import { MIN_NEEDLE_LENGTH } from '../../../deployment/secret-redaction/rules.js';
import { dynamicReferenceSpans } from '../../../deployment/secret-redaction/redact-path.js';
import { nestedStackRowTagSpellingOf } from '../../../deployment/secret-redaction/nested-stack/row-tag-spellings.js';
import type { RecordedSecretValues } from '../../../deployment/secret-redaction/pairs.js';
import { defineOwnKey } from '../../../utils/own-keys.js';

export interface ChildRowTags {
  readonly tags: Record<string, string> | undefined;
  readonly withheld: string[];
}

function holds(value: string, needle: string): boolean {
  return value === needle || (needle.length >= MIN_NEEDLE_LENGTH && value.includes(needle));
}

/**
 * No length floor on purpose: this decides what is written to state, and short secrets must not
 * leak.
 */
export function holdsRecordedSecret(text: string, secrets: RecordedSecretValues): boolean {
  const contains = (needle: string): boolean => needle !== '' && text.includes(needle);
  for (const plaintext of secrets.keys()) if (contains(plaintext)) return true;
  for (const needle of logOnlyValuesOf.get(secrets) ?? []) if (contains(needle)) return true;
  return false;
}

function nonTokenText(spelling: string): string[] {
  const parts: string[] = [];
  let at = 0;
  for (const span of dynamicReferenceSpans(spelling)) {
    parts.push(spelling.slice(at, span.start));
    at = span.end;
  }
  parts.push(spelling.slice(at));
  return parts;
}

export function childRowTags(
  rowTags: unknown,
  secrets: RecordedSecretValues | undefined
): ChildRowTags {
  const tags = literalRowTags(rowTags);
  if (tags === undefined || secrets === undefined) return { tags, withheld: [] };
  const pairs = [...secrets.entries()].sort(([a], [b]) => b.length - a.length);
  const out: Record<string, string> = {};
  const withheld: string[] = [];
  for (const [key, value] of Object.entries(tags)) {
    if (holdsRecordedSecret(key, secrets)) {
      withheld.push('(a key cdkd does not print)');
      continue;
    }
    const certified = nestedStackRowTagSpellingOf(secrets, key, value);
    if (certified !== undefined) {
      if (
        !certified.fromLiteral &&
        nonTokenText(certified.spelling).some((text) => holdsRecordedSecret(text, secrets))
      ) {
        withheld.push(key);
        continue;
      }
      defineOwnKey(out, key, certified.spelling);
      continue;
    }
    let segments: Array<{ text: string; expression: boolean }> = [
      { text: value, expression: false },
    ];
    for (const [plaintext, expression] of pairs) {
      segments = segments.flatMap((segment) => {
        if (segment.expression || !holds(segment.text, plaintext)) return [segment];
        const parts = segment.text.split(plaintext);
        return parts.flatMap((text, i) => [
          ...(i > 0 ? [{ text: expression, expression: true }] : []),
          ...(text === '' ? [] : [{ text, expression: false }]),
        ]);
      });
    }
    const unresolvable = segments.some(
      (segment) => segment.expression && dynamicReferenceSpans(segment.text).length === 0
    );
    const literal = segments.filter((segment) => !segment.expression);
    if (unresolvable || literal.some((segment) => holdsRecordedSecret(segment.text, secrets))) {
      withheld.push(key);
      continue;
    }
    defineOwnKey(out, key, segments.map((segment) => segment.text).join(''));
  }
  return { tags: out, withheld };
}
