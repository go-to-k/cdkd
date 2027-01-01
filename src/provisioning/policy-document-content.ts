/**
 * `unusable` (permanent failures only) settles the journal entry without deleting; anything else
 * must be `retry` so the entry is kept.
 */
import { isMarkedNonRetryable } from '../deployment/retryable-errors.js';

/** Must match `SECRET_MASK` in src/deployment/secret-redaction. */
const MASK = '***';

const PERMANENT_CDKD_CODES: ReadonlySet<string> = new Set(['ROLLBACK_SECRET_TOKEN_SCAN_MISMATCH']);

/**
 * Permanent only when marked non-retryable: the unmarked nested-child region refusal is fixed by
 * re-running from the parent.
 */
const MARKED_PERMANENT_CODE_PREFIXES: readonly string[] = [
  'INTRINSIC_RESOLUTION_REFUSAL',
  'ROLLBACK_SECRET_REGION_AMBIGUOUS',
];

const NOT_FOUND_ERROR_NAMES: ReadonlySet<string> = new Set([
  'ResourceNotFoundException',
  'ParameterNotFound',
  'ParameterVersionNotFound',
]);

export type AttemptedPolicyDocument =
  | { kind: 'document'; document: unknown }
  | { kind: 'retry'; errorName: string }
  | { kind: 'unusable'; why: string };

export function holdsUnresolvedValue(document: unknown): boolean {
  let root = document;
  if (typeof document === 'string') {
    try {
      root = JSON.parse(document) as unknown;
    } catch {
      root = document;
    }
  }
  const walk = (v: unknown): boolean => {
    if (typeof v === 'string') return v === MASK || v.includes('{{resolve:');
    if (Array.isArray(v)) return v.some(walk);
    if (v !== null && typeof v === 'object') return Object.values(v).some(walk);
    return false;
  };
  return walk(root);
}

export function isPermanentResolutionError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current != null; depth++) {
    const e = current as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
    if (typeof e.name === 'string' && NOT_FOUND_ERROR_NAMES.has(e.name)) return true;
    if (typeof e.code === 'string') {
      if (PERMANENT_CDKD_CODES.has(e.code)) return true;
      const code = e.code;
      if (
        MARKED_PERMANENT_CODE_PREFIXES.some((p) => code.startsWith(p)) &&
        // Check the mark on the link whose code matched: a marked wrapper must not make a fixable
        // refusal permanent.
        isMarkedNonRetryable(current)
      ) {
        return true;
      }
    }
    if (typeof e.message === 'string' && e.message.startsWith('Dynamic reference: ')) return true;
    current = e.cause;
  }
  return false;
}

/** Never log the error's message, only its name. */
function errorName(error: unknown): string {
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === 'string' && /^[\w.-]{1,128}$/.test(name) ? name : 'error';
}

export async function attemptedPolicyDocument(
  recorded: unknown,
  resolve: (() => Promise<unknown>) | undefined
): Promise<AttemptedPolicyDocument> {
  let document = recorded;
  if (resolve) {
    try {
      document = await resolve();
    } catch (error) {
      return isPermanentResolutionError(error)
        ? { kind: 'unusable', why: 'a secret it references does not exist or cannot be used' }
        : { kind: 'retry', errorName: errorName(error) };
    }
  }
  const usable =
    (typeof document === 'string' && document.length > 0) ||
    (document !== null && typeof document === 'object');
  if (!usable) return { kind: 'unusable', why: 'no policy document it attempted is recorded' };
  if (holdsUnresolvedValue(document)) {
    return {
      kind: 'unusable',
      why: 'its policy document still holds a secret reference or masked value',
    };
  }
  return { kind: 'document', document };
}

const ACCOUNT_ID = /^\d{12}$/;
const ACCOUNT_ROOT_ARN = /^arn:([a-z-]+):iam::(\d{12}):root$/;
const LIST_KEYS = ['Action', 'NotAction', 'Resource', 'NotResource'];
const PRINCIPAL_KEYS = ['Principal', 'NotPrincipal'];

function unwrapSingle(value: unknown): unknown {
  return Array.isArray(value) && value.length === 1 ? value[0] : value;
}

export function accountKey(value: unknown, partition?: string): unknown {
  if (typeof value !== 'string') return value;
  if (ACCOUNT_ID.test(value)) {
    return partition === undefined ? `account:${value}` : `account:${partition}:${value}`;
  }
  const m = ACCOUNT_ROOT_ARN.exec(value);
  if (!m) return `principal:${value}`;
  return partition === undefined ? `account:${m[2]}` : `account:${m[1]}:${m[2]}`;
}

