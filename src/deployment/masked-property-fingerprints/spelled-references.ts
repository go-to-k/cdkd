/**
 * A kept input stands in the input fingerprint as its template node, so pointing it at another
 * secret moves only the text hashed here.
 */
import type { ResourceState } from '../../types/state.js';
import { safeMsg } from '../../utils/display-safe.js';
import { boundSpelledFingerprints, SPELLED_FINGERPRINT_PREFIX } from './core.js';
import { isPlainObject } from './input-walk.js';
import type { SpelledTexts } from './nested-outputs.js';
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
  const recorded = maskedPropertySpelledFingerprintsOf(record).get(key);
  if (recorded === undefined) return 'unrecorded';
  const sent = recorded.slice(SPELLED_FINGERPRINT_PREFIX.length).split('+')[0]!.split(',');
  return now.used.every((digest) => sent.includes(digest)) ? 'same' : 'moved';
}

/** Reads nothing for a record that does not say which references were sent. */
export async function readsOtherReference(
  record: unknown,
  key: string,
  fingerprinter: InputFingerprinter
): Promise<boolean> {
  return (
    maskedPropertySpelledFingerprintsOf(record).has(key) &&
    (await spelledReferencesVerdict(record, key, fingerprinter)) === 'moved'
  );
}

/** `updated`: the resource is sent in this deploy, with the property as it is now. */
export function unrecordedReferencesNote(logicalId: string, key: string, updated: boolean): string {
  return (
    safeMsg`${logicalId}: ${key} is recorded masked by a cdkd version that did not record which secret its inputs refer to, so it cannot be proven unchanged and is ` +
    (updated
      ? 'not shown as a change. If a parameter, a mapping entry or an import it reads was pointed at another secret since the last deploy, the update planned for this resource sends that change too.'
      : "treated as unchanged. If a parameter, a mapping entry or an import it reads was pointed at another secret since the last deploy, that change is not sent: edit the property's expression in the template to send it. A deploy records the references, and changes made after that deploy are sent.")
  );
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
