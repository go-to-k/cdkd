/**
 * A kept input stands in the input fingerprint as its template node, so pointing it at another
 * secret moves only the text hashed here.
 */
import type { ResourceState } from '../../types/state.js';
import { safeMsg } from '../../utils/display-safe.js';
import { mentionsMask } from '../secret-redaction/recorded-secrecy.js';
import {
  boundSpelledFingerprints,
  SPELLED_FINGERPRINT_PREFIX,
  splitInputFingerprint,
  TEXT_HALF_SEPARATOR,
} from './core.js';
import { isPlainObject } from './input-walk.js';
import { isUnnamed, outputKeyOf, type SpelledTexts } from './nested-outputs.js';
import {
  type BindingFingerprinter,
  type InputFingerprinter,
  maskedPropertyInputFingerprintsOf,
} from './records.js';

/** `'unrecorded'`: an older cdkd wrote the record, so nothing tells which secret it was sent with. */
export type SpelledVerdict = 'same' | 'moved' | 'unrecorded';

const digestsOf = (entry: string | undefined): string[] =>
  entry?.slice(SPELLED_FINGERPRINT_PREFIX.length).split('+')[0]!.split(',') ?? [];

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

export function maskedPropertySpelledFingerprintsOf(record: unknown): ReadonlyMap<string, string> {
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
  if (now === undefined || digestsOf(now.entry).every(isUnnamed)) return 'same';
  const recorded = maskedPropertySpelledFingerprintsOf(record).get(key);
  const sent = digestsOf(recorded).filter((digest) => digest !== REVERTED);
  if (sent.length === 0) {
    return now.used.some(({ changed }) => changed) ? 'moved' : 'unrecorded';
  }
  const moved = now.used.some(({ digest, unnamed, output, changed }) => {
    if (sent.includes(digest)) return false;
    // An entry of an earlier cdkd has no digest for a nested stack's output.
    const told =
      output === undefined ? !sent.includes(unnamed) : sent.some((d) => d.startsWith(output));
    return told || changed;
  });
  if (moved) return 'moved';
  return now.used.every(
    ({ digest, unnamed, output }) =>
      sent.includes(digest) || (output === undefined && sent.includes(unnamed))
  )
    ? 'same'
    : 'unrecorded';
}

/**
 * Whether two records were sent other reference texts. A text only one of them names proves
 * nothing; one neither names leaves the others comparable.
 */
export function spelledReferencesDiffer(a: unknown, b: unknown, key: string): boolean {
  const [one, other] = [a, b].map((record) => maskedPropertySpelledFingerprintsOf(record).get(key));
  if (one === undefined || other === undefined) return false;
  // A resumed rollback that counted the mark would replay it every time.
  const [mine, theirs] = [one, other].map((entry) =>
    digestsOf(entry).filter((digest) => digest !== REVERTED)
  ) as [string[], string[]];
  // An entry of an earlier cdkd has no digest for a nested stack's output.
  const outputMoved = mine.some((digest) => {
    const output = outputKeyOf(digest);
    if (output === undefined || theirs.includes(digest)) return false;
    return theirs.some((their) => their.startsWith(output));
  });
  const texts = (digests: string[], unnamed: boolean): string =>
    [
      ...new Set(
        digests.filter(
          (digest) => outputKeyOf(digest) === undefined && isUnnamed(digest) === unnamed
        )
      ),
    ]
      .sort()
      .join(',');
  return (
    outputMoved ||
    (texts(mine, true) === texts(theirs, true) && texts(mine, false) !== texts(theirs, false))
  );
}

/** Stands in an entry whose property a rollback left at the value of the deploy it took back. */
const REVERTED = 'reverted';

/**
 * `restored` for a resource whose rollback could not put back a property held as `***`: the next
 * deploy sends it where a nested stack gives its value again. `sent` is what the update taken back
 * was sent, by property; without it any such property may have moved. `sentInputs`, for a nested
 * stack: the parent's row shows nothing of a property that names no reference.
 */
export function withRevertedOutputs(
  restored: ResourceState,
  sent: ReadonlyMap<string, string> | undefined,
  sentInputs?: ReadonlyMap<string, string>
): ResourceState {
  const before = maskedPropertySpelledFingerprintsOf(restored);
  const inputs = maskedPropertyInputFingerprintsOf(restored);
  const entries = Object.entries(restored.properties ?? {}).flatMap(([key, value]) => {
    const input = inputs.get(key);
    if (!mentionsMask(value) || input === undefined) return [];
    const inputMoved =
      !before.has(key) && sentInputs !== undefined && sentInputs.get(key) !== input;
    if (sent !== undefined && sent.get(key) === before.get(key) && !inputMoved) return [];
    const digests = [...new Set([...digestsOf(before.get(key)), REVERTED])].join(',');
    return [
      [key, `${SPELLED_FINGERPRINT_PREFIX}${digests}${TEXT_HALF_SEPARATOR}${input}`] as const,
    ];
  });
  return entries.length === 0
    ? restored
    : withSpelledBackfill(restored, Object.fromEntries(entries));
}

