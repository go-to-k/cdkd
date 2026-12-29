import type { ResourceState } from '../../../types/state.js';
import {
  maskedPropertyFingerprintsOf,
  maskedPropertyInputFingerprintsOf,
} from '../../masked-property-fingerprints/records.js';
import { noEchoValueMacsOf, parseNoEchoMac } from '../../noecho-value-macs.js';
import { mentionsMask } from '../../secret-redaction/recorded-secrecy.js';

type Evidence = Pick<
  ResourceState,
  | 'properties'
  | 'maskedPropertyFingerprints'
  | 'maskedPropertyInputFingerprints'
  | 'noEchoValueMacs'
>;

/**
 * Whether two records whose properties compare equal were sent different values under a mask.
 * Evidence only one record holds proves nothing: a finished revert drops the MACs, and counting
 * that as a move would replay it on every resume.
 */
export function maskedValueMoved(current: Evidence, previous: Evidence): boolean {
  const masked = Object.entries(current.properties ?? {}).flatMap(([key, value]) =>
    mentionsMask(value) ? [key] : []
  );
  if (masked.length === 0) return false;
  const texts = [maskedPropertyFingerprintsOf(current), maskedPropertyFingerprintsOf(previous)];
  const inputs = [
    maskedPropertyInputFingerprintsOf(current),
    maskedPropertyInputFingerprintsOf(previous),
  ];
  const [macsNow, macsBefore] = [noEchoValueMacsOf(current), noEchoValueMacsOf(previous)];
  return masked.some(
    (key) =>
      [texts, inputs].some(([now, before]) => bothDiffer(now!.get(key), before!.get(key))) ||
      [...(macsNow.get(key) ?? [])].some(([parameter, mac]) =>
        macsDiffer(mac, macsBefore.get(key)?.get(parameter))
      )
  );
}

function bothDiffer(now: string | undefined, before: string | undefined): boolean {
  return now !== undefined && before !== undefined && now !== before;
}

/** MACs of two keys differ for one value, so they prove nothing. */
function macsDiffer(now: string, before: string | undefined): boolean {
  const [a, b] = [parseNoEchoMac(now), parseNoEchoMac(before)];
  return a !== undefined && b !== undefined && a.keyArn === b.keyArn && !a.mac.equals(b.mac);
}
