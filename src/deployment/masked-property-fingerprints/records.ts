import { holdsMaskLeaf } from '../secret-redaction/recorded-secrecy.js';
import { derivedSecretTextOf } from '../secret-redaction/consumed-references.js';
import { derivedSecretCoordinatesOf } from '../secret-redaction/derived-secret-leaves.js';
import {
  MIN_NEEDLE_LENGTH,
  containsCarriedSubFloorText,
  printingCorpusOf,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import { secretResendOf } from '../secret-resends.js';
import { passedTextVerdict, valueTextVerdict } from './spelled-references.js';
import { holdsSplit, recordsReferenceUnmasked } from './split-reads.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import {
  boundSpelledFingerprints,
  canonicalJson,
  FINGERPRINT_PREFIX,
  INPUT_FINGERPRINT_PREFIX,
  maskedPropertyFingerprint,
  REFERENCE_FINGERPRINT_PREFIX,
  REFUSED_FINGERPRINT,
  isUnprovenInputFingerprint,
  splitInputFingerprint,
  templateCarriesNeedle,
} from './core.js';
import { isPlainObject, type MaskedInputSources, type RepeatedProperty } from './input-walk.js';
import {
  everyOtherInputConcrete,
  everyOtherInputProven,
  maskedInputWalk,
  type SpelledTexts,
} from './nested-outputs.js';

export type InputFingerprinter = (key: string) => Promise<string | undefined>;

export type BindingFingerprinter = InputFingerprinter & {
  binding(key: string): Promise<string | undefined>;
  /** The fingerprint an older cdkd stamped, where today's takes in more. */
  legacy(key: string): Promise<string | undefined>;
  /** The producer properties `legacy` does not cover. */
  repeats(key: string): Promise<readonly RepeatedProperty[]>;
  form(key: string): Promise<unknown>;
  /** `textsCompared`: the caller knows the reference texts the property reads did not move. */
  concrete(key: string, textsCompared?: boolean): Promise<boolean>;
  /** Digests of the reference texts the property's kept inputs stood for. */
  spelled(key: string): Promise<SpelledTexts | undefined>;
  passedSecretBinding(
    key: string
  ): Promise<{ parameters: readonly string[]; fingerprint: string | undefined } | undefined>;
  passedSecretVerdict(key: string, record: unknown): Promise<PassedSecretVerdict>;
  passedSecretMember(
    key: string
  ): Promise<{ fingerprint: string; macs: Record<string, string> } | undefined>;
};

/**
 * `'none'` is a move only where the hashed inputs differ; an unverified verdict never is by
 * itself, or a stateful create-only key is refused on every deploy. A key a failed update sent is
 * `'changed'` whatever the MACs say.
 */
export type PassedSecretVerdict = 'n/a' | 'confirmed' | 'changed' | 'none' | UnverifiedPassedSecret;

/** `'text'`: the record's MAC is of the reference's text, which names the same reference. */
export type UnverifiedPassedSecret = 'text' | 'absent' | 'unavailable' | 'unusable';

/**
 * `'unproven'`: an older cdkd's stamp does not tell whether the producer moved. `'rewritten'`: the
 * parent stack writes the same text another way, and its record tells no secret version.
 */
export type UnverifiedValue = UnverifiedPassedSecret | 'none' | 'unproven' | 'rewritten';

export function isUnverifiedPassedSecret(
  verdict: PassedSecretVerdict
): verdict is UnverifiedPassedSecret {
  return (
    verdict === 'text' ||
    verdict === 'absent' ||
    verdict === 'unavailable' ||
    verdict === 'unusable'
  );
}

function propertyOf(
  template: CloudFormationTemplate,
  { logicalId, property }: RepeatedProperty
): unknown {
  return template.Resources?.[logicalId]?.Properties?.[property];
}

