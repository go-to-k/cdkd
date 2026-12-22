/**
 * IAM value lists are sets that services return in varying order; compare sorted copies, report
 * and write originals.
 */

import { hasPlainPrototype, nullPrototypeRecord } from '../utils/own-keys.js';

const UNORDERED_LIST_KEYS = new Set(['Action', 'NotAction', 'Resource', 'NotResource']);
const PRINCIPAL_KEYS = new Set(['Principal', 'NotPrincipal']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && hasPlainPrototype(value);

const isStatement = (value: unknown): boolean =>
  isRecord(value) && typeof value['Effect'] === 'string';

/** The `Effect` requirement excludes other `Statement` grammars such as WAFv2. */
export function isPolicyDocument(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || !Object.hasOwn(value, 'Statement')) return false;
  const statement = value['Statement'];
  return Array.isArray(statement)
    ? statement.length > 0 && statement.every(isStatement)
    : isStatement(statement);
}

export function sortPolicyValues(value: unknown, sortKey?: (s: string) => string): unknown {
  const isScalar = (el: unknown): el is string | number | boolean =>
    typeof el === 'string' || typeof el === 'number' || typeof el === 'boolean';
  if (!Array.isArray(value) || value.length < 2 || !value.every(isScalar)) return value;
  const keyed = (value as Array<string | number | boolean>).map((el) => {
    const json = JSON.stringify(el);
    return { el, json, k: typeof el === 'string' ? (sortKey ? sortKey(el) : el) : json };
  });
  keyed.sort((a, b) =>
    a.k < b.k ? -1 : a.k > b.k ? 1 : a.json < b.json ? -1 : a.json > b.json ? 1 : 0
  );
  return keyed.map((e) => e.el);
}

function mapRecord(
  value: Record<string, unknown>,
  fn: (key: string, member: unknown) => unknown
): Record<string, unknown> {
  const out = nullPrototypeRecord();
  for (const key of Object.keys(value)) out[key] = fn(key, value[key]);
  return out;
}

function canonicalStatement(statement: unknown): unknown {
  if (!isRecord(statement)) return statement;
  return mapRecord(statement, (key, member) => {
    if (UNORDERED_LIST_KEYS.has(key)) return sortPolicyValues(member);
    if (PRINCIPAL_KEYS.has(key))
      return isRecord(member) ? mapRecord(member, (_k, v) => sortPolicyValues(v)) : member;
    if (key === 'Condition' && isRecord(member)) {
      return mapRecord(member, (_op, block) =>
        isRecord(block) ? mapRecord(block, (_k, v) => sortPolicyValues(v)) : block
      );
    }
    return member;
  });
}

export function canonicalPolicyDocument(
  document: Record<string, unknown>
): Record<string, unknown> {
  return mapRecord(document, (key, member) => {
    if (key !== 'Statement') return member;
    return Array.isArray(member) ? member.map(canonicalStatement) : canonicalStatement(member);
  });
}
