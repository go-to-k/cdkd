import { referenceProvenanceOf } from '../../reference-provenance-record.js';
import { passProvenanceFor } from '../../secret-redaction/reference-provenance.js';
import { dynamicReferenceTokens, type RecordedSecretValues } from '../../secret-redaction.js';

export function tokensIn(value: unknown): string[] {
  if (value === undefined) return [];
  return dynamicReferenceTokens(JSON.stringify(value) ?? '');
}

/**
 * After a rotation, matching today's plaintext says nothing about what AWS holds, so callers must
 * keep the change.
 */
export function tokenVersionMoved(
  record: unknown,
  tokens: Iterable<string>,
  secrets: RecordedSecretValues
): boolean {
  const recorded = referenceProvenanceOf(record);
  if (recorded === undefined) return false;
  for (const token of tokens) {
    const was = recorded[token]?.versions;
    const now = passProvenanceFor(secrets, token)?.versions;
    if (was === undefined || was.length === 0 || now === undefined || now.length === 0) continue;
    if (!now.some((version) => was.includes(version))) return true;
  }
  return false;
}
