import type { PropertyChange, ResourceState } from '../../../types/state.js';
import { keyOrderFreeJson } from '../../deploy-value-equality.js';
import { isPlainTemplateDiffRow } from '../../../analyzer/replacement-certainty.js';
import {
  maskedPropertyFingerprint,
  maskedPropertyFingerprintsOf,
  withRebaselinedFingerprints,
} from '../../masked-property-fingerprints.js';
import { templateCarriesNeedle } from '../../masked-property-fingerprints/core.js';
import { holdsSplit } from '../../masked-property-fingerprints/split-reads.js';
import { dynamicReferenceTokens, type RecordedSecretValues } from '../../secret-redaction.js';
import { resolvedPlaintextOf } from '../../secret-redaction/pairs.js';
import { tokenVersionMoved } from './legacy-spelling.js';
import { valueMentionsDynamicReference } from '../../secret-redaction/recorded-secrecy.js';

/**
 * Takes the stored form for each recorded reference whose value is what the template's piece
 * resolves to now: the secret has no delimiter to cut at, so AWS already holds the piece.
 */
function settled(
  recorded: unknown,
  resolved: unknown,
  stored: unknown,
  plaintextOf: (token: string) => string | undefined
): unknown {
  if (typeof recorded === 'string') {
    if (typeof resolved !== 'string' || recorded === stored) return recorded;
    let text = recorded;
    for (const token of new Set(dynamicReferenceTokens(recorded))) {
      const plaintext = plaintextOf(token);
      if (plaintext === undefined) return recorded;
      text = text.split(token).join(plaintext);
    }
    return text !== recorded && text === resolved ? stored : recorded;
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
          plaintextOf
        )
      : value;
  if (Array.isArray(recorded)) {
    if (!Array.isArray(resolved) || recorded.length !== resolved.length) return recorded;
    const items = recorded.map((item, i) => next(String(i), item));
    return items.some((item, i) => item !== recorded[i]) ? items : recorded;
  }
  const entries = Object.entries(recorded).map(([key, value]) => [key, next(key, value)] as const);
  return entries.some(([key, value]) => value !== (recorded as Record<string, unknown>)[key])
    ? Object.fromEntries(entries)
    : recorded;
}

/**
 * Settles the pieces the plan could not read, with the values this deploy resolved, and records the
 * template text so that later plans need no such row. Mutates the record in place: the journal's
 * previousState is a shallow copy of it. Returns the properties it judged.
 */
export function settleSplitPieces(args: {
  record: ResourceState;
  bags: ReadonlySet<Record<string, unknown>>;
  templateProps: Record<string, unknown>;
  resolvedProps: Record<string, unknown>;
  desired: Record<string, unknown>;
  secrets: RecordedSecretValues;
  inherited: RecordedSecretValues | undefined;
  noEchoValues: RecordedSecretValues | undefined;
  inputFingerprints: Readonly<Record<string, string>> | undefined;
}): ReadonlySet<string> {
  const { record, templateProps, resolvedProps, desired, inherited } = args;
  const judged = new Set<string>();
  const proven: string[] = [];
  const plaintextOf = (token: string): string | undefined =>
    resolvedPlaintextOf(args.secrets, token) ??
    (inherited === undefined ? undefined : resolvedPlaintextOf(inherited, token));
  // After a rotation AWS holds another value than today's, so a template known to have changed is
  // sent. Without its recorded text the split may be old, which must not replace anything.
  const unmovedPlaintextOf = (token: string): string | undefined =>
    tokenVersionMoved(record, [token], args.secrets) ? undefined : plaintextOf(token);
  const recordedText = maskedPropertyFingerprintsOf(record);
  for (const key of Object.keys(resolvedProps)) {
    if (!Object.hasOwn(templateProps, key) || !holdsSplit(templateProps[key])) continue;
    if (!valueMentionsDynamicReference(record.properties?.[key])) continue;
    judged.add(key);
    const read = recordedText.has(key) ? unmovedPlaintextOf : plaintextOf;
    for (const bag of args.bags) {
      if (Object.hasOwn(bag, key)) {
        bag[key] = settled(bag[key], resolvedProps[key], desired[key], read);
      }
    }
    if (
      keyOrderFreeJson(record.properties[key]) === keyOrderFreeJson(desired[key]) &&
      ![args.secrets, args.noEchoValues].some(
        (corpus) => corpus !== undefined && templateCarriesNeedle(templateProps[key], corpus)
      )
    ) {
      proven.push(key);
    }
  }
  if (proven.length > 0) {
    const inputs = Object.entries(args.inputFingerprints ?? {});
    Object.assign(
      record,
      withRebaselinedFingerprints(
        {
          ...record,
          maskedPropertyFingerprints: {
            ...record.maskedPropertyFingerprints,
            ...Object.fromEntries(
              proven.map((key) => [key, maskedPropertyFingerprint(templateProps[key])])
            ),
          },
        },
        Object.fromEntries(inputs.filter(([key]) => proven.includes(key)))
      )
    );
  }
  return judged;
}

/** Drops the plan's rows for judged properties whose resolved value AWS already holds. */
export function rowsAfterSettling(
  rows: readonly PropertyChange[],
  judged: ReadonlySet<string>,
  moved: (key: string) => boolean
): PropertyChange[] {
  return rows.filter((pc) => !judged.has(pc.path) || !isPlainTemplateDiffRow(pc) || moved(pc.path));
}
