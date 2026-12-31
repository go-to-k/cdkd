import { subVariableText } from '../../utils/json-text-mark.js';
import { dynamicReferenceOpeners } from '../secret-redaction/recorded-secrecy.js';
/**
 * A public `ssm` value change must move a masked key, so it is hashed here;
 * `secretsmanager`/`ssm-secure` are left out (CloudFormation parity).
 */
import { createHash } from 'node:crypto';
import {
  MIN_NEEDLE_LENGTH,
  isCarriedSubFloorText,
  printingCorpusOf,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import { isRecordedSecretExpression, provenPublicValue } from '../secret-redaction/mask-only.js';
import { dynamicReferenceSpans } from '../secret-redaction/redact-path.js';
import { canonicalJson, maskedPropertyFingerprint, REFERENCE_FINGERPRINT_PREFIX } from './core.js';
import { intrinsicKey, isPlainObject } from './input-walk.js';
import {
  boundReferenceFingerprints,
  maskedPropertyFingerprintsOf,
  maskedPropertyInputFingerprintsOf,
  splitReferenceFingerprint,
} from './records.js';

const REFERENCE_FINGERPRINT_LAYOUT = 2;
const SECRET_SERVICES = ['secretsmanager:', 'ssm-secure:'];

export type PublicReferenceOf = (token: string) => { value: string } | 'secret' | undefined;

/**
 * A public value equal to a secret, or containing one at or above the needle floor, yields
 * `undefined`: its hash would confirm the secret.
 */
export function publicReferencesOf(
  bag: RecordedSecretValues | undefined,
  corpora: ReadonlyArray<RecordedSecretValues | undefined> = []
): PublicReferenceOf {
  return (token) => {
    if (bag === undefined) return undefined;
    const value = provenPublicValue(bag, token);
    if (value !== undefined) {
      for (const corpus of [bag, ...corpora]) {
        if (corpus === undefined) continue;
        if (isCarriedSubFloorText(value, corpus)) return undefined;
        for (const needle of printingCorpusOf(corpus).keys()) {
          if (needle.length === 0) continue;
          if (needle === value || (needle.length >= MIN_NEEDLE_LENGTH && value.includes(needle))) {
            return undefined;
          }
        }
      }
      return { value };
    }
    if (isRecordedSecretExpression(token)) return 'secret';
    for (const expression of bag.values()) if (expression === token) return 'secret';
    return undefined;
  };
}

interface SpelledTokens {
  tokens: Set<string>;
  assembled: boolean;
}

function scanText(text: string, into: SpelledTokens): void {
  const ends = new Map(dynamicReferenceSpans(text).map(({ start, end }) => [start, end]));
  for (const { at, rest } of dynamicReferenceOpeners(text)) {
    if (!SECRET_SERVICES.some((service) => rest.startsWith(service))) {
      const end = ends.get(at);
      const token = end === undefined ? undefined : text.slice(at, end);
      if (token === undefined || token.includes('${')) into.assembled = true;
      else if (rest.startsWith('ssm:')) into.tokens.add(token);
    }
  }
}

/** The input form's `Fn::Sub` is `[text, variables, placeholders]`, not CloudFormation's shape. */
function evaluatedString(node: unknown): string | undefined {
  if (typeof node === 'string') return node;
  if (typeof node === 'number' || typeof node === 'boolean') return String(node);
  if (!isPlainObject(node)) return undefined;
  const key = intrinsicKey(node);
  const operand = node[key ?? ''];
  if (!Array.isArray(operand)) return undefined;
  if (key === 'Fn::Join') {
    const [delimiter, list] = operand;
    if (typeof delimiter !== 'string' || !Array.isArray(list)) return undefined;
    const parts = list.map(evaluatedString);
    return parts.every((part) => part !== undefined) ? parts.join(delimiter) : undefined;
  }
  if (key === 'Fn::Select') {
    const [index, list] = operand;
    const at = typeof index === 'number' ? index : Number(evaluatedString(index));
    if (!Array.isArray(list) || !Number.isInteger(at) || at < 0 || at >= list.length) {
      return undefined;
    }
    return evaluatedString(list[at]);
  }
  if (key === 'Fn::Sub' && operand.length === 3) {
    const [text, variables, placeholders] = operand;
    if (typeof text !== 'string' || !isPlainObject(variables) || !isPlainObject(placeholders)) {
      return undefined;
    }
    let failed = false;
    const out = text.replace(/\$\{([^}]*)\}/g, (whole, body: string) => {
      if (body.length === 0) return whole;
      if (body.startsWith('!')) return `\${${body.slice(1)}}`;
      const input = Object.hasOwn(variables, body)
        ? variables[body]
        : Object.hasOwn(placeholders, body)
          ? placeholders[body]
          : undefined;
      const value = evaluatedString(input);
      if (value === undefined) failed = true;
      return value === undefined ? whole : subVariableText(body, value);
    });
    return failed ? undefined : out;
  }
  return undefined;
}

