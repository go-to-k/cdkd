import type { ResourceState } from '../../../types/state.js';
import {
  maskedPropertyFingerprintsOf,
  maskedPropertyInputFingerprintsOf,
  splitReferenceFingerprint,
} from '../../masked-property-fingerprints/records.js';
import { maskedPropertyReferenceFingerprintsOf } from '../../masked-property-fingerprints/public-references.js';
import { spelledReferencesDiffer } from '../../masked-property-fingerprints/spelled-references.js';
import { noEchoValueMacsOf, parseNoEchoMac, passedSecretMacsOf } from '../../noecho-value-macs.js';
import { mentionsMask } from '../../secret-redaction/recorded-secrecy.js';

type Evidence = Pick<
  ResourceState,
  | 'properties'
  | 'maskedPropertyFingerprints'
  | 'maskedPropertyInputFingerprints'
  | 'maskedPropertyReferenceFingerprints'
  | 'maskedPropertySpelledFingerprints'
  | 'noEchoValueMacs'
>;

const EVIDENCE: ReadonlyArray<(record: Evidence, key: string) => string | undefined> = [
  (record, key) => maskedPropertyFingerprintsOf(record).get(key),
  (record, key) => maskedPropertyInputFingerprintsOf(record).get(key),
  (record, key) =>
    splitReferenceFingerprint(maskedPropertyReferenceFingerprintsOf(record).get(key) ?? '')?.digest,
];

const MACS: ReadonlyArray<
  (record: Evidence, key: string) => ReadonlyMap<string, string> | undefined
> = [
  (record, key) => noEchoValueMacsOf(record).get(key),
  (record, key) => passedSecretMacsOf(record).get(key)?.macs,
];

/**
 * Whether two records whose properties compare equal were sent different values under a mask.
 * Evidence only one record holds proves nothing: a finished revert drops the MACs, and counting
 * that as a move would replay it on every resume.
 */
export function maskedValueMoved(current: Evidence, previous: Evidence): boolean {
  return maskedKeysMoved(current, previous).length > 0;
}

/** The properties {@link maskedValueMoved} is true for. */
export function maskedKeysMoved(current: Evidence, previous: Evidence): string[] {
  return Object.entries(current.properties ?? {})
    .filter(
      ([key, value]) =>
        mentionsMask(value) &&
        (EVIDENCE.some((of) => bothDiffer(of(current, key), of(previous, key))) ||
          spelledReferencesDiffer(current, previous, key) ||
          MACS.some((of) => {
            const before = of(previous, key);
            return [...(of(current, key) ?? [])].some(([parameter, mac]) =>
              macsDiffer(mac, before?.get(parameter))
            );
          }))
    )
    .map(([key]) => key);
}

function bothDiffer(now: string | undefined, before: string | undefined): boolean {
  return now !== undefined && before !== undefined && now !== before;
}

/** MACs of two keys differ for one value, so they prove nothing. */
function macsDiffer(now: string, before: string | undefined): boolean {
  const [a, b] = [parseNoEchoMac(now), parseNoEchoMac(before)];
  return a !== undefined && b !== undefined && a.keyArn === b.keyArn && !a.mac.equals(b.mac);
}
