import { type RecordedSecretValues, SECRET_MASK, mergeResolvedPairs } from './pairs.js';
import { clearMaskedSources, noteUnsourcedSecret } from './masked-sources.js';
import { MIN_NEEDLE_LENGTH } from './rules.js';

/**
 * Keyed by expression because RecordedSecretValues keeps one per plaintext; unclassifiable ssm
 * types are not pinned, so the next pass re-asks.
 */
export const recordedSecretExpressions = new Set<string>();

/**
 * expression -> scopes that pinned it secret. Write it only through `pinScopedSecretVerdict`,
 * alongside `recordedSecretExpressions`.
 */
const secretVerdictScopes = new Map<string, Set<string>>();

export function recordSecretExpression(expression: string): void {
  recordedSecretExpressions.add(expression);
}

export function forgetSecretExpression(expression: string): void {
  recordedSecretExpressions.delete(expression);
  secretVerdictScopes.delete(expression);
}

export function pinScopedSecretVerdict(scope: string, expression: string, secret: boolean): void {
  const scopes = secretVerdictScopes.get(expression);
  if (secret) {
    if (scopes) scopes.add(scope);
    else secretVerdictScopes.set(expression, new Set([scope]));
    recordedSecretExpressions.add(expression);
    return;
  }
  if (scopes?.delete(scope) && scopes.size === 0) secretVerdictScopes.delete(expression);
  recordedSecretExpressions.delete(expression);
}

export function isScopedSecretVerdict(scope: string, expression: string): boolean {
  return secretVerdictScopes.get(expression)?.has(scope) === true;
}

export function isRecordedSecretExpression(expression: string): boolean {
  return recordedSecretExpressions.has(expression);
}

export function clearRecordedSecretExpressions(): void {
  recordedSecretExpressions.clear();
  secretVerdictScopes.clear();
  clearMaskedSources();
}

/**
 * Public-ssm proofs, keyed per bag, never process-wide: the same name can be a SecureString
 * elsewhere. `false` = contradiction, permanent.
 */
const provenPublicExpressions = new WeakMap<RecordedSecretValues, Map<string, string | false>>();

function proofsOf(bag: RecordedSecretValues): Map<string, string | false> {
  let proofs = provenPublicExpressions.get(bag);
  if (!proofs) {
    proofs = new Map();
    provenPublicExpressions.set(bag, proofs);
  }
  return proofs;
}

export function recordProvenPublicExpression(
  bag: RecordedSecretValues,
  expression: string,
  value: string
): void {
  const proofs = proofsOf(bag);
  const prior = proofs.get(expression);
  if (prior === false) return;
  proofs.set(expression, prior === undefined || prior === value ? value : false);
}

export function sharePublicProofs(view: RecordedSecretValues, pass: RecordedSecretValues): void {
  provenPublicExpressions.set(view, proofsOf(pass));
}

export function carryPublicProofs(from: RecordedSecretValues, to: RecordedSecretValues): void {
  for (const [expression, value] of provenPublicExpressions.get(from) ?? []) {
    if (value === false) contradictProvenPublicExpression(to, expression);
    else recordProvenPublicExpression(to, expression, value);
  }
}

export function contradictProvenPublicExpression(
  bag: RecordedSecretValues,
  expression: string
): void {
  proofsOf(bag).set(expression, false);
}

export function provenPublicValue(
  bag: RecordedSecretValues,
  expression: string
): string | undefined {
  const value = provenPublicExpressions.get(bag)?.get(expression);
  if (value === undefined || value === false) return undefined;
  if (recordedSecretExpressions.has(expression)) return undefined;
  for (const recorded of bag.values()) {
    if (recorded === expression) return undefined;
  }
  return value;
}

/**
 * SECRET_MASK as a map value marks mask-only needles. Never substitute it inside a longer
 * persisted string: an inline `***` is unrecognisable.
 */
/**
 * Never demote an expression to a mask. Short plaintexts are refused: whole-value masking would
 * hit unrelated leaves, unrecoverably.
 */
export function recordMaskOnlyValue(secrets: RecordedSecretValues, plaintext: string): void {
  if (plaintext.length < MIN_NEEDLE_LENGTH) return;
  const existing = secrets.get(plaintext);
  if (existing !== undefined && existing !== SECRET_MASK) return;
  secrets.set(plaintext, SECRET_MASK);
}

export function isMaskOnlyPlaintext(secrets: RecordedSecretValues, plaintext: string): boolean {
  return secrets.get(plaintext) === SECRET_MASK;
}

