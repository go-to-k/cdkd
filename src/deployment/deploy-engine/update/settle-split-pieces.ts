import type { PropertyChange, ResourceState } from '../../../types/state.js';
import {
  maskedPropertyFingerprint,
  maskedPropertyFingerprintsOf,
  maskedPropertyInputFingerprintsOf,
  withRebaselinedFingerprints,
} from '../../masked-property-fingerprints.js';
import { holdsSplit } from '../../masked-property-fingerprints/split-reads.js';
import { dynamicReferenceTokens, type RecordedSecretValues } from '../../secret-redaction.js';
import { resolvedPlaintextOf } from '../../secret-redaction/pairs.js';
import { plaintextSent } from '../../secret-redaction/masked-sources/records.js';
import { tokensIn, tokenVersionKept, tokenVersionMoved } from './legacy-spelling.js';
import {
  holdsMaskLeaf,
  valueMentionsDynamicReference,
} from '../../secret-redaction/recorded-secrecy.js';

/** What a recorded reference stood for when it was sent, as far as this deploy can tell. */
interface RecordedValue {
  plaintextOf: (token: string) => string | undefined;
  /** The secret has another version now, or that cannot be told. */
  maybeRotated: (token: string) => boolean;
  /** Whether the template and its inputs are as recorded; undefined when that is unknown. */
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
    // unchanged one is not, as for any rotation.
    if (was.sameTemplate !== undefined && tokens.some(was.maybeRotated)) {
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
  /** Those of them whose template moved while AWS may hold an older value: sent though equal. */
  stale: ReadonlySet<string>;
}

/** Settles the pieces the plan could not read, with the values this deploy resolved. */
export function settleSplitPieces(args: {
  record: ResourceState;
  recorded: Record<string, unknown>;
  templateProps: Record<string, unknown>;
  resolvedProps: Record<string, unknown>;
  desired: Record<string, unknown>;
  secrets: RecordedSecretValues;
  inherited: RecordedSecretValues | undefined;
  inputFingerprints: Readonly<Record<string, string>> | undefined;
  planned: readonly PropertyChange[];
}): SettledPieces {
  const { record, recorded, templateProps, resolvedProps, desired, inherited } = args;
  const judged = new Set<string>();
  const proven = new Set<string>();
  const stale = new Set<string>();
  const compared = { ...recorded };
  const text = maskedPropertyFingerprintsOf(record);
  const inputs = maskedPropertyInputFingerprintsOf(record);
  const sameTemplate = (key: string): boolean | undefined => {
    const rows = args.planned.filter((row) => row.path === key);
    if (!text.has(key)) {
      // The row may only ask what the split reads, so it proves no move by itself.
      const moved = tokenVersionMoved(record, tokensIn(record.properties?.[key]), args.secrets);
      return moved && rows.some((row) => row.unreadPiece !== true) ? false : undefined;
    }
    if (text.get(key) !== maskedPropertyFingerprint(templateProps[key])) return false;
    const was = inputs.get(key);
    const now = args.inputFingerprints?.[key];
    if (was !== undefined && now !== undefined && was !== now) return false;
    // A parameter that carries a secret is hashed by name: only the plan shows that the parent
    // moved the text around it.
    return rows.length === 0;
  };
  const maybeRotated = (token: string): boolean => !tokenVersionKept(record, token, args.secrets);
  for (const key of Object.keys(resolvedProps)) {
    if (!Object.hasOwn(templateProps, key) || !holdsSplit(templateProps[key])) continue;
    if (!Object.hasOwn(recorded, key)) continue;
    if (!valueMentionsDynamicReference(record.properties?.[key])) continue;
    judged.add(key);
    const recordedText = text.get(key);
    if (
      recordedText !== undefined &&
      recordedText !== maskedPropertyFingerprint(templateProps[key]) &&
      args.planned.some((row) => row.path === key) &&
      tokensIn(record.properties?.[key]).some(maybeRotated)
    ) {
      stale.add(key);
    }
    // Two masks prove nothing about each other.
    if (!holdsMaskLeaf(record.properties?.[key])) proven.add(key);
    compared[key] = settled(recorded[key], resolvedProps[key], desired[key], {
      // The producer still holds the version sent, which a rotation leaves behind.
      plaintextOf: (token) =>
        plaintextSent(record, token) ??
        resolvedPlaintextOf(args.secrets, token) ??
        (inherited === undefined ? undefined : resolvedPlaintextOf(inherited, token)),
      maybeRotated,
      sameTemplate: sameTemplate(key),
    });
  }
  return { compared, judged, proven, stale };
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
