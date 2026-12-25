/**
 * A kept input stands in the input fingerprint as its template node, so pointing it at another
 * secret moves only the text hashed here.
 */
import type { ResourceState } from '../../types/state.js';
import {
  holdsMaskLeaf,
  valueMentionsDynamicReference,
} from '../secret-redaction/recorded-secrecy.js';
import { boundSpelledFingerprints, SPELLED_FINGERPRINT_PREFIX } from './core.js';
import { isPlainObject } from './input-walk.js';
import type { SpelledTexts } from './nested-outputs.js';
import { PASSED_TEXT_MARK, VALUE_TEXT_MARK, valueTextDigest } from './value-text.js';
import {
  type BindingFingerprinter,
  type InputFingerprinter,
  maskedPropertyInputFingerprintsOf,
} from './records.js';

/** `'unrecorded'`: an older cdkd wrote the record, so nothing tells which secret it was sent with. */
export type SpelledVerdict = 'same' | 'moved' | 'unrecorded';

async function textsOf(
  key: string,
  fingerprinter: InputFingerprinter | undefined
): Promise<SpelledTexts | undefined> {
  const spelled = (fingerprinter as Partial<BindingFingerprinter> | undefined)?.spelled;
  if (fingerprinter === undefined || spelled === undefined) return undefined;
  try {
    const texts = await spelled(key);
    const input = texts === undefined ? undefined : await fingerprinter(key);
    return texts === undefined || input === undefined
      ? undefined
      : { ...texts, entry: `${texts.entry}+${input}` };
  } catch {
    return undefined;
  }
}

export type ValueTextVerdict = 'same' | 'unmoved-text' | 'moved' | 'moved-unproven' | 'unrecorded';

/**
 * Compares what the whole value is written from, whatever the template now spells it as. `'same'`
 * proves the value; `'unmoved-text'` leaves a part, such as a `NoEcho` value, to its own check.
 * `'moved-unproven'`: such a part may still give the value sent before.
 */
export async function valueTextVerdict(
  record: unknown,
  key: string,
  fingerprinter: InputFingerprinter | undefined
): Promise<ValueTextVerdict> {
  const recorded = recordedDigests(record, key)?.find((digest) =>
    digest.startsWith(VALUE_TEXT_MARK)
  );
  if (recorded === undefined) return 'unrecorded';
  const now = (await textsOf(key, fingerprinter))?.value;
  if (now === undefined) return 'unrecorded';
  if (now.digest !== recorded) {
    if (now.undecided) return 'unrecorded';
    return now.closed ? 'moved' : 'moved-unproven';
  }
  return now.closed ? 'same' : 'unmoved-text';
}

/**
 * For a value written from the same text whose MACs differ. `'rewritten'`: the parent stack passes
 * the parts another way, so the MACs alone do not show that a secret changed; `'kept'`: and none did.
 */
export async function passedTextVerdict(
  record: unknown,
  key: string,
  fingerprinter: InputFingerprinter | undefined
): Promise<'moved' | 'rewritten' | 'kept'> {
  const recorded = recordedDigests(record, key)?.find((digest) =>
    digest.startsWith(PASSED_TEXT_MARK)
  );
  const now = (await textsOf(key, fingerprinter))?.value;
  if (recorded === undefined || now?.passed === undefined || recorded === now.passed)
    return 'moved';
  return now.versions ?? 'rewritten';
}

/** Whether the record holds the reference itself, and the value is written from that same text. */
export async function holdsSameReferenceText(
  recorded: unknown,
  key: string,
  fingerprinter: InputFingerprinter | undefined
): Promise<boolean> {
  if (!valueMentionsDynamicReference(recorded) || holdsMaskLeaf(recorded)) return false;
  const now = (await textsOf(key, fingerprinter))?.value;
  return now?.closed === true && now.digest === valueTextDigest({ text: recorded, closed: true });
}

/** Whether the secrets a parent stack passes for the value are the ones it last sent. */
export async function passedVersionsOf(
  key: string,
  fingerprinter: InputFingerprinter | undefined
): Promise<'moved' | 'kept' | undefined> {
  return (await textsOf(key, fingerprinter))?.value?.versions;
}

/** An older cdkd's record: a move of what a nested stack passes on would not be seen. */
export async function lacksValueText(
  record: unknown,
  key: string,
  fingerprinter: InputFingerprinter
): Promise<boolean> {
  return (
    recordedDigests(record, key)?.some((digest) => digest.startsWith(VALUE_TEXT_MARK)) !== true &&
    (await textsOf(key, fingerprinter))?.value !== undefined
  );
}

function recordedDigests(record: unknown, key: string): string[] | undefined {
  return maskedPropertySpelledFingerprintsOf(record)
    .get(key)
    ?.slice(SPELLED_FINGERPRINT_PREFIX.length)
    .split('+')[0]!
    .split(',');
}

export async function maskedSpelledFingerprintsFor(
  keys: readonly string[],
  fingerprinter: InputFingerprinter
): Promise<Record<string, string>> {
  const entries: Array<[string, string]> = [];
  for (const key of keys) {
    const texts = await textsOf(key, fingerprinter);
    if (texts !== undefined) entries.push([key, texts.entry]);
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

function maskedPropertySpelledFingerprintsOf(record: unknown): ReadonlyMap<string, string> {
  const field = (record as { maskedPropertySpelledFingerprints?: unknown } | undefined)
    ?.maskedPropertySpelledFingerprints;
  if (!isPlainObject(field)) return new Map();
  return new Map(
    Object.entries(boundSpelledFingerprints(maskedPropertyInputFingerprintsOf(record), field) ?? {})
  );
}

/** For a key whose text and input fingerprints are already known not to have moved. */
export async function spelledReferencesVerdict(
  record: unknown,
  key: string,
  fingerprinter: InputFingerprinter | undefined
): Promise<SpelledVerdict> {
  const now = await textsOf(key, fingerprinter);
  if (now === undefined) return 'same';
  const sent = recordedDigests(record, key);
  if (sent === undefined) return now.used.length === 0 ? 'same' : 'unrecorded';
  if (now.value?.closed === true && sent.includes(now.value.digest)) return 'same';
  return now.used.every((digest) => sent.includes(digest)) ? 'same' : 'moved';
}

/** Adds the entries an older record lacks, so the next move is seen. Sends nothing. */
export function withSpelledBackfill(
  record: ResourceState,
  entries: Readonly<Record<string, string>>
): ResourceState {
  const spelled = boundSpelledFingerprints(maskedPropertyInputFingerprintsOf(record), {
    ...Object.fromEntries(maskedPropertySpelledFingerprintsOf(record)),
    ...entries,
  });
  return spelled === undefined ? record : { ...record, maskedPropertySpelledFingerprints: spelled };
}