/**
 * Walks must stay unbounded in depth, like the mask writer; under-detecting a mask ships `***` to
 * AWS.
 */
export type WalkedContainers = Set<object>;

/**
 * `excluded` holds cdkd's own inputs: masking an echoed ServiceToken would break the custom
 * resource's delete.
 */
export function recordMaskOnlyValuesIn(
  value: unknown,
  secrets: RecordedSecretValues,
  excluded?: ReadonlySet<string>
): void {
  const seen: WalkedContainers = new Set();
  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      if (excluded?.has(node) === true) return;
      recordMaskOnlyValue(secrets, node);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    for (const child of Object.values(node as Record<string, unknown>)) walk(child);
  };
  walk(value);
}

export function wholeStringLeavesOf(value: unknown): Set<string> {
  const leaves = new Set<string>();
  const seen: WalkedContainers = new Set();
  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      leaves.add(node);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    for (const child of Object.values(node as Record<string, unknown>)) walk(child);
  };
  walk(value);
  return leaves;
}

export function recordNoEchoAttributeValues(
  result: {
    attributes?: Record<string, unknown> | undefined;
    noEchoAttributes?: boolean | undefined;
    noEchoAttributeNames?: readonly string[] | undefined;
  },
  secrets: RecordedSecretValues,
  ownProperties?: Record<string, unknown>
): true | Set<string> | undefined {
  const attributes = result.attributes;
  if (attributes === undefined) return undefined;
  const excluded = ownProperties === undefined ? undefined : wholeStringLeavesOf(ownProperties);
  const hide = (value: unknown): void => {
    for (const leaf of wholeStringLeavesOf(value)) {
      if (excluded?.has(leaf) !== true) noteUnsourcedSecret(leaf);
    }
  };
  if (result.noEchoAttributes === true) {
    hide(attributes);
    recordMaskOnlyValuesIn(attributes, secrets, excluded);
    return true;
  }
  const names = (result.noEchoAttributeNames ?? []).filter((name) =>
    Object.hasOwn(attributes, name)
  );
  if (names.length === 0) return undefined;
  for (const name of names) {
    hide(attributes[name]);
    recordMaskOnlyValuesIn(attributes[name], secrets, excluded);
  }
  return new Set(names);
}

/** Whole-leaf equality only: an inline `***` may be a user's literal. */
export function carriesSecretMask(value: unknown): boolean {
  const seen: WalkedContainers = new Set();
  const walk = (node: unknown): boolean => {
    if (typeof node === 'string') return node === SECRET_MASK;
    if (node === null || typeof node !== 'object') return false;
    if (seen.has(node)) return false;
    seen.add(node);
    if (Array.isArray(node)) return node.some((item) => walk(item));
    return Object.values(node as Record<string, unknown>).some((child) => walk(child));
  };
  return walk(value);
}

/**
 * NoEcho values supplied in this deploy. Keep out Fn::Base64 needles derived from
 * `{{resolve:...}}` inputs, or their resources update on every deploy.
 */
export const freshNoEchoValuesOf = new WeakMap<RecordedSecretValues, Set<string>>();

function freshNoEchoSet(secrets: RecordedSecretValues): Set<string> {
  return sideSetOf(freshNoEchoValuesOf, secrets);
}

/**
 * Needles also matched by containment; custom resources' own Data stays out (values can be
 * substrings of its ServiceToken).
 */
export const containmentValuesOf = new WeakMap<RecordedSecretValues, Set<string>>();

export function sideSetOf(
  table: WeakMap<RecordedSecretValues, Set<string>>,
  secrets: RecordedSecretValues
): Set<string> {
  let set = table.get(secrets);
  if (set === undefined) {
    set = new Set();
    table.set(secrets, set);
  }
  return set;
}

export function recordDerivedMaskOnlyValue(secrets: RecordedSecretValues, plaintext: string): void {
  recordMaskOnlyValue(secrets, plaintext);
  if (isMaskOnlyPlaintext(secrets, plaintext))
    sideSetOf(containmentValuesOf, secrets).add(plaintext);
}

/**
 * `publicTokens` are excluded from containment by equality only: a generated value merely
 * occurring inside one is still secret.
 */
