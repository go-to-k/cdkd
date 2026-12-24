import type { ResourceState } from '../../../types/state.js';
import {
  maskedPropertyFingerprint,
  maskedPropertyFingerprintsOf,
  maskedPropertyInputFingerprintsOf,
  withRebaselinedFingerprints,
} from '../../masked-property-fingerprints.js';
import { holdsSplit } from '../../masked-property-fingerprints/split-reads.js';
import { dynamicReferenceTokens, type RecordedSecretValues } from '../../secret-redaction.js';
import { resolvedPlaintextOf } from '../../secret-redaction/pairs.js';
import { tokenVersionMoved } from './legacy-spelling.js';
import {
  holdsMaskLeaf,
  valueMentionsDynamicReference,
} from '../../secret-redaction/recorded-secrecy.js';

/** What a recorded reference stood for when it was sent, as far as this deploy can tell. */
interface RecordedValue {
  plaintextOf: (token: string) => string | undefined;
  /** The secret has another version now. */
  rotated: (token: string) => boolean;
  /** Whether the record was written from today's template and inputs; undefined when unknown. */
  sameTemplate: boolean | undefined;
}

/**
 * Takes the stored form for each recorded reference whose value is what the template's piece
 * resolves to now: the secret has no delimiter to cut at, so AWS already holds the piece.
 */
function settled(
  recorded: unknown,
  resolved: unknown,
  stored: unknown,
  was: RecordedValue
): unknown {
  if (typeof recorded === 'string') {
    if (typeof resolved !== 'string' || recorded === stored) return recorded;
    const tokens = [...new Set(dynamicReferenceTokens(recorded))];
    if (tokens.length === 0) return recorded;
    // After a rotation AWS holds another value than today's: a changed template is sent, an
    // unchanged one is not, as for any rotation. Unknown is judged by the text around the secret.
    if (was.sameTemplate !== undefined && tokens.some(was.rotated)) {
      return was.sameTemplate ? stored : recorded;
    }
    let text = recorded;
    for (const token of tokens) {
      const plaintext = was.plaintextOf(token);
      if (plaintext === undefined) return recorded;
      text = text.split(token).join(plaintext);
    }
    return text === resolved ? stored : recorded;
  }
  if (recorded === null || typeof recorded !== 'object') return recorded;
  if (resolved === null || typeof resolved !== 'object') return recorded;
  if (stored === null || typeof stored !== 'object') return recorded;
  const next = (key: string, value: unknown): unknown =>
    Object.hasOwn(resolved, key) && Object.hasOwn(stored, key)
      ? settled(
          value,
          (resolved as Record<string, unknown>)[key],
          (stored as Record<string, unknown>)[key],
          was
        )
      : value;
  if (Array.isArray(recorded)) {
    if (!Array.isArray(resolved) || recorded.length !== resolved.length) return recorded;
    return recorded.map((item, i) => next(String(i), item));
  }
  return Object.fromEntries(
    Object.entries(recorded).map(([key, value]) => [key, next(key, value)])
  );
}

export interface SettledPieces {
  /**
   * The recorded properties to compare with, also passed to the provider as the previous ones.
   * Never store nor journal them.
   */
  compared: Record<string, unknown>;
  /** Properties that hold a split over a recorded reference. */
  judged: ReadonlySet<string>;
  /** Those of them where every equal secret was proven equal by its value. */
  proven: ReadonlySet<string>;
}

/** Settles the pieces the plan could not read, with the values this deploy resolved. */
export async function settleSplitPieces(args: {
  record: ResourceState;
  recorded: Record<string, unknown>;
  templateProps: Record<string, unknown>;
  resolvedProps: Record<string, unknown>;
  desired: Record<string, unknown>;
  secrets: RecordedSecretValues;
  inherited: RecordedSecretValues | undefined;
  inputFingerprints: Readonly<Record<string, string>> | undefined;
  /** Whether the inputs a property reads are all hashed by value. */
  hashedByValue: ((key: string) => Promise<boolean>) | undefined;
}): Promise<SettledPieces> {
  const { record, recorded, templateProps, resolvedProps, desired, inherited } = args;
  const judged = new Set<string>();
  const proven = new Set<string>();
  const compared = { ...recorded };
  const text = maskedPropertyFingerprintsOf(record);
  const inputs = maskedPropertyInputFingerprintsOf(record);
  const sameTemplate = async (key: string): Promise<boolean | undefined> => {
    if (!text.has(key)) return undefined;
    if (text.get(key) !== maskedPropertyFingerprint(templateProps[key])) return false;
    const was = inputs.get(key);
    const now = args.inputFingerprints?.[key];
    if (was === undefined || now === undefined) return undefined;
    if (was !== now) return false;
    // A parameter that carries a secret is hashed by name: equal hashes hide what the parent moved.
    return (await args.hashedByValue?.(key)) === true ? true : undefined;
  };
  for (const key of Object.keys(resolvedProps)) {
    if (!Object.hasOwn(templateProps, key) || !holdsSplit(templateProps[key])) continue;
    if (!Object.hasOwn(recorded, key)) continue;
    if (!valueMentionsDynamicReference(record.properties?.[key])) continue;
    judged.add(key);
    // Two masks prove nothing about each other.
    if (!holdsMaskLeaf(record.properties?.[key])) proven.add(key);
    compared[key] = settled(recorded[key], resolvedProps[key], desired[key], {
      plaintextOf: (token) =>
        resolvedPlaintextOf(args.secrets, token) ??
        (inherited === undefined ? undefined : resolvedPlaintextOf(inherited, token)),
      rotated: (token) => tokenVersionMoved(record, [token], args.secrets),
      sameTemplate: await sameTemplate(key),
    });
  }
  return { compared, judged, proven };
}

/**
 * Records today's template text for properties whose recorded values this deploy found equal and
 * did not send, so that the next plan knows the split.
 */
export function withSplitTextRecorded(
  record: ResourceState,
  keys: ReadonlySet<string>,
  templateProps: Record<string, unknown>,
  inputFingerprints: Readonly<Record<string, string>> | undefined
): ResourceState {
  const text = maskedPropertyFingerprintsOf(record);
  const field = record.maskedPropertyFingerprints ?? {};
  const added = [...keys]
    // An entry that is no fingerprint was refused, and stays so.
    .filter((key) => text.has(key) || !Object.hasOwn(field, key))
    .map((key) => [key, maskedPropertyFingerprint(templateProps[key])] as const);
  if (added.length === 0) return record;
  const inputs = added.flatMap(([key]) => {
    const input = inputFingerprints?.[key];
    return input === undefined ? [] : [[key, input] as const];
  });
  return withRebaselinedFingerprints(
    {
      ...record,
      maskedPropertyFingerprints: Object.fromEntries([...Object.entries(field), ...added]),
    },
    Object.fromEntries(inputs)
  );
}