function spelledTokens(value: unknown, evaluate: boolean): SpelledTokens {
  const into: SpelledTokens = { tokens: new Set(), assembled: false };
  const visit = (node: unknown): void => {
    if (typeof node === 'string') return scanText(node, into);
    if (Array.isArray(node)) return node.forEach(visit);
    if (!isPlainObject(node)) return;
    if (evaluate && intrinsicKey(node) !== undefined) {
      const text = evaluatedString(node);
      if (text !== undefined) return scanText(text, into);
    }
    Object.values(node).forEach(visit);
  };
  visit(value);
  return into;
}

async function publicReferenceDigest(
  templateValue: unknown,
  referenceOf: PublicReferenceOf,
  form: (() => Promise<unknown>) | undefined
): Promise<string | null> {
  let spelled = spelledTokens(templateValue, false);
  if (spelled.assembled && form !== undefined) {
    let walked: unknown;
    try {
      walked = await form();
    } catch {
      walked = undefined;
    }
    if (walked !== undefined) spelled = spelledTokens(walked, true);
  }
  if (spelled.tokens.size === 0 && !spelled.assembled) return null;
  const entries: Array<[string, string | { secret: true } | { unknown: true }]> = [];
  for (const token of [...spelled.tokens].sort()) {
    const known = referenceOf(token);
    entries.push([
      token,
      known === undefined ? { unknown: true } : known === 'secret' ? { secret: true } : known.value,
    ]);
  }
  const digest = createHash('sha256')
    .update(
      canonicalJson({
        layout: REFERENCE_FINGERPRINT_LAYOUT,
        references: entries,
        assembled: spelled.assembled,
      })
    )
    .digest('hex');
  return `${REFERENCE_FINGERPRINT_PREFIX}${digest}`;
}

export interface ReferenceInputs {
  (key: string): Promise<string | undefined>;
  form?(key: string): Promise<unknown>;
}

export async function publicReferenceFingerprint(
  key: string,
  templateValue: unknown,
  referenceOf: PublicReferenceOf,
  inputs?: ReferenceInputs
): Promise<string | null> {
  const digest = await publicReferenceDigest(
    templateValue,
    referenceOf,
    inputs?.form && (() => inputs.form!(key))
  );
  if (digest === null) return null;
  let input: string | undefined;
  try {
    input = await inputs?.(key);
  } catch {
    input = undefined;
  }
  return `${digest}+${input ?? maskedPropertyFingerprint(templateValue)}`;
}

export async function maskedReferenceFingerprintsFor(
  keys: readonly string[],
  templateProps: Record<string, unknown>,
  referenceOf: PublicReferenceOf,
  inputs?: ReferenceInputs
): Promise<Record<string, string>> {
  const entries: Array<[string, string]> = [];
  for (const key of keys) {
    if (!Object.hasOwn(templateProps, key)) continue;
    const fingerprint = await publicReferenceFingerprint(
      key,
      templateProps[key],
      referenceOf,
      inputs
    );
    if (fingerprint !== null) entries.push([key, fingerprint]);
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

export function maskedPropertyReferenceFingerprintsOf(
  record: unknown
): ReadonlyMap<string, string> {
  if (record === null || typeof record !== 'object') return new Map();
  const field = (record as { maskedPropertyReferenceFingerprints?: unknown })
    .maskedPropertyReferenceFingerprints;
  if (!isPlainObject(field)) return new Map();
  const bound = boundReferenceFingerprints(
    maskedPropertyFingerprintsOf(record),
    maskedPropertyInputFingerprintsOf(record),
    field as Record<string, string>
  );
  return new Map(Object.entries(bound ?? {}));
}

/**
 * When the key spells a public `ssm` reference, a record with no bound entry reads as moved (fail
 * closed).
 */
export async function publicReferencesMoved(
  record: unknown,
  key: string,
  templateValue: unknown,
  referenceOf: PublicReferenceOf | undefined,
  inputs?: ReferenceInputs
): Promise<boolean> {
  const now = await publicReferenceDigest(
    templateValue,
    referenceOf ?? (() => undefined),
    inputs?.form && (() => inputs.form!(key))
  );
  if (now === null) return false;
  const recorded = maskedPropertyReferenceFingerprintsOf(record).get(key);
  return recorded === undefined || splitReferenceFingerprint(recorded)?.digest !== now;
}
