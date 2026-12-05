/**
 * Order-insensitive comparison of the unordered lists of an IAM policy
 * document, for EVERY policy document the drift comparator meets
 * (go-to-k/cdkd#7264, #7761).
 *
 * In IAM policy grammar the values of `Action` / `NotAction` / `Resource` /
 * `NotResource`, of each `Principal` / `NotPrincipal` key, and of a Condition
 * key (values ORed) are sets, so two orders of one list are the same policy.
 * Services return them in a varying order from one read to the next, so a
 * positional comparison reports an unchanged policy as drifted, and
 * `--revert` cannot make it stable (the next read may flip it again).
 * Measured instances:
 *
 * - go-to-k/cdkd#7264: CloudWatch Logs, both on `AWS::Logs::ResourcePolicy`
 *   `PolicyDocument` (a JSON string) and `AWS::Logs::LogGroup`
 *   `ResourcePolicyDocument` (an object), a two-service `Principal.Service`.
 * - go-to-k/cdkd#7761: IAM's `GetRole` on an `AWS::IAM::Role`
 *   `AssumeRolePolicyDocument`, a two-service `Principal.Service` in both
 *   orders across four back-to-back reads — a service go-to-k/cdkd#6852 had
 *   measured to keep the order as sent.
 *
 * A measured per-type list (the #7264 shape) therefore cannot close the class:
 * a reorder is intermittent, so a measurement that sees none proves nothing,
 * and the next unlisted holder phantom-drifts until a user hits it. Sorting a
 * set list cannot hide a change either — an element added, removed or
 * changed, and a duplicate (a list is never de-duplicated), still differ.
 * So the rule is decided by SHAPE, not by type: wherever two values the
 * comparator compares are both policy documents ({@link isPolicyDocument}), in
 * either form (a JSON string the comparator parses, or an object) and at any
 * depth (an inline `Policies[].PolicyDocument` included), it compares their
 * {@link canonicalPolicyDocument} copies. The statements' own order, and every
 * other list, stays as written.
 *
 * The verbatim-echo folds (`drift-verbatim-paths.ts`) sort the same lists
 * through the same helper ({@link sortPolicyValues}), so a document differing
 * by a fold AND a reorder is still one value.
 *
 * Comparison only: a difference is reported, `--revert`ed and `--accept`ed
 * with the ORIGINAL values.
 */

import { hasPlainPrototype, nullPrototypeRecord } from '../utils/own-keys.js';

const UNORDERED_LIST_KEYS = new Set(['Action', 'NotAction', 'Resource', 'NotResource']);
const PRINCIPAL_KEYS = new Set(['Principal', 'NotPrincipal']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && hasPlainPrototype(value);

const isStatement = (value: unknown): boolean =>
  isRecord(value) && typeof value['Effect'] === 'string';

/**
 * True when `value` is an IAM policy document: an object whose own
 * `Statement` is one statement or a non-empty list of them, each an object
 * with a string `Effect`. The `Effect` requirement keeps out other grammars
 * with a `Statement` member (a WAFv2 rule's `Statement` has none).
 */
export function isPolicyDocument(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || !Object.hasOwn(value, 'Statement')) return false;
  const statement = value['Statement'];
  return Array.isArray(statement)
    ? statement.length > 0 && statement.every(isStatement)
    : isStatement(statement);
}

/**
 * A list of scalars (strings, numbers, booleans) sorted (a copy) by
 * `sortKey` for a string, by its JSON form otherwise, ties by the JSON form;
 * anything else (a scalar, a list holding an object or `null`) as it is. The
 * one sort both the document comparison and the verbatim folds use. A list is
 * never de-duplicated.
 */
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

/**
 * A copy of a policy document with the unordered IAM-grammar lists of each
 * statement sorted; the statements' order and every other member unchanged.
 */
export function canonicalPolicyDocument(
  document: Record<string, unknown>
): Record<string, unknown> {
  return mapRecord(document, (key, member) => {
    if (key !== 'Statement') return member;
    return Array.isArray(member) ? member.map(canonicalStatement) : canonicalStatement(member);
  });
}
