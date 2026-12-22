import type { RecordedSecretValues } from '../pairs.js';
import { MIN_NEEDLE_LENGTH } from '../rules.js';
import { substringNeedlesOf } from '../fresh-noecho.js';

export function carriesChildOnlyPlaintext(
  value: unknown,
  childSecrets: RecordedSecretValues,
  parentSecrets: RecordedSecretValues
): boolean {
  const parentNeedles = new Set(substringNeedlesOf(parentSecrets));
  const childNeedles = new Set(substringNeedlesOf(childSecrets));
  const childOnly = [...childSecrets.keys()].filter(
    (plaintext) =>
      plaintext !== '' &&
      (!parentSecrets.has(plaintext) ||
        (childNeedles.has(plaintext) && !parentNeedles.has(plaintext)))
  );
  for (const needle of parentNeedles) {
    if (needle.length >= MIN_NEEDLE_LENGTH && !childSecrets.has(needle)) childOnly.push(needle);
  }
  if (childOnly.length === 0) return false;
  const visit = (node: unknown): boolean => {
    if (typeof node === 'string') return childOnly.some((plaintext) => node.includes(plaintext));
    if (Array.isArray(node)) return node.some(visit);
    if (node !== null && typeof node === 'object') return Object.values(node).some(visit);
    return false;
  };
  return visit(value);
}
