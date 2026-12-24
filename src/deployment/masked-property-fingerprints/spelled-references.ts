/**
 * A kept input stands in the input fingerprint as its template node, so pointing it at another
 * secret moves only the text hashed here.
 */
import type { ResourceState } from '../../types/state.js';
import { boundSpelledFingerprints, SPELLED_FINGERPRINT_PREFIX } from './core.js';
import { isPlainObject } from './input-walk.js';
import type { SpelledTexts } from './nested-outputs.js';
import { PASSED_TEXT_MARK, VALUE_TEXT_MARK } from './value-text.js';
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

export type ValueTextVerdict =
  'same' | 'unmoved-text' | 'moved' | 'moved-unproven' | 'unrecorded';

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
 * Whether the parent stack now writes what it passes in another way: a changed value then does not
 * show that the secret itself changed.
 */
export async function passedTextRewritten(
  record: unknown,
  key: string,
  fingerprinter: InputFingerprinter | undefined
): Promise<boolean> {
  const recorded = recordedDigests(record, key)?.find((digest) =>
    digest.startsWith(PASSED_TEXT_MARK)
  );
  const now = (await textsOf(key, fingerprinter))?.value?.passed;
  return recorded !== undefined && now !== undefined && recorded !== now;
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