export function inputFingerprinter(
  templateProps: Record<string, unknown>,
  sources: MaskedInputSources,
  coveredFor?: (key: string) => ReadonlySet<string> | undefined
): BindingFingerprinter {
  type Walked = ReturnType<typeof maskedInputWalk>;
  const memo = new Map<string, Walked>();
  const walk = (key: string) => {
    let pending = memo.get(key);
    if (pending === undefined) {
      pending = Object.hasOwn(templateProps, key)
        ? maskedInputWalk(templateProps[key], sources, coveredFor?.(key)).catch(() => undefined)
        : Promise.resolve(undefined);
      memo.set(key, pending);
    }
    return pending;
  };
  // Separate walk and memo: a proof over the NoEcho cover must never count a passed-secret
  // parameter as covered.
  const passedMemo = new Map<
    string,
    Promise<{ parameters: readonly string[]; fingerprint: string | undefined } | undefined>
  >();
  const passedSecretBinding = (key: string) => {
    let pending = passedMemo.get(key);
    if (pending === undefined) {
      const passed = sources.passedSecretMacs;
      pending =
        passed === undefined || !Object.hasOwn(templateProps, key)
          ? Promise.resolve(undefined)
          : walk(key).then(async (walked) => {
              const read = [
                templateProps[key],
                ...(walked?.repeats ?? []).map((repeat) => propertyOf(sources.template, repeat)),
              ];
              const parameters = [...new Set(read.flatMap((value) => passed.readBy(value)))].sort();
              if (parameters.length === 0) return undefined;
              const proven = await everyOtherInputProven(
                templateProps[key],
                sources,
                new Set(parameters)
              );
              return { parameters, fingerprint: proven ? walked?.fingerprint : undefined };
            });
      passedMemo.set(key, pending);
    }
    return pending;
  };
  const fingerprinter = async (key: string) => (await walk(key))?.fingerprint;
  return Object.assign(fingerprinter, {
    form: async (key: string) => (await walk(key))?.form,
    legacy: async (key: string) => (await walk(key))?.legacy,
    repeats: async (key: string) => (await walk(key))?.repeats ?? [],
    spelled: async (key: string) => (await walk(key))?.spelled,
    binding: async (key: string) => {
      const walked = await walk(key);
      return walked?.proven === true ? walked.fingerprint : undefined;
    },
    concrete: async (key: string, textsCompared = true) =>
      Object.hasOwn(templateProps, key) &&
      (await everyOtherInputConcrete(templateProps[key], sources, textsCompared)),
    passedSecretBinding,
    passedSecretVerdict: async (key: string, record: unknown): Promise<PassedSecretVerdict> => {
      if (secretResendOf(record, key) !== undefined) return 'changed';
      const bound = await passedSecretBinding(key);
      if (bound === undefined) return 'n/a';
      if (bound.fingerprint === undefined || sources.passedSecretMacs === undefined) return 'none';
      return sources.passedSecretMacs
        .verdict({ record, key, parameters: bound.parameters, fingerprint: bound.fingerprint })
        .catch(() => 'none' as const);
    },
    passedSecretMember: async (key: string) => {
      const bound = await passedSecretBinding(key);
      if (bound?.fingerprint === undefined || sources.passedSecretMacs === undefined) return;
      return sources.passedSecretMacs
        .member(bound.parameters, bound.fingerprint)
        .catch(() => undefined);
    },
  });
}

export async function passedSecretVerdictOf(
  fingerprinter: InputFingerprinter | undefined,
  key: string,
  record: unknown
): Promise<PassedSecretVerdict> {
  const verdict = (fingerprinter as Partial<BindingFingerprinter> | undefined)?.passedSecretVerdict;
  if (verdict === undefined) return 'n/a';
  try {
    return await verdict(key, record);
  } catch {
    return 'none';
  }
}