/** `record` with `key` no longer marked: nothing can send it, so no later deploy tries again. */
export function withoutRevertedMark(record: ResourceState, key: string): ResourceState {
  const { maskedPropertySpelledFingerprints: _all, ...rest } = record;
  const entries = [...maskedPropertySpelledFingerprintsOf(record)].flatMap(([name, entry]) => {
    if (name !== key) return [[name, entry] as const];
    const digests = digestsOf(entry).filter((digest) => digest !== REVERTED && digest !== '');
    const input = maskedPropertyInputFingerprintsOf(record).get(key);
    return digests.length === 0 || input === undefined
      ? []
      : [
          [
            name,
            `${SPELLED_FINGERPRINT_PREFIX}${digests.join(',')}${TEXT_HALF_SEPARATOR}${input}`,
          ] as const,
        ];
  });
  return entries.length === 0
    ? rest
    : { ...rest, maskedPropertySpelledFingerprints: Object.fromEntries(entries) };
}

/** The properties that AWS can still hold as the deploy sent them that a rollback took back. */
export const revertedPropertiesOf = (record: unknown): string[] =>
  [...maskedPropertySpelledFingerprintsOf(record)].flatMap(([key, entry]) =>
    digestsOf(entry).includes(REVERTED) ? [key] : []
  );

/** Whether the record names every reference the property reads now, and no other input moved. */
export function provesSameReferences(
  record: unknown,
  key: string,
  entry: string | undefined
): boolean {
  if (entry === undefined || digestsOf(entry).some(isUnnamed)) return false;
  return maskedPropertySpelledFingerprintsOf(record).get(key) === entry;
}

/** The properties recorded with the text of a nested stack's output. */
export const nestedOutputReadersOf = (record: unknown): string[] =>
  [...maskedPropertySpelledFingerprintsOf(record)].flatMap(([key, entry]) =>
    digestsOf(entry).some((digest) => outputKeyOf(digest) !== undefined) ? [key] : []
  );

/** Reads nothing for a record that this version did not write. */
export async function readsOtherInputs(
  record: unknown,
  key: string,
  fingerprinter: InputFingerprinter
): Promise<boolean> {
  if (!maskedPropertySpelledFingerprintsOf(record).has(key)) return false;
  if ((await spelledReferencesVerdict(record, key, fingerprinter)) === 'moved') return true;
  const now = await fingerprinter(key).catch(() => undefined);
  const before = maskedPropertyInputFingerprintsOf(record).get(key)!;
  return (
    now !== undefined && splitInputFingerprint(now).input !== splitInputFingerprint(before).input
  );
}

/** `updated`: the resource is sent in this deploy, with the property as it is now. */
export function unrecordedReferencesNote(logicalId: string, key: string, updated: boolean): string {
  return (
    safeMsg`${logicalId}: ${key} is recorded masked by a cdkd version that did not record which secret its inputs refer to, so it cannot be proven unchanged and is ` +
    (updated
      ? 'not shown as a change. If a parameter, a mapping entry or an import it reads was pointed at another secret, or an output of a nested stack it reads changed, since the last deploy, the update planned for this resource sends that change too.'
      : "treated as unchanged. If a parameter, a mapping entry or an import it reads was pointed at another secret, or an output of a nested stack it reads changed, since the last deploy, that change is not sent: edit the property's expression in the template to send it. A deploy records the references, and changes made after that deploy are sent.")
  );
}

/**
 * Adds the entries an older record lacks, so the next move is seen. Sends nothing, so a property
 * that a rollback marked stays marked.
 */
export function withSpelledBackfill(
  record: ResourceState,
  entries: Readonly<Record<string, string>>
): ResourceState {
  const marked = new Set(revertedPropertiesOf(record));
  const spelled = boundSpelledFingerprints(maskedPropertyInputFingerprintsOf(record), {
    ...Object.fromEntries(maskedPropertySpelledFingerprintsOf(record)),
    ...Object.fromEntries(Object.entries(entries).filter(([key]) => !marked.has(key))),
  });
  return spelled === undefined ? record : { ...record, maskedPropertySpelledFingerprints: spelled };
}
