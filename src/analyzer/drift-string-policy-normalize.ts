/**
 * Order-insensitive comparison of a policy document carried as a JSON STRING
 * (go-to-k/cdkd#7264).
 *
 * The drift comparator compares a string property as a string, and the order
 * passes in `drift-normalize.ts` never look inside one. CloudWatch Logs stores
 * an `AWS::Logs::ResourcePolicy` `PolicyDocument` and returns its multi-value
 * lists in either order from one read to the next (measured in us-east-1: one
 * `PutResourcePolicy`, then `DescribeResourcePolicies` returned a two-element
 * `Principal.Service` list in the template's order on some reads and sorted on
 * others within 40 s; Cloud Control's `GetResource` serves the same
 * document). The deploy-time baseline held one order and a later read the
 * other, so `cdkd drift` reported the unchanged policy as drifted, and
 * `--revert` could not make it stable.
 *
 * In IAM policy grammar the values of `Action` / `NotAction` / `Resource` /
 * `NotResource`, of each `Principal` / `NotPrincipal` key, and of a Condition
 * key (values ORed) are sets, so two orders of one list are the same policy.
 * {@link canonicalStringPolicy} parses the string and sorts exactly those
 * lists — the statements' own order, and every other list, stays as written —
 * and {@link stringPoliciesEqual} compares the two sides' canonical forms. A
 * principal or action added or removed still differs; so does a duplicate
 * value, since a list is never de-duplicated.
 *
 * Scope is a measured per-type list ({@link unorderedStringPolicyDriftKeys}),
 * like `drift-verbatim-paths.ts`'s, whose services were measured to keep the
 * `Action` / `Resource` / Condition order as sent (go-to-k/cdkd#6852) and
 * whose reorders stay compared strictly. Add a row only after a measured
 * readback that reorders.
 *
 * The comparison runs on parsed copies only: the comparator skips the key when
 * the canonical forms are equal, and on a difference it reports, `--revert`s
 * and `--accept`s the ORIGINAL strings. A side that is not a string, does not
 * parse, or is not a policy document (no `Statement`) is compared as a string,
 * as before.
 */

import { hasPlainPrototype, nullPrototypeRecord } from '../utils/own-keys.js';

/**
 * Top-level string properties, per resource type, holding a policy document
 * whose service returns its unordered lists in a varying order.
 */
const UNORDERED_STRING_POLICY_DRIFT_KEYS: Readonly<Record<string, readonly string[]>> = {
  'AWS::Logs::ResourcePolicy': ['PolicyDocument'],
};

const NONE: readonly string[] = [];

/** The string-policy top-level keys of `resourceType`, or none. */
export function unorderedStringPolicyDriftKeys(
  resourceType: string | undefined
): readonly string[] {
  return resourceType !== undefined &&
    Object.hasOwn(UNORDERED_STRING_POLICY_DRIFT_KEYS, resourceType)
    ? UNORDERED_STRING_POLICY_DRIFT_KEYS[resourceType]!
    : NONE;
}

const UNORDERED_LIST_KEYS = new Set(['Action', 'NotAction', 'Resource', 'NotResource']);
const PRINCIPAL_KEYS = new Set(['Principal', 'NotPrincipal']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && hasPlainPrototype(value);

/** A list of strings sorted; anything else (a scalar, a mixed list) as it is. */
function sortedStringList(value: unknown): unknown {
  if (!Array.isArray(value) || !value.every((el) => typeof el === 'string')) return value;
  return [...(value as string[])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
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
    if (UNORDERED_LIST_KEYS.has(key)) return sortedStringList(member);
    if (PRINCIPAL_KEYS.has(key))
      return isRecord(member) ? mapRecord(member, (_k, v) => sortedStringList(v)) : member;
    if (key === 'Condition' && isRecord(member)) {
      return mapRecord(member, (_op, block) =>
        isRecord(block) ? mapRecord(block, (_k, v) => sortedStringList(v)) : block
      );
    }
    return member;
  });
}

/**
 * Serialize with every object's keys in sorted order, so two parses of one
 * document key the same way whatever order or whitespace the strings used.
 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const bag = value as Record<string, unknown>;
    const entries = Object.keys(bag)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(bag[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * The canonical serialization of a policy document carried as a JSON string,
 * with its unordered IAM-grammar lists sorted; `undefined` when `value` is not
 * a string holding a JSON object with a `Statement`.
 */
export function canonicalStringPolicy(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let document: unknown;
  try {
    document = JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
  if (!isRecord(document) || !Object.hasOwn(document, 'Statement')) return undefined;
  return canonicalJson(
    mapRecord(document, (key, member) => {
      if (key !== 'Statement') return member;
      return Array.isArray(member) ? member.map(canonicalStatement) : canonicalStatement(member);
    })
  );
}

/**
 * True when both values are policy-document strings equal up to the order of
 * their unordered lists (and JSON formatting). False otherwise — including
 * when either side does not parse, which leaves the plain comparison to decide.
 */
export function stringPoliciesEqual(a: unknown, b: unknown): boolean {
  const left = canonicalStringPolicy(a);
  return left !== undefined && left === canonicalStringPolicy(b);
}
