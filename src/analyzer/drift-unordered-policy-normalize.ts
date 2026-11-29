/**
 * Order-insensitive comparison of a policy document whose service returns its
 * unordered lists in a varying order (go-to-k/cdkd#7264).
 *
 * CloudWatch Logs returns a policy's multi-value lists in either order from
 * one read to the next, measured in us-east-1 on both of its policy stores:
 *
 * - `AWS::Logs::ResourcePolicy` `PolicyDocument`, a JSON STRING: after one
 *   `PutResourcePolicy`, `DescribeResourcePolicies` returned a two-element
 *   `Principal.Service` list in the template's order on some reads and sorted
 *   on others within 40 s, and Cloud Control's `GetResource` serves the same
 *   document. The comparator compares a string as a string, and the order
 *   passes in `drift-normalize.ts` never look inside one.
 * - `AWS::Logs::LogGroup` `ResourcePolicyDocument`, an OBJECT: Cloud Control
 *   read a two-service list in either order (3 of 9 reads one way, 6 the
 *   other, the `logs-resource-policy-drift-order` integ). The order passes
 *   sort only tag lists and id / ARN lists, and service principals and
 *   `logs:` actions are neither.
 *
 * Either way the deploy-time baseline held one order and a later read the
 * other, so `cdkd drift` reported the unchanged policy as drifted, and
 * `--revert` could not make it stable.
 *
 * In IAM policy grammar the values of `Action` / `NotAction` / `Resource` /
 * `NotResource`, of each `Principal` / `NotPrincipal` key, and of a Condition
 * key (values ORed) are sets, so two orders of one list are the same policy.
 * {@link canonicalPolicy} takes either form — a string is parsed, an object is
 * taken in its JSON form — and sorts exactly those lists (the statements' own
 * order, and every other list, stays as written); {@link policiesEqual}
 * compares the two sides' canonical forms through that one helper. A principal
 * or action added or removed still differs; so does a duplicate value, since a
 * list is never de-duplicated.
 *
 * Scope is a measured per-type list ({@link unorderedPolicyDriftKeys}), like
 * `drift-verbatim-paths.ts`'s, whose services were measured to keep the
 * `Action` / `Resource` / Condition order as sent (go-to-k/cdkd#6852) and
 * whose reorders stay compared strictly. `AWS::Logs::Destination`
 * `DestinationPolicy` is not listed either: two `Principal.AWS` account ids
 * came back in the submitted order on 16 of 16 reads, through both
 * `DescribeDestinations` and Cloud Control. Add a row only after a measured
 * readback that reorders.
 *
 * The comparison runs on canonical copies only: the comparator skips the key
 * when the canonical forms are equal, and on a difference it reports,
 * `--revert`s and `--accept`s the ORIGINAL values. A side that does not parse,
 * or is not a policy document (no `Statement`), is compared as before.
 */

import { hasPlainPrototype, nullPrototypeRecord } from '../utils/own-keys.js';

/**
 * Top-level properties, per resource type, holding a policy document (a JSON
 * string or an object) whose service returns its unordered lists in a
 * varying order.
 */
const UNORDERED_POLICY_DRIFT_KEYS: Readonly<Record<string, readonly string[]>> = {
  'AWS::Logs::ResourcePolicy': ['PolicyDocument'],
  'AWS::Logs::LogGroup': ['ResourcePolicyDocument'],
};

const NONE: readonly string[] = [];

/** The unordered-policy top-level keys of `resourceType`, or none. */
export function unorderedPolicyDriftKeys(resourceType: string | undefined): readonly string[] {
  return resourceType !== undefined && Object.hasOwn(UNORDERED_POLICY_DRIFT_KEYS, resourceType)
    ? UNORDERED_POLICY_DRIFT_KEYS[resourceType]!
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
 * Serialize with every object's keys in sorted order, so two forms of one
 * document key the same way whatever order or whitespace they used.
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
 * The document in its JSON form: a string parsed, an object round-tripped
 * through JSON (what state persists: an `undefined` member gone, a `Date` its
 * ISO string, an own `__proto__` key kept). `undefined` when it is neither.
 */
function jsonDocument(value: unknown): unknown {
  try {
    if (typeof value === 'string') return JSON.parse(value) as unknown;
    if (isRecord(value)) return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    // Not JSON (or not serializable): no document.
  }
  return undefined;
}

/**
 * The canonical serialization of a policy document — a JSON string or an
 * object — with its unordered IAM-grammar lists sorted; `undefined` when
 * `value` is not a JSON object with a `Statement`.
 */
export function canonicalPolicy(value: unknown): string | undefined {
  const document = jsonDocument(value);
  if (!isRecord(document) || !Object.hasOwn(document, 'Statement')) return undefined;
  return canonicalJson(
    mapRecord(document, (key, member) => {
      if (key !== 'Statement') return member;
      return Array.isArray(member) ? member.map(canonicalStatement) : canonicalStatement(member);
    })
  );
}

/**
 * True when both values are policy documents equal up to the order of their
 * unordered lists (and JSON formatting), in the SAME form (two strings or two
 * objects). False otherwise — including a string against an object, and a side
 * that is no policy document — which leaves the plain comparison to decide.
 */
export function policiesEqual(a: unknown, b: unknown): boolean {
  if ((typeof a === 'string') !== (typeof b === 'string')) return false;
  const left = canonicalPolicy(a);
  return left !== undefined && left === canonicalPolicy(b);
}
