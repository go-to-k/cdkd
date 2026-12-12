/**
 * Pre-flight rule: a NESTED object must not carry a member its closed schema
 * object does not have (issue [#7944](https://github.com/go-to-k/cdkd/issues/7944),
 * the nested half of [#7573](https://github.com/go-to-k/cdkd/issues/7573)).
 *
 * CloudFormation refuses such a template: early validation of a CREATE change
 * set (`Unsupported property [X]` at the nested path), the resource handler's
 * model validation (`Model validation failed (#: extraneous key [X] is not
 * permitted)`), or, for a type with no registry handler, CloudFormation's own
 * property check (`Encountered unsupported property X`). cdkd's SDK providers
 * forwarded what they recognised: an `AWS::Route53::RecordSetGroup` record
 * with `AZAffinity` (a member of `AWS::Route53::RecordSet` only) was created
 * with it live. Checked beside the top-level rule in
 * `validateUndeclaredProperties`, so both refusals arrive in one error.
 *
 * cfn-verdict: nested-undeclared-properties (dated in scripts/cfn-verdicts.ts, #8006)
 *
 * ## Refuse only what CloudFormation refuses
 *
 * - Only an object at a path whose schema object is CLOSED
 *   (`closed-object-members.ts`) is checked; a map or a free-form object
 *   (policy documents, `Variables`, string-keyed maps) never is.
 * - Values are read as CloudFormation resolves them before validating: an
 *   `Fn::If` whose condition this deploy decides is followed into the selected
 *   branch, a member resolving to `AWS::NoValue` is absent, and an object
 *   holding a `Ref` / `Fn::*` key, or an undecided `Fn::If`, is unknown and
 *   skipped.
 * - {@link CFN_ENFORCED_NESTED_UNDECLARED_TYPES} gates the check per type
 *   (the 154 schema-fixture types, #7944 / #7949); for every registry type,
 *   `CFN_REFUSED_CLOSED_OBJECT_MEMBERS` adds each closed path where a CREATE
 *   change set refused an undeclared member (#8099).
 * - The snapshot only NOMINATES a member: it is refused only when the type's
 *   LIVE registry schema has the same closed object without it, the top-level
 *   rule's confirmation (a failed read, or a path the live schema leaves open
 *   or lacks, refuses nothing).
 */
import { safeMsg } from '../utils/display-safe.js';
import { getLogger } from '../utils/logger.js';
import { extractClosedObjectMembers } from './closed-object-members.js';
import {
  CFN_REFUSED_CLOSED_OBJECT_MEMBERS,
  CLOSED_OBJECT_MEMBERS,
} from './closed-object-members.generated.js';
import { describeTypeWithThrottleRetry } from './describe-type.js';
import { decodePathTrie } from './path-trie.js';
import { resolvesToNoValue } from './top-level-required.js';
import { CFN_ENFORCED_NESTED_UNDECLARED_TYPES } from './undeclared-properties-measured.js';
import { hasOwnKey } from '../utils/own-keys.js';

export { CFN_ENFORCED_NESTED_UNDECLARED_TYPES };

/** One nested member a closed schema object does not declare. */
export interface NestedUndeclaredMember {
  /** The schema path of the object holding it, array-transparent: `RecordSets`. */
  readonly schemaPath: string;
  /** The member's own name: `AZAffinity`. */
  readonly member: string;
  /** Where it sits in the template, array elements indexed: `RecordSets[0].AZAffinity`. */
  readonly display: string;
}

/** Per array-transparent path, the members its closed object may carry. */
export type ClosedObjectTable = ReadonlyMap<string, ReadonlySet<string>>;

const tableCache = new Map<string, ClosedObjectTable>();

/** Parse one type's generated row into a table. */
function toTable(rows: Readonly<Record<string, readonly string[]>>): ClosedObjectTable {
  return new Map(Object.entries(rows).map(([path, members]) => [path, new Set(members)]));
}

