import { referenceProvenanceOf } from '../../reference-provenance-record.js';
import { passProvenanceFor } from '../../secret-redaction/reference-provenance.js';
import { dynamicReferenceTokens, type RecordedSecretValues } from '../../secret-redaction.js';

export function tokensIn(value: unknown): string[] {
  if (value === undefined) return [];
  return dynamicReferenceTokens(JSON.stringify(value) ?? '');
}

/** Whether the versions a record was sent with are known to be the ones served now. */
export function tokenVersionKept(
  record: unknown,
  token: string,
  secrets: RecordedSecretValues
): boolean {
  const was = referenceProvenanceOf(record)?.[token]?.versions;
  const now = passProvenanceFor(secrets, token)?.versions;
  return was !== undefined && now?.some((version) => was.includes(version)) === true;
}

/** Whether AWS was sent the secrets a text names at the versions served now, if that is known. */
export function sentVersionsOf(
  record: unknown,
  secrets: RecordedSecretValues
): (text: unknown) => 'moved' | 'kept' | undefined {
  return (text) => {
    const tokens = tokensIn(text);
    if (tokenVersionMoved(record, tokens, secrets)) return 'moved';
    return tokens.length > 0 && tokens.every((token) => tokenVersionKept(record, token, secrets))
      ? 'kept'
      : undefined;
  };
}

/** Whether the versions a record, matching today's plaintext says nothing about what AWS holds, so callers must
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
