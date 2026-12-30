import { SECRET_MASK } from './pairs.js';
import { carriesSecretMask } from './mask-only.js';

/**
 * These read text only and miss plaintext secrets; for a RECORDED position use
 * `recordedSecrecyOf`.
 */

export function isMaskLeaf(value: unknown): value is typeof SECRET_MASK {
  return value === SECRET_MASK;
}

export function holdsMaskLeaf(value: unknown): boolean {
  return carriesSecretMask(value);
}

export function mentionsMask(value: unknown): boolean {
  if (typeof value === 'string') return value.includes(SECRET_MASK);
  return (JSON.stringify(value) ?? '').includes(SECRET_MASK);
}

export function derivedFromMask(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (mentionsMask(value)) return true;
  return (
    value.length % 4 === 0 &&
    /^[A-Za-z0-9+/]*={0,2}$/.test(value) &&
    mentionsMask(Buffer.from(value, 'base64').toString('utf8'))
  );
}

/**
 * Whether each leaf the record masks reads a mask again, one of them through the template's
 * `Fn::Base64`. A base64 text the template itself holds is the author's, not a read.
 */
export function readsMaskInBase64(recorded: unknown, desired: unknown, template: unknown): boolean {
  const written = JSON.stringify(template) ?? '';
  const encodesMask = (text: string): boolean =>
    (text.match(/[A-Za-z0-9+/]{4,}/g) ?? []).some(
      (run) =>
        !written.includes(run) &&
        // Text before the piece can end in base64 characters, which shift its groups of four.
        [0, 1, 2, 3].some((at) =>
          Buffer.from(run.slice(at), 'base64').toString('latin1').includes(SECRET_MASK)
        )
    );
  const reads = (was: unknown, now: unknown): boolean => {
    if (isMaskLeaf(was)) return typeof now === 'string' && (mentionsMask(now) || encodesMask(now));
    if (was === null || typeof was !== 'object') return true;
    if (now === null || typeof now !== 'object') return !holdsMaskLeaf(was);
    return Object.entries(was).every(([key, child]) =>
      reads(child, Object.hasOwn(now, key) ? Reflect.get(now, key) : undefined)
    );
  };
  return written.includes('"Fn::Base64"') && reads(recorded, desired);
}

/**
 * What a masked read answers in the second resolution `maskDerivedLeaves` compares with: private-use
 * characters, so no template splits on one.
 */
export const MASK_STAND_IN = '\u{E000}\u{E001}\u{E002}';

/** A stored output, unless it is text around a mask: that is never a value to keep. */
export function intactStoredOutput(stored: unknown): unknown {
  return stored !== SECRET_MASK && derivedFromMask(stored) ? undefined : stored;
}

/** `value` with each whole-mask leaf spelled `standIn`. */
export function withMaskAs(value: unknown, standIn: string): unknown {
  if (value === SECRET_MASK) return standIn;
  if (Array.isArray(value)) return value.map((item) => withMaskAs(item, standIn));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, withMaskAs(child, standIn)])
  );
}

/**
 * An output leaf made from a masked read is saved as the mask whole: readers recognize only that,
 * and would send any other text to AWS. `probed` is the same output resolved with
 * `MASK_STAND_IN` in the mask's place: a leaf that differs is made from it.
 */
export function maskDerivedLeaves(value: unknown, probed: unknown): unknown {
  if (Array.isArray(value)) {
    if (!Array.isArray(probed) || probed.length !== value.length)
      return value.map(() => SECRET_MASK);
    return value.map((item, index) => maskDerivedLeaves(item, probed[index]));
  }
  if (value !== null && typeof value === 'object') {
    const other = probed !== null && typeof probed === 'object' ? (probed as object) : {};
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        key,
        maskDerivedLeaves(child, Object.hasOwn(other, key) ? Reflect.get(other, key) : undefined),
      ])
    );
  }
  return value === undefined || Object.is(value, probed) ? value : SECRET_MASK;
}

export function mentionsMaskedIdSegment(value: unknown): boolean {
  return (JSON.stringify(value) ?? '').includes('****');
}

const DYNAMIC_REFERENCE_OPENER = '{{resolve:';

export function mentionsDynamicReference(text: string): boolean {
  return text.includes(DYNAMIC_REFERENCE_OPENER);
}

export function valueMentionsDynamicReference(value: unknown): boolean {
  return mentionsDynamicReference(JSON.stringify(value) ?? '');
}

/** Whether a text in `value` may be the start of a reference a function puts together. */
export function mayOpenDynamicReference(value: unknown): boolean {
  return (JSON.stringify(value) ?? '').includes(DYNAMIC_REFERENCE_OPENER.slice(0, 2));
}