const ANYONE = 'anyone:*';

/** Services return the principals of a list in any order, which can change between two reads. */
function inOneOrder(value: unknown): unknown {
  return Array.isArray(value) && value.every((v) => typeof v === 'string')
    ? [...value].sort()
    : value;
}

function normalizePrincipal(principal: unknown, partition: string | undefined): unknown {
  if (principal === '*') return ANYONE;
  if (typeof principal === 'string') return `principal:${principal}`;
  if (principal === null || typeof principal !== 'object' || Array.isArray(principal)) {
    return principal;
  }
  const keys = Object.keys(principal);
  if (
    keys.length === 1 &&
    keys[0] === 'AWS' &&
    unwrapSingle((principal as Record<string, unknown>)['AWS']) === '*'
  ) {
    return ANYONE;
  }
  // Null prototype: a `__proto__` key must stay an own key.
  const out = Object.create(null) as Record<string, unknown>;
  for (const [key, raw] of Object.entries(principal as Record<string, unknown>)) {
    const value =
      key === 'AWS'
        ? Array.isArray(raw)
          ? raw.map((v) => accountKey(v, partition))
          : accountKey(raw, partition)
        : raw;
    out[key] = unwrapSingle(inOneOrder(value));
  }
  return out;
}

function normalizeStatement(statement: unknown, partition: string | undefined): unknown {
  if (statement === null || typeof statement !== 'object' || Array.isArray(statement)) {
    return statement;
  }
  const out: Record<string, unknown> = { ...(statement as Record<string, unknown>) };
  for (const key of LIST_KEYS) {
    if (Object.prototype.hasOwnProperty.call(out, key)) out[key] = unwrapSingle(out[key]);
  }
  for (const key of PRINCIPAL_KEYS) {
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      out[key] = normalizePrincipal(out[key], partition);
    }
  }
  // S3 accepts `"allow"` and stores `"Allow"`.
  const effect = out['Effect'];
  if (typeof effect === 'string') {
    const lower = effect.toLowerCase();
    if (lower === 'allow') out['Effect'] = 'Allow';
    else if (lower === 'deny') out['Effect'] = 'Deny';
  }
  if (Object.prototype.hasOwnProperty.call(out, 'Condition')) {
    out['Condition'] = normalizeConditionValues(out['Condition']);
  }
  return out;
}

/** S3 returns number and boolean condition values as their `String()` form. */
function normalizeConditionValues(condition: unknown): unknown {
  if (condition === null || typeof condition !== 'object' || Array.isArray(condition)) {
    return condition;
  }
  const scalar = (v: unknown): unknown =>
    typeof v === 'number' || typeof v === 'boolean' ? String(v) : v;
  // Null prototype: a `__proto__` key must stay an own key.
  const out = Object.create(null) as Record<string, unknown>;
  for (const [operator, block] of Object.entries(condition as Record<string, unknown>)) {
    if (block === null || typeof block !== 'object' || Array.isArray(block)) {
      out[operator] = block;
      continue;
    }
    const values = Object.create(null) as Record<string, unknown>;
    for (const [key, value] of Object.entries(block as Record<string, unknown>)) {
      values[key] = Array.isArray(value) ? value.map(scalar) : scalar(value);
    }
    out[operator] = values;
  }
  return out;
}

function canonicalJson(value: unknown): string {
  const sortKeys = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (v !== null && typeof v === 'object') {
      // Null prototype: a `__proto__` key must stay an own key.
      const out = Object.create(null) as Record<string, unknown>;
      for (const key of Object.keys(v).sort()) {
        out[key] = sortKeys((v as Record<string, unknown>)[key]);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(sortKeys(value));
}

export function policyContentKey(document: unknown, partition?: string): string {
  let value = document;
  if (typeof document === 'string') {
    try {
      value = JSON.parse(document) as unknown;
    } catch {
      return `raw:${document}`;
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const doc = { ...(value as Record<string, unknown>) };
    if (Object.prototype.hasOwnProperty.call(doc, 'Statement')) {
      const statements = Array.isArray(doc['Statement']) ? doc['Statement'] : [doc['Statement']];
      doc['Statement'] = statements.map((statement) => normalizeStatement(statement, partition));
    }
    value = doc;
  }
  return canonicalJson(value);
}
