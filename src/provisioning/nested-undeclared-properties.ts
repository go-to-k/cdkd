/** cfn-verdict: nested-undeclared-properties (dated in scripts/cfn-verdicts.ts, #8006) */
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

export interface NestedUndeclaredMember {
  readonly schemaPath: string;
  readonly member: string;
  readonly display: string;
}

export type ClosedObjectTable = ReadonlyMap<string, ReadonlySet<string>>;

const tableCache = new Map<string, ClosedObjectTable>();

function toTable(rows: Readonly<Record<string, readonly string[]>>): ClosedObjectTable {
  return new Map(Object.entries(rows).map(([path, members]) => [path, new Set(members)]));
}

export function enforcedClosedObjects(resourceType: string): ClosedObjectTable | undefined {
  const cached = tableCache.get(resourceType);
  if (cached) return cached;
  const hand = CFN_ENFORCED_NESTED_UNDECLARED_TYPES.has(resourceType)
    ? CLOSED_OBJECT_MEMBERS.get(resourceType)
    : undefined;
  const measured = CFN_REFUSED_CLOSED_OBJECT_MEMBERS.get(resourceType);
  if (hand === undefined && measured === undefined) return undefined;
  // Not `Object.assign`: a path spelled `__proto__` must stay a key.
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

function isIntrinsicBag(value: Record<string, unknown>): boolean {
  return Object.keys(value).some((key) => key === 'Ref' || key.startsWith('Fn::'));
}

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

export function findNestedUndeclaredMembers(
  resourceType: string,
  templateProperties: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined,
  table: ClosedObjectTable | undefined = enforcedClosedObjects(resourceType)
): NestedUndeclaredMember[] {
  if (!table || table.size === 0) return [];
  if (!isPlainObject(templateProperties) || isIntrinsicBag(templateProperties)) return [];
  const found: NestedUndeclaredMember[] = [];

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
      // An undecided `Fn::If` may select `AWS::NoValue`.
      if (selectDecided(child, conditions) === undefined) continue;
      if (resolvesToNoValue(child, conditions)) continue;
      const childPath = `${path}.${key}`;
      const childDisplay = `${display}.${key}`;
      if (members !== undefined && !members.has(key)) {
        found.push({ schemaPath: path, member: key, display: childDisplay });
        continue;
      }
      if (hasPathAtOrBelow(table, childPath)) visit(child, childPath, childDisplay, depth + 1);
    }
  };

  for (const [key, value] of Object.entries(templateProperties)) {
    if (hasPathAtOrBelow(table, key)) visit(value, key, key, 0);
  }
  return found;
}

function hasPathAtOrBelow(table: ClosedObjectTable, path: string): boolean {
  if (table.has(path)) return true;
  const prefix = `${path}.`;
  for (const key of table.keys()) if (key.startsWith(prefix)) return true;
  return false;
}

export type LiveClosedObjects = (resourceType: string) => Promise<ClosedObjectTable | undefined>;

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

export const liveRegistryClosedObjects: LiveClosedObjects = (resourceType) =>
  registryClosedObjects(resourceType, describeTypeWithThrottleRetry);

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

export interface NestedUndeclaredCandidate {
  readonly logicalId: string;
  readonly resourceType: string;
  readonly members: readonly NestedUndeclaredMember[];
}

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