/**
 * Whether `text` may hold a reference to a public value, or a part of one: a reference may be put
 * together from several texts, so any brace but a secret reference's, `${` or `{"` may open one.
 * Those two may as well in a text that is `split`.
 */
export function mayOpenPublicReference(text: string, split: boolean): boolean {
  const left = ['secretsmanager', 'ssm-secure'].reduce(
    (rest, service) => rest.replaceAll(`${DYNAMIC_REFERENCE_OPENER}${service}:`, ''),
    text
  );
  return (split ? left : left.replace(/\$\{(?!\{)|\{(?=")/g, '')).includes('{');
}

export function mentionsDynamicReferenceTo(text: string, service: string): boolean {
  return text.includes(`${DYNAMIC_REFERENCE_OPENER}${service}:`);
}

export function valueMentionsDynamicReferenceTo(value: unknown, service: string): boolean {
  return mentionsDynamicReferenceTo(JSON.stringify(value) ?? '', service);
}

export function opensDynamicReferenceTo(text: string, service: string): boolean {
  return text.startsWith(`${DYNAMIC_REFERENCE_OPENER}${service}:`);
}

export function countDynamicReferenceOpenings(text: string, service?: string): number {
  const openers = dynamicReferenceOpeners(text);
  return service === undefined
    ? openers.length
    : openers.filter(({ rest }) => rest.startsWith(`${service}:`)).length;
}

export function dynamicReferenceOpeners(text: string): Array<{ at: number; rest: string }> {
  const out: Array<{ at: number; rest: string }> = [];
  let at = text.indexOf(DYNAMIC_REFERENCE_OPENER);
  while (at >= 0) {
    out.push({ at, rest: text.slice(at + DYNAMIC_REFERENCE_OPENER.length) });
    at = text.indexOf(DYNAMIC_REFERENCE_OPENER, at + DYNAMIC_REFERENCE_OPENER.length);
  }
  return out;
}

export function usableRecordedName(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '' || isMaskLeaf(value)) return undefined;
  return mentionsDynamicReference(value) ? undefined : value;
}

export function dynamicReferenceBody(token: string, service: string): string | undefined {
  const prefix = `${DYNAMIC_REFERENCE_OPENER}${service}:`;
  if (!token.startsWith(prefix) || !token.endsWith('}}')) return undefined;
  return token.slice(prefix.length, -2);
}

export function isMaskRun(text: string): boolean {
  return /^\*{3,}$/.test(text);
}

/** Readers must treat `unknown` as `masked`. */
export type RecordedSecrecy = 'masked' | 'clear' | 'unknown';

export interface RecordedSecrecySource {
  readonly properties?: unknown;
  readonly attributes?: unknown;
  readonly noEchoLeaves?: unknown;
  readonly noEchoAttributeNames?: unknown;
  readonly maskedPropertyFingerprints?: unknown;
}

export type RecordedProvenanceFields = Pick<
  RecordedSecrecySource,
  'noEchoLeaves' | 'maskedPropertyFingerprints'
>;

export function recordedSecrecyOf(
  record: RecordedSecrecySource | undefined,
  at: { readonly field: 'properties' | 'attributes'; readonly key: string }
): RecordedSecrecy {
  if (record === undefined || record === null || typeof record !== 'object') return 'unknown';
  const bag = record[at.field];
  if (bag === null || typeof bag !== 'object' || Array.isArray(bag)) return 'unknown';
  const value = Object.hasOwn(bag, at.key) ? (bag as Record<string, unknown>)[at.key] : undefined;
  if (mentionsMask(value) || valueMentionsDynamicReference(value)) return 'masked';
  if (at.field === 'attributes') {
    const names = record.noEchoAttributeNames;
    return Array.isArray(names) && names.includes(at.key) ? 'masked' : 'clear';
  }
  const leaves = record.noEchoLeaves;
  if (Array.isArray(leaves) && leaves.some((c) => Array.isArray(c) && c[0] === at.key)) {
    return 'masked';
  }
  const fingerprints = record.maskedPropertyFingerprints;
  if (
    fingerprints !== null &&
    typeof fingerprints === 'object' &&
    !Array.isArray(fingerprints) &&
    Object.hasOwn(fingerprints, at.key)
  ) {
    return 'masked';
  }
  return 'clear';
}

export function secretPropertiesOf(
  recorded: Readonly<Record<string, unknown>> | undefined
): ReadonlySet<string> {
  return new Set(
    Object.entries(recorded ?? {})
      .filter(([, value]) => mentionsMask(value) || valueMentionsDynamicReference(value))
      .map(([key]) => key)
  );
}