export function possiblyMaskedKeys(
  resolvedProps: Record<string, unknown>,
  corpora: ReadonlyArray<RecordedSecretValues | undefined>
): string[] {
  const needles = new Set<string>();
  // Derived secret pieces are masked by whole-leaf equality; skip their keys too, or scalar
  // conversion retypes them past the save's string-only mask.
  const derived = new Set<string>();
  for (const corpus of corpora) {
    if (corpus === undefined) continue;
    for (const needle of printingCorpusOf(corpus).keys())
      if (needle.length > 0) needles.add(needle);
    for (const text of derivedSecretTextOf(corpus)) derived.add(text);
  }
  const short = [...needles].filter((needle) => needle.length < MIN_NEEDLE_LENGTH);
  const long = [...needles].filter((needle) => needle.length >= MIN_NEEDLE_LENGTH);
  // Short needles count by containment too: the persist walk masks a leaf holding one beside a
  // value-bearing part.
  const wholeShortLeaf = (value: unknown): boolean => {
    if (typeof value === 'string') {
      return (
        derived.has(value) ||
        short.some((needle) => value.includes(needle)) ||
        corpora.some((corpus) => corpus !== undefined && containsCarriedSubFloorText(value, corpus))
      );
    }
    if (Array.isArray(value)) return value.some(wholeShortLeaf);
    if (isPlainObject(value)) return Object.values(value).some(wholeShortLeaf);
    return false;
  };
  return Object.keys(resolvedProps).filter((key) => {
    const value = resolvedProps[key];
    if (holdsMaskLeaf(value) || wholeShortLeaf(value)) return true;
    const text = canonicalJson(value);
    return long.some(
      (needle) => text.includes(needle) || text.includes(JSON.stringify(needle).slice(1, -1))
    );
  });
}

/** The keys the save may mask: by their value, or by the position of a piece of a secret. */
export function maskableKeysOf(
  templateProps: Record<string, unknown>,
  resolvedProps: Record<string, unknown>,
  secrets: RecordedSecretValues | undefined,
  corpora: ReadonlyArray<RecordedSecretValues | undefined>
): string[] {
  const placed =
    secrets === undefined ? [] : derivedSecretCoordinatesOf(templateProps, resolvedProps, secrets);
  return [
    ...new Set([
      ...possiblyMaskedKeys(resolvedProps, corpora),
      ...placed.map((coordinate) => String(coordinate[0])),
    ]),
  ];
}

