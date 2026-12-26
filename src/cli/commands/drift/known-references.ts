import type { RecordedSecretValues } from '../../../deployment/secret-redaction.js';
import {
  recordedProvenanceOf,
  referenceTokensIn,
} from '../../../deployment/reference-provenance-record.js';
import { passProvenanceFor } from '../../../deployment/secret-redaction/reference-provenance.js';
import { provenPublicValue } from '../../../deployment/secret-redaction/mask-only.js';

type Verdict = 'same' | 'other' | 'unknown';

/** Whether this run read the version of a secret that the last write sent to AWS. */
function versionOf(token: string, record: unknown, secrets: RecordedSecretValues): Verdict {
  if (provenPublicValue(secrets, token) !== undefined) return 'same';
  const sent = recordedProvenanceOf(record, token);
  const read = passProvenanceFor(secrets, token);
  if (sent?.versions === undefined || read?.versions === undefined) return 'unknown';
  const isSame =
    sent.versions.length === 1 &&
    read.versions.length === 1 &&
    sent.versions[0] === read.versions[0] &&
    (sent.region === undefined || read.region === undefined || sent.region === read.region);
  return isSame ? 'same' : 'other';
}

/**
 * `recorded` with the values of its references from `resolved`. A secret rotated since keeps its
 * reference: AWS may hold the older value, which this run does not know. To print, a record that
 * names no version is trusted, to save it is not.
 */
export function withKnownReferenceValues(
  recorded: Record<string, unknown>,
  resolved: Record<string, unknown>,
  {
    record,
    secrets,
    use,
  }: { record: unknown; secrets: RecordedSecretValues; use: 'print' | 'save' }
): Record<string, unknown> {
  const isKnown = (token: string): boolean => {
    const verdict = versionOf(token, record, secrets);
    return verdict === 'same' || (verdict === 'unknown' && use === 'print');
  };
  const walk = (own: unknown, value: unknown): unknown => {
    if (typeof own === 'string') {
      const tokens = [...referenceTokensIn(own)];
      return tokens.length > 0 && typeof value === 'string' && tokens.every(isKnown) ? value : own;
    }
    if (own === null || typeof own !== 'object') return own;
    const at = (key: string | number): unknown =>
      value !== null && typeof value === 'object' && Object.hasOwn(value, key)
        ? (value as Record<string | number, unknown>)[key]
        : undefined;
    if (Array.isArray(own)) return own.map((item, i) => walk(item, at(i)));
    return Object.fromEntries(
      Object.entries(own).map(([key, child]) => [key, walk(child, at(key))])
    );
  };
  return walk(recorded, resolved) as Record<string, unknown>;
}