/**
 * The checked table for a type: the snapshot's closed objects for a type in
 * {@link CFN_ENFORCED_NESTED_UNDECLARED_TYPES}, then, for a path that table
 * lacks, each closed path the registry-wide change-set measurement refused
 * (`CFN_REFUSED_CLOSED_OBJECT_MEMBERS`, #8099); `undefined` when neither has
 * a row.
 */
export function enforcedClosedObjects(resourceType: string): ClosedObjectTable | undefined {
  const cached = tableCache.get(resourceType);
  if (cached) return cached;
  const hand = CFN_ENFORCED_NESTED_UNDECLARED_TYPES.has(resourceType)
    ? CLOSED_OBJECT_MEMBERS.get(resourceType)
    : undefined;
  const measured = CFN_REFUSED_CLOSED_OBJECT_MEMBERS.get(resourceType);
  if (hand === undefined && measured === undefined) return undefined;
  // Entries, never `Object.assign`: a path spelled `__proto__` stays a key.
  const handRows = (raw: string | undefined): Array<[string, readonly string[]]> =>
    raw === undefined ? [] : Object.entries(JSON.parse(raw) as Record<string, string[]>);
  const measuredRows = measured === undefined ? [] : decodePathTrie<readonly string[]>(measured);
  const table: ClosedObjectTable = new Map(
    [...measuredRows, ...handRows(hand)].map(([path, members]) => [path, new Set(members)])
  );
  tableCache.set(resourceType, table);
  return table;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An object holding a `Ref` / `Fn::*` key resolves as that intrinsic. */
function isIntrinsicBag(value: Record<string, unknown>): boolean {
  return Object.keys(value).some((key) => key === 'Ref' || key.startsWith('Fn::'));
}

/**
 * Follow `Fn::If` chains this deploy decides to the value CloudFormation
 * validates; `undefined` for an undecided or malformed one.
 */
function selectDecided(
  value: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined
): unknown {
  let current = value;
  for (let hops = 0; hops < 64; hops++) {
    if (!isPlainObject(current) || !hasOwnKey(current, 'Fn::If')) return current;
    if (Object.keys(current).length !== 1) return undefined;
    const args = current['Fn::If'];
    if (!Array.isArray(args) || args.length !== 3 || typeof args[0] !== 'string') return undefined;
    if (conditions === undefined || !hasOwnKey(conditions, args[0])) return undefined;
    const verdict = conditions[args[0]];
    if (typeof verdict !== 'boolean') return undefined;
    current = verdict ? args[1] : args[2];
  }
  return undefined;
}

/**
 * Every member of this resource's nested objects that the closed schema
 * object at its path does not declare, in template order. `table` defaults to
 * {@link enforcedClosedObjects}; tests pass their own to reach every shape.
 */
export function findNestedUndeclaredMembers(
  resourceType: string,
  templateProperties: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined,
  table: ClosedObjectTable | undefined = enforcedClosedObjects(resourceType)
): NestedUndeclaredMember[] {
  if (!table || table.size === 0) return [];
  if (!isPlainObject(templateProperties) || isIntrinsicBag(templateProperties)) return [];
  const found: NestedUndeclaredMember[] = [];

  /** `value` sits at schema path `path` (array-transparent), displayed as `display`. */
  const visit = (raw: unknown, path: string, display: string, depth: number): void => {
    if (depth > 64) return;
    const value = selectDecided(raw, conditions);
    if (Array.isArray(value)) {
      value.forEach((element, i) => visit(element, path, `${display}[${i}]`, depth + 1));
      return;
    }
    if (!isPlainObject(value) || isIntrinsicBag(value)) return;
    const members = table.get(path);
    for (const [key, child] of Object.entries(value)) {
      // An `Fn::If` this deploy does not decide may select `AWS::NoValue`.
      if (selectDecided(child, conditions) === undefined) continue;
      if (resolvesToNoValue(child, conditions)) continue;
      const childPath = `${path}.${key}`;
      const childDisplay = `${display}.${key}`;
      if (members !== undefined && !members.has(key)) {
        found.push({ schemaPath: path, member: key, display: childDisplay });
        continue;
      }
      // Descend only where a deeper closed object can sit: a map's values are
      // keyed by data, so a path is walked only when the table names it or
      // something beneath it.
      if (hasPathAtOrBelow(table, childPath)) visit(child, childPath, childDisplay, depth + 1);
    }
  };

  for (const [key, value] of Object.entries(templateProperties)) {
    if (hasPathAtOrBelow(table, key)) visit(value, key, key, 0);
  }
  return found;
}

/** Whether `table` lists `path` or a path beneath it. */
function hasPathAtOrBelow(table: ClosedObjectTable, path: string): boolean {
  if (table.has(path)) return true;
  const prefix = `${path}.`;
  for (const key of table.keys()) if (key.startsWith(prefix)) return true;
  return false;
}

/**
 * Reads a type's LIVE closed objects, or `undefined` when it cannot (no
 * permission, an emulator, a throttle that outlasted the retries, an
 * unparsable body).
 */
export type LiveClosedObjects = (resourceType: string) => Promise<ClosedObjectTable | undefined>;

/**
 * The closed objects of a `DescribeType` `Schema` body, parsed by the same
 * function that wrote the snapshot, or `undefined`.
 */
export function parseSchemaClosedObjects(
  schema: string | undefined
): ClosedObjectTable | undefined {
  if (typeof schema !== 'string') return undefined;
  try {
    const rows = extractClosedObjectMembers(JSON.parse(schema));
    return rows === undefined ? undefined : toTable(rows);
  } catch {
    return undefined;
  }
}

/**
 * The default {@link LiveClosedObjects}: `DescribeType` through the shared
 * throttle-aware limiter. Every failure is a doubt, logged at debug.
 */
export const liveRegistryClosedObjects: LiveClosedObjects = (resourceType) =>
  registryClosedObjects(resourceType, describeTypeWithThrottleRetry);

/**
 * {@link liveRegistryClosedObjects} reading through `describe`, so one
 * pre-flight shares a type's single `DescribeType` with the top-level check.
 */
export async function registryClosedObjects(
  resourceType: string,
  describe: (resourceType: string) => Promise<{ Schema?: string | undefined }>
): Promise<ClosedObjectTable | undefined> {
  try {
    const out = await describe(resourceType);
    const table = parseSchemaClosedObjects(out.Schema);
    if (table === undefined) {
      getLogger().debug(
        safeMsg`No readable registry schema for ${resourceType}; not refusing its nested members`
      );
    }
    return table;
  } catch (error) {
    getLogger().debug(
      safeMsg`DescribeType ${resourceType} failed (${error instanceof Error ? error.name : typeof error}); not refusing its nested members`
    );
    return undefined;
  }
}

/** One resource's nominated nested members. */
export interface NestedUndeclaredCandidate {
  readonly logicalId: string;
  readonly resourceType: string;
  readonly members: readonly NestedUndeclaredMember[];
}

/**
 * Keep only the members the live schema's closed object at the same path
 * also lacks. A type whose schema cannot be read keeps none, and so does a
 * path the live schema leaves open or does not have.
 */
export async function confirmNestedUndeclaredMembers(
  candidates: readonly NestedUndeclaredCandidate[],
  liveClosedObjects: LiveClosedObjects
): Promise<NestedUndeclaredCandidate[]> {
  const types = [...new Set(candidates.map((c) => c.resourceType))];
  const live = new Map(
    await Promise.all(types.map(async (type) => [type, await liveClosedObjects(type)] as const))
  );
  const confirmed: NestedUndeclaredCandidate[] = [];
  for (const candidate of candidates) {
    const table = live.get(candidate.resourceType);
    if (table === undefined) continue;
    const members = candidate.members.filter(
      (m) => table.get(m.schemaPath)?.has(m.member) === false
    );
    if (members.length > 0) confirmed.push({ ...candidate, members });
  }
  return confirmed;
}