export async function maskedInputFingerprintsFor(
  keys: readonly string[],
  fingerprinter: InputFingerprinter
): Promise<Record<string, string>> {
  const entries: Array<[string, string]> = [];
  for (const key of keys) {
    const fingerprint = await fingerprinter(key);
    if (fingerprint !== undefined) entries.push([key, fingerprint]);
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

/** Object.fromEntries: keys are template-controlled, and `__proto__` must stay an own key. */
export function maskedPropertyFingerprintsFor(
  recordedProperties: Record<string, unknown>,
  templateProps: Record<string, unknown>,
  /** False where the record may be older than the template: a plan must still see a new split. */
  writtenFromTemplate = true
): Record<string, string> | undefined {
  const entries: Array<[string, string]> = [];
  for (const key of Object.keys(recordedProperties)) {
    if (!Object.hasOwn(templateProps, key)) continue;
    if (
      !holdsMaskLeaf(recordedProperties[key]) &&
      !(writtenFromTemplate && recordsReferenceUnmasked(recordedProperties[key]))
    ) {
      continue;
    }
    entries.push([key, maskedPropertyFingerprint(templateProps[key])]);
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function maskedPropertyFingerprintsOf(record: unknown): ReadonlyMap<string, string> {
  const read = new Map<string, string>();
  if (record === null || typeof record !== 'object') return read;
  const field = (record as { maskedPropertyFingerprints?: unknown }).maskedPropertyFingerprints;
  if (!isPlainObject(field)) return read;
  for (const [key, value] of Object.entries(field)) {
    if (typeof value === 'string' && value.startsWith(FINGERPRINT_PREFIX)) read.set(key, value);
  }
  return read;
}

/**
 * Kept only while bound to the current text fingerprint: an older cdkd rewrites the text field and
 * leaves this one stale.
 */
export function maskedPropertyInputFingerprintsOf(record: unknown): ReadonlyMap<string, string> {
  const read = new Map<string, string>();
  if (record === null || typeof record !== 'object') return read;
  const field = (record as { maskedPropertyInputFingerprints?: unknown })
    .maskedPropertyInputFingerprints;
  if (!isPlainObject(field)) return read;
  const text = maskedPropertyFingerprintsOf(record);
  for (const [key, value] of Object.entries(field)) {
    if (typeof value !== 'string' || !value.startsWith(INPUT_FINGERPRINT_PREFIX)) continue;
    const half = splitInputFingerprint(value).text;
    if (half !== undefined && text.get(key) === half) read.set(key, value);
  }
  return read;
}

function boundInputFingerprints(
  textFingerprints: Readonly<Record<string, string>> | undefined,
  inputFingerprints: Readonly<Record<string, string>> | undefined
): Record<string, string> | undefined {
  if (textFingerprints === undefined || inputFingerprints === undefined) return undefined;
  const entries: Array<[string, string]> = [];
  for (const [key, text] of Object.entries(textFingerprints)) {
    if (!text.startsWith(FINGERPRINT_PREFIX) || !Object.hasOwn(inputFingerprints, key)) continue;
    const input = inputFingerprints[key]!;
    if (splitInputFingerprint(input).text === text) entries.push([key, input]);
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function splitReferenceFingerprint(
  entry: string
): { digest: string; binding: string } | undefined {
  if (!entry.startsWith(REFERENCE_FINGERPRINT_PREFIX)) return undefined;
  const at = entry.indexOf('+');
  return at < 0 ? undefined : { digest: entry.slice(0, at), binding: entry.slice(at + 1) };
}

export function boundReferenceFingerprints(
  text: Readonly<Record<string, string>> | ReadonlyMap<string, string> | undefined,
  inputs: Readonly<Record<string, string>> | ReadonlyMap<string, string> | undefined,
  references: Readonly<Record<string, string>> | undefined
): Record<string, string> | undefined {
  if (text === undefined || references === undefined) return undefined;
  const get = (
    from: Readonly<Record<string, string>> | ReadonlyMap<string, string> | undefined,
    key: string
  ): string | undefined =>
    from === undefined
      ? undefined
      : from instanceof Map
        ? from.get(key)
        : Object.hasOwn(from, key)
          ? (from as Record<string, string>)[key]
          : undefined;
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(references)) {
    if (typeof value !== 'string') continue;
    const split = splitReferenceFingerprint(value);
    if (split === undefined) continue;
    const expected = get(inputs, key) ?? get(text, key);
    if (expected !== undefined && split.binding === expected) entries.push([key, value]);
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export async function movedMaskedProperties(
  record: Pick<ResourceState, 'properties'> & {
    maskedPropertyFingerprints?: unknown;
    maskedPropertyInputFingerprints?: unknown;
    noEchoValueMacs?: unknown;
  },
  templateProps: Record<string, unknown>,
  fingerprinter?: InputFingerprinter,
  onRebaseline?: (
    key: string,
    fingerprint: string,
    /** Set where an older stamp says nothing about these producer properties. */
    unseen?: readonly RepeatedProperty[]
  ) => void,
  onUnverified?: (key: string, verdict: UnverifiedValue) => void,
  /** Such a key is never replaced on a move that is not proven. */
  createOnly?: (key: string) => Promise<boolean>
): Promise<string[]> {
  const recorded = maskedPropertyFingerprintsOf(record);
  if (recorded.size === 0) return [];
  const properties = record.properties as unknown;
  if (properties === null || typeof properties !== 'object') return [];
  const inputs = maskedPropertyInputFingerprintsOf(record);
  const moved: string[] = [];
  const inputsDiffer = async (key: string, now: string, bound: string): Promise<boolean> => {
    const was = splitInputFingerprint(bound).input;
    if (splitInputFingerprint(now).input === was) return false;
    const legacy = await (fingerprinter as Partial<BindingFingerprinter>).legacy?.(key);
    if (legacy === undefined || splitInputFingerprint(legacy).input !== was) return true;
    onRebaseline?.(key, now, await (fingerprinter as Partial<BindingFingerprinter>).repeats?.(key));
    return false;
  };
  /** No producer is read, so the stamp differs only by a value that is recorded in the clear. */
  const publicInputMoved = async (key: string): Promise<boolean> => {
    const bound = inputs.get(key);
    const now = await fingerprinter?.(key);
    const repeats = await (fingerprinter as Partial<BindingFingerprinter>).repeats?.(key);
    return (
      bound !== undefined &&
      now !== undefined &&
      repeats?.length === 0 &&
      splitInputFingerprint(now).input !== splitInputFingerprint(bound).input
    );
  };
  const pushDiffering = async (key: string, bound: string | undefined): Promise<void> => {
    if (
      bound !== undefined &&
      isUnprovenInputFingerprint(bound) &&
      (await createOnly?.(key)) === true
    ) {
      onUnverified?.(key, 'unproven');
    } else {
      moved.push(key);
    }
  };
  for (const [key, fingerprint] of recorded) {
    if (!Object.hasOwn(templateProps, key) || !Object.hasOwn(properties, key)) continue;
    if (
      !holdsMaskLeaf((properties as Record<string, unknown>)[key]) &&
      secretResendOf(record, key) === undefined
    ) {
      continue;
    }
    const text = await valueTextVerdict(record, key, fingerprinter);
    const passed = fingerprinter && (await passedSecretVerdictOf(fingerprinter, key, record));
    if (passed === 'changed') {
      if (
        secretResendOf(record, key)?.move === 'unknown' &&
        (text === 'same' || maskedPropertyFingerprint(templateProps[key]) === fingerprint) &&
        (await createOnly?.(key)) === true
      ) {
        onUnverified?.(key, 'unproven');
        continue;
      }
      const secret =
        text === 'same' && secretResendOf(record, key) === undefined
          ? await passedTextVerdict(record, key, fingerprinter)
          : 'moved';
      if (secret === 'moved' || (await createOnly?.(key)) !== true) moved.push(key);
      else if (secret === 'rewritten') onUnverified?.(key, 'rewritten');
      continue;
    }
    if (text === 'same') continue;
    if (maskedPropertyFingerprint(templateProps[key]) !== fingerprint) {
      moved.push(key);
      continue;
    }
    if (fingerprinter === undefined || passed === undefined) continue;
    if (text === 'moved' || text === 'moved-unproven') {
      if (passed === 'confirmed') continue;
      if (
        text === 'moved-unproven' &&
        !(await publicInputMoved(key)) &&
        (await createOnly?.(key)) === true
      ) {
        onUnverified?.(key, 'none');
      } else {
        moved.push(key);
      }
      continue;
    }
    const bound = inputs.get(key);
    if (passed === 'none') {
      const now = await fingerprinter(key);
      if (bound !== undefined && now !== undefined && (await inputsDiffer(key, now, bound))) {
        await pushDiffering(key, bound);
      } else {
        onUnverified?.(key, 'none');
        if (bound === undefined && now !== undefined) onRebaseline?.(key, now);
      }
      continue;
    }
    if (isUnverifiedPassedSecret(passed)) {
      const now = await fingerprinter(key);
      if (now !== undefined && bound === undefined) {
        onRebaseline?.(key, now);
        onUnverified?.(key, passed);
      } else if (now === undefined || (await inputsDiffer(key, now, bound!))) {
        await pushDiffering(key, bound);
      } else {
        onUnverified?.(key, passed);
      }
      continue;
    }
    if (bound === undefined && onRebaseline === undefined) continue;
    const now = await fingerprinter(key);
    if (now === undefined) continue;
    if (bound !== undefined) {
      if (await inputsDiffer(key, now, bound)) await pushDiffering(key, bound);
    } else {
      onRebaseline!(key, now);
    }
  }
  return moved;
}

export function withRebaselinedFingerprints<T extends object>(
  record: T,
  fingerprints: Readonly<Record<string, string>>
): T {
  const text = maskedPropertyFingerprintsOf(record);
  const field = (record as { maskedPropertyInputFingerprints?: unknown })
    .maskedPropertyInputFingerprints;
  const next: Array<[string, unknown]> = isPlainObject(field) ? Object.entries(field) : [];
  let changed = false;
  for (const [key, value] of Object.entries(fingerprints)) {
    if (text.get(key) !== splitInputFingerprint(value).text) continue;
    const at = next.findIndex(([k]) => k === key);
    if (at >= 0) next[at] = [key, value];
    else next.push([key, value]);
    changed = true;
  }
  if (!changed) return record;
  const references = (record as { maskedPropertyReferenceFingerprints?: unknown })
    .maskedPropertyReferenceFingerprints;
  return {
    ...record,
    maskedPropertyInputFingerprints: Object.fromEntries(next),
    // Bound to the text alone until now: bound to the inputs, or the next diff finds none.
    ...(isPlainObject(references) && {
      maskedPropertyReferenceFingerprints: Object.fromEntries(
        Object.entries(references).map(([key, value]) => {
          const split = typeof value === 'string' ? splitReferenceFingerprint(value) : undefined;
          return split !== undefined &&
            Object.hasOwn(fingerprints, key) &&
            split.binding === text.get(key)
            ? [key, `${split.digest}+${fingerprints[key]}`]
            : [key, value];
        })
      ),
    }),
  };
}

/**
 * Only bags written from this template may be re-fingerprinted: a failed update keeps the old bag,
 * and stamping it would skip the retry.
 */
const writtenFromDeployedTemplate = new WeakSet<object>();

export function isWrittenFromDeployedTemplate(bag: unknown): boolean {
  return bag !== null && typeof bag === 'object' && writtenFromDeployedTemplate.has(bag);
}

export function markWrittenFromDeployedTemplate<T extends object>(bag: T): T {
  writtenFromDeployedTemplate.add(bag);
  return bag;
}

/** An unmasked property is compared by its value unless it holds a split. */
function fingerprintsReadWithInputs(
  fingerprints: Record<string, string> | undefined,
  recorded: Record<string, unknown>,
  templateProps: Record<string, unknown>
): Record<string, string> | undefined {
  return (
    fingerprints &&
    Object.fromEntries(
      Object.entries(fingerprints).filter(
        ([key]) => holdsMaskLeaf(recorded[key]) || holdsSplit(templateProps[key])
      )
    )
  );
}

export function withMaskedPropertyFingerprints(
  scrubbed: ResourceState,
  writtenBag: unknown,
  templateProps: Record<string, unknown> | undefined,
  secrets?: RecordedSecretValues,
  noEchoParameterValues?: RecordedSecretValues,
  inputFingerprints?: Readonly<Record<string, string>>,
  referenceFingerprints?: Readonly<Record<string, string>>,
  spelledFingerprints?: Readonly<Record<string, string>>
): ResourceState {
  if (templateProps === undefined) return scrubbed;
  const corpora = [secrets, noEchoParameterValues].filter(
    (corpus): corpus is RecordedSecretValues => corpus !== undefined
  );
  const written =
    writtenBag !== null &&
    typeof writtenBag === 'object' &&
    writtenFromDeployedTemplate.has(writtenBag);
  const {
    maskedPropertyFingerprints: previous,
    maskedPropertyInputFingerprints: previousInputs,
    maskedPropertyReferenceFingerprints: previousReferences,
    maskedPropertySpelledFingerprints: previousSpelled,
    ...rest
  } = scrubbed;
  let fingerprints: Record<string, string> | undefined;
  let inputs: Record<string, string> | undefined;
  let references: Record<string, string> | undefined;
  let spelled = isPlainObject(previousSpelled) ? previousSpelled : undefined;
  if (written) {
    fingerprints = maskedPropertyFingerprintsFor(scrubbed.properties, templateProps);
    const read = fingerprintsReadWithInputs(fingerprints, scrubbed.properties, templateProps);
    inputs = boundInputFingerprints(read, inputFingerprints);
    references = boundReferenceFingerprints(read, inputs, referenceFingerprints);
    spelled = spelledFingerprints;
  } else {
    if (!isPlainObject(previous)) return scrubbed;
    if (corpora.length === 0) return scrubbed;
    fingerprints = { ...(previous as Record<string, string>) };
    inputs = isPlainObject(previousInputs)
      ? { ...(previousInputs as Record<string, string>) }
      : undefined;
    references = isPlainObject(previousReferences)
      ? { ...(previousReferences as Record<string, string>) }
      : undefined;
  }
  if (fingerprints !== undefined && corpora.length > 0) {
    const refused = Object.keys(fingerprints).filter(
      (key) =>
        Object.hasOwn(templateProps, key) &&
        corpora.some((corpus) => templateCarriesNeedle(templateProps[key], corpus))
    );
    if (refused.length > 0) {
      fingerprints = Object.fromEntries(
        Object.entries(fingerprints).map(([key, value]) => [
          key,
          refused.includes(key) ? REFUSED_FINGERPRINT : value,
        ])
      );
      if (inputs !== undefined) {
        const kept = Object.entries(inputs).filter(([key]) => !refused.includes(key));
        inputs = kept.length > 0 ? Object.fromEntries(kept) : undefined;
      }
      if (references !== undefined) {
        const kept = Object.entries(references).filter(([key]) => !refused.includes(key));
        references = kept.length > 0 ? Object.fromEntries(kept) : undefined;
      }
    }
  }
  const keptSpelled = boundSpelledFingerprints(new Map(Object.entries(inputs ?? {})), spelled);
  if (
    !written &&
    JSON.stringify(keptSpelled) === JSON.stringify(previousSpelled) &&
    JSON.stringify(fingerprints) === JSON.stringify(previous) &&
    JSON.stringify(inputs) === JSON.stringify(previousInputs) &&
    JSON.stringify(references) === JSON.stringify(previousReferences)
  ) {
    return scrubbed;
  }
  return {
    ...rest,
    ...(fingerprints !== undefined && { maskedPropertyFingerprints: fingerprints }),
    ...(inputs !== undefined && { maskedPropertyInputFingerprints: inputs }),
    ...(references !== undefined && { maskedPropertyReferenceFingerprints: references }),
    ...(keptSpelled !== undefined && { maskedPropertySpelledFingerprints: keptSpelled }),
  };
}

/** Matches no template text, so the next deploy sends the property. */
const UNPROVEN_FINGERPRINT = `${FINGERPRINT_PREFIX}unproven`;

/**
 * A failed update keeps the bag AWS still holds. Masking a value it held in the clear would make
 * the retry compare equal and leave the old value in place.
 */
export function withUnprovenMasks(
  stored: ResourceState,
  held: unknown,
  attempted: Readonly<Record<string, unknown>> | undefined
): ResourceState {
  if (!isPlainObject(held) || !isPlainObject(stored.properties)) return stored;
  const known = isPlainObject(stored.maskedPropertyFingerprints)
    ? stored.maskedPropertyFingerprints
    : {};
  const unproven = Object.entries(stored.properties).filter(
    ([key, value]) =>
      holdsMaskLeaf(value) &&
      Object.hasOwn(held, key) &&
      !holdsMaskLeaf(held[key]) &&
      canonicalJson(held[key]) !== canonicalJson(attempted?.[key])
  );
  if (unproven.length === 0) return stored;
  return {
    ...stored,
    maskedPropertyFingerprints: {
      ...known,
      ...Object.fromEntries(unproven.map(([key]) => [key, UNPROVEN_FINGERPRINT])),
    },
  };
}

export function backfillMaskedPropertyFingerprints(
  resources: Record<string, ResourceState>,
  template: CloudFormationTemplate | undefined,
  noEchoParameterValues?: RecordedSecretValues
): number {
  const declared = template?.Resources;
  if (declared === undefined || declared === null) return 0;
  let stamped = 0;
  for (const [logicalId, record] of Object.entries(resources)) {
    if (record === null || typeof record !== 'object') continue;
    const field = (record as { maskedPropertyFingerprints?: unknown }).maskedPropertyFingerprints;
    if (
      field !== undefined &&
      (field === null || typeof field !== 'object' || Array.isArray(field))
    ) {
      continue;
    }
    const existing = (field ?? {}) as Record<string, unknown>;
    if (!Object.hasOwn(declared, logicalId)) continue;
    const definition = declared[logicalId];
    if (definition === undefined || definition.Type !== record.resourceType) continue;
    const properties = record.properties as unknown;
    if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) {
      continue;
    }
    const fingerprints = maskedPropertyFingerprintsFor(
      properties as Record<string, unknown>,
      definition.Properties ?? {},
      false
    );
    if (fingerprints === undefined) continue;
    const templateProps = definition.Properties ?? {};
    const added = Object.entries(fingerprints)
      .filter(([key]) => !Object.hasOwn(existing, key))
      .map(([key, value]): [string, string] =>
        noEchoParameterValues !== undefined &&
        templateCarriesNeedle(templateProps[key], noEchoParameterValues)
          ? [key, REFUSED_FINGERPRINT]
          : [key, value]
      );
    if (added.length === 0) continue;
    resources[logicalId] = {
      ...record,
      maskedPropertyFingerprints: Object.fromEntries([
        ...Object.entries(existing),
        ...added,
      ]) as Record<string, string>,
    };
    stamped++;
  }
  return stamped;
}
