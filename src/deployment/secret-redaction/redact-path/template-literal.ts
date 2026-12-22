import { SECRET_MASK, type RecordedSecretValues } from '../pairs.js';
import {
  type PathSourceRules,
  isDynamicReferenceString,
  isPlainObject,
  isSingleDynamicReferenceToken,
} from '../rules.js';
import { hasPlainPrototype } from './json-equality.js';
import { isCarriedSubFloorText } from '../nested-stack/parameter-tables.js';

/**
 * TEMPLATE sources only: a STATE source's plain leaf may be a plaintext an older cdkd persisted,
 * which the scan must repair.
 */
export function isSourcePlainLiteral(
  bag: unknown,
  source: unknown,
  rules: PathSourceRules
): bag is string {
  return (
    rules.sourceIsTemplate === true &&
    typeof bag === 'string' &&
    bag === source &&
    !isDynamicReferenceString(source)
  );
}

export function secretRerenderPairs(
  secrets: RecordedSecretValues
): Array<readonly [string, string]> {
  const pairs: Array<readonly [string, string]> = [];
  for (const [plaintext, expression] of secrets) {
    if (plaintext === '' || expression === SECRET_MASK) continue;
    if (!isSingleDynamicReferenceToken(expression)) continue;
    pairs.push([expression, plaintext]);
  }
  return pairs;
}

/**
 * A leaf equal to a plaintext is restored from a TEMPLATE source only: from STATE it could copy a
 * secret into a second field.
 */
export function rerenderedSourceLiteral(
  bag: unknown,
  source: unknown,
  secrets: RecordedSecretValues,
  rules: PathSourceRules
): string | undefined {
  if (typeof bag !== 'string' || typeof source !== 'string') return undefined;
  if (!isDynamicReferenceString(bag) || isDynamicReferenceString(source)) return undefined;
  if (rules.sourceIsTemplate !== true && secrets.has(source)) return undefined;
  let rendered = bag;
  for (const [expression, plaintext] of secretRerenderPairs(secrets)) {
    rendered = rendered.split(expression).join(plaintext);
  }
  return rendered === source ? source : undefined;
}

export function keepTemplateLiteralLeaves(
  redacted: unknown,
  raw: unknown,
  template: unknown,
  secrets: RecordedSecretValues
): unknown {
  if (typeof raw === 'string') {
    if (redacted === SECRET_MASK) return redacted;
    if (raw === template && !isDynamicReferenceString(raw)) return raw;
    return rerenderedSourceLiteral(raw, template, secrets, TEMPLATE_SOURCE) ?? redacted;
  }
  if (Array.isArray(raw)) {
    if (!Array.isArray(template) || !Array.isArray(redacted)) return redacted;
    if (redacted.length !== raw.length || template.length !== raw.length) return redacted;
    let out: unknown[] | undefined;
    for (let i = 0; i < redacted.length; i++) {
      const kept = keepTemplateLiteralLeaves(redacted[i], raw[i], template[i], secrets);
      if (kept !== redacted[i]) (out ??= [...redacted])[i] = kept;
    }
    return out ?? redacted;
  }
  if (!isPlainRecord(raw) || !isPlainRecord(template) || !isPlainRecord(redacted)) {
    return redacted;
  }
  let out: Record<string, unknown> | undefined;
  for (const key of Object.keys(redacted)) {
    if (!Object.hasOwn(raw, key) || !Object.hasOwn(template, key)) continue;
    const kept = keepTemplateLiteralLeaves(redacted[key], raw[key], template[key], secrets);
    if (kept === redacted[key]) continue;
    out ??= { ...redacted };
    out[key] = kept;
  }
  return out ?? redacted;
}

/**
 * Never keep an element holding a string equal to a recorded secret (it may be stored plaintext);
 * each source element answers only one bag element.
 */
export function templateLiteralElementKeeper(
  source: readonly unknown[],
  rules: PathSourceRules,
  secrets: RecordedSecretValues
): ((item: unknown) => boolean) | undefined {
  if (rules.descendArrays || rules.sourceIsTemplate !== true) return undefined;
  const available = new Map<string, number>();
  for (const element of source) {
    const key = canonicalJsonKey(element, 0);
    if (key !== undefined) available.set(key, (available.get(key) ?? 0) + 1);
  }
  if (available.size === 0) return undefined;
  const isSecret = (text: string): boolean =>
    (secrets.has(text) && text !== '') || isCarriedSubFloorText(text, secrets);
  return (item) => {
    if (holdsString(item, isSecret, 0)) return false;
    const key = canonicalJsonKey(item, 0);
    const left = key === undefined ? 0 : (available.get(key) ?? 0);
    if (left === 0) return false;
    available.set(key!, left - 1);
    return true;
  };
}

const MAX_CANONICAL_DEPTH = 32;

function holdsString(value: unknown, test: (text: string) => boolean, depth: number): boolean {
  if (depth > MAX_CANONICAL_DEPTH) return true;
  if (typeof value === 'string') return test(value);
  if (Array.isArray(value)) return value.some((v) => holdsString(v, test, depth + 1));
  if (value !== null && typeof value === 'object') {
    return Object.values(value).some((v) => holdsString(v, test, depth + 1));
  }
  return false;
}

function canonicalJsonKey(value: unknown, depth: number): string | undefined {
  if (depth > MAX_CANONICAL_DEPTH) return undefined;
  if (typeof value === 'string' || value === null || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : undefined;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const element of value) {
      const part = canonicalJsonKey(element, depth + 1);
      if (part === undefined) return undefined;
      parts.push(part);
    }
    return `[${parts.join(',')}]`;
  }
  if (!isPlainRecord(value)) return undefined;
  const parts: string[] = [];
  for (const key of Object.keys(value).sort()) {
    const part = canonicalJsonKey(value[key], depth + 1);
    if (part === undefined) return undefined;
    parts.push(`${JSON.stringify(key)}:${part}`);
  }
  return `{${parts.join(',')}}`;
}

const TEMPLATE_SOURCE: PathSourceRules = {
  descendArrays: false,
  trustAnyExpression: false,
  sourceIsSameGeneration: false,
  sourceIsTemplate: true,
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value) && hasPlainPrototype(value);
}