export function recordFreshNoEchoValuesIn(
  value: unknown,
  secrets: RecordedSecretValues,
  excluded?: ReadonlySet<string>,
  publicTokens?: ReadonlySet<string>
): void {
  recordMaskOnlyValuesIn(value, secrets, excluded);
  const fresh = freshNoEchoSet(secrets);
  const containment = sideSetOf(containmentValuesOf, secrets);
  const seen: WalkedContainers = new Set();
  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      if (excluded?.has(node) !== true && isMaskOnlyPlaintext(secrets, node)) {
        fresh.add(node);
        if (publicTokens?.has(node) !== true) containment.add(node);
      }
      return;
    }
    if (node === null || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    for (const child of Object.values(node as Record<string, unknown>)) walk(child);
  };
  walk(value);
}

export const noEchoParameterValuesOf = new WeakMap<RecordedSecretValues, Set<string>>();

export function recordNoEchoParameterFreshValue(
  value: unknown,
  secrets: RecordedSecretValues,
  publicTokens?: ReadonlySet<string>
): void {
  recordFreshNoEchoValuesIn(value, secrets, undefined, publicTokens);
  const parameterClass = sideSetOf(noEchoParameterValuesOf, secrets);
  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      if (isMaskOnlyPlaintext(secrets, node)) parameterClass.add(node);
      return;
    }
    if (Array.isArray(node)) for (const item of node) walk(item);
  };
  walk(value);
}

export function withoutNoEchoParameterEntries(secrets: RecordedSecretValues): RecordedSecretValues {
  const fresh = freshNoEchoValuesOf.get(secrets);
  if (fresh === undefined || fresh.size === 0) return secrets;
  const copy: RecordedSecretValues = new Map();
  for (const [plaintext, expression] of secrets) {
    if (expression === SECRET_MASK && fresh.has(plaintext)) continue;
    copy.set(plaintext, expression);
  }
  mergeResolvedPairs(secrets, copy);
  carryMaskOnlyMarks(secrets, copy);
  return copy;
}

export function markNoEchoParameterClass(secrets: RecordedSecretValues, plaintext: string): void {
  if (isMaskOnlyPlaintext(secrets, plaintext))
    sideSetOf(noEchoParameterValuesOf, secrets).add(plaintext);
}

/**
 * Re-check the map: a later {{resolve:}} can overwrite the entry while the parameter-class mark
 * remains.
 */
export function isNoEchoParameterPlaintext(
  secrets: RecordedSecretValues,
  plaintext: string
): boolean {
  return (
    noEchoParameterValuesOf.get(secrets)?.has(plaintext) === true &&
    isMaskOnlyPlaintext(secrets, plaintext)
  );
}

export function noEchoParameterPlaintextsOf(secrets: RecordedSecretValues): string[] {
  return [...(noEchoParameterValuesOf.get(secrets) ?? [])].filter((plaintext) =>
    isMaskOnlyPlaintext(secrets, plaintext)
  );
}

export function carryFreshNoEchoMark(
  from: RecordedSecretValues,
  to: RecordedSecretValues,
  plaintext: string
): void {
  if (!isMaskOnlyPlaintext(to, plaintext)) return;
  // Containment is not gated on freshness: derived Fn::Base64 needles are never fresh.
  if (containmentValuesOf.get(from)?.has(plaintext) === true) {
    sideSetOf(containmentValuesOf, to).add(plaintext);
  }
  if (freshNoEchoValuesOf.get(from)?.has(plaintext) === true) freshNoEchoSet(to).add(plaintext);
  if (noEchoParameterValuesOf.get(from)?.has(plaintext) === true) {
    sideSetOf(noEchoParameterValuesOf, to).add(plaintext);
  }
}

export function carryMaskOnlyMarks(from: RecordedSecretValues, to: RecordedSecretValues): void {
  for (const table of [freshNoEchoValuesOf, containmentValuesOf, noEchoParameterValuesOf]) {
    const marks = table.get(from);
    if (marks === undefined) continue;
    for (const plaintext of marks) {
      if (isMaskOnlyPlaintext(to, plaintext)) sideSetOf(table, to).add(plaintext);
    }
  }
}

export function isKnownSecretExpression(
  expression: string,
  secretExpressions: ReadonlySet<string>
): boolean {
  return isSecretExpressionByVerdictOrSpelling(expression) || secretExpressions.has(expression);
}

export function isSecretExpressionByVerdictOrSpelling(expression: string): boolean {
  return (
    expression.startsWith('{{resolve:secretsmanager:') ||
    expression.startsWith('{{resolve:ssm-secure:') ||
    isRecordedSecretExpression(expression)
  );
}
