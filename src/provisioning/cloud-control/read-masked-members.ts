import type { JsonPatchOp } from '../json-patch-generator.js';
import { isPlainObject, toPointer } from '../cc-patch-model.js';

export interface CcReadMaskedMember {
  readonly path: readonly string[];
  readonly placeholder: string;
}

/**
 * Read handlers return placeholders for these members, and a patch omitting the key sends the
 * placeholder to the service.
 */
export const CC_READ_MASKED_MEMBERS: ReadonlyMap<string, readonly CcReadMaskedMember[]> = new Map([
  [
    'AWS::EC2::VerifiedAccessTrustProvider',
    [{ path: ['OidcOptions', 'ClientSecret'], placeholder: 'REDACTED' }],
  ],
]);

function valueAt(bag: Readonly<Record<string, unknown>>, path: readonly string[]): unknown {
  let node: unknown = bag;
  for (const segment of path) {
    if (!isPlainObject(node)) return undefined;
    node = node[segment];
  }
  return node;
}

export function maskedMemberPaths(resourceType: string): ReadonlyArray<readonly string[]> {
  return (CC_READ_MASKED_MEMBERS.get(resourceType) ?? []).map((row) => row.path);
}

export function maskedPlaceholderPaths(
  resourceType: string,
  bag: Readonly<Record<string, unknown>>
): string[] {
  return (CC_READ_MASKED_MEMBERS.get(resourceType) ?? [])
    .filter((row) => valueAt(bag, row.path) === row.placeholder)
    .map((row) => row.path.join('.'));
}

export function isMaskedPlaceholderAt(
  resourceType: string,
  path: readonly string[],
  value: unknown
): boolean {
  return (CC_READ_MASKED_MEMBERS.get(resourceType) ?? []).some(
    (row) =>
      row.placeholder === value &&
      row.path.length === path.length &&
      row.path.every((segment, i) => segment === path[i])
  );
}

export function withDeclaredAtMaskedPlaceholders(
  resourceType: string,
  bag: Readonly<Record<string, unknown>>,
  declared: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  let out = bag as Record<string, unknown>;
  for (const row of CC_READ_MASKED_MEMBERS.get(resourceType) ?? []) {
    if (valueAt(out, row.path) !== row.placeholder) continue;
    const value = valueAt(declared, row.path);
    const put = (
      node: Readonly<Record<string, unknown>>,
      depth: number
    ): Record<string, unknown> => {
      const copy = { ...node };
      const segment = row.path[depth]!;
      if (depth < row.path.length - 1) {
        copy[segment] = put(node[segment] as Record<string, unknown>, depth + 1);
      } else if (value === undefined) delete copy[segment];
      else copy[segment] = structuredClone(value);
      return copy;
    };
    out = put(out, 0);
  }
  return out;
}

export function withoutMaskedPlaceholders<T extends Readonly<Record<string, unknown>> | undefined>(
  resourceType: string,
  live: T
): T {
  if (live === undefined) return live;
  let out = live as Readonly<Record<string, unknown>>;
  for (const row of CC_READ_MASKED_MEMBERS.get(resourceType) ?? []) {
    if (valueAt(out, row.path) !== row.placeholder) continue;
    const drop = (
      node: Readonly<Record<string, unknown>>,
      depth: number
    ): Record<string, unknown> => {
      const copy = { ...node };
      const segment = row.path[depth]!;
      if (depth === row.path.length - 1) delete copy[segment];
      else copy[segment] = drop(node[segment] as Record<string, unknown>, depth + 1);
      return copy;
    };
    out = drop(out, 0);
  }
  return out as T;
}

export function keysHoldingMaskedMembers(
  resourceType: string,
  desired: Readonly<Record<string, unknown>>
): string[] {
  const keys = new Set<string>();
  for (const row of CC_READ_MASKED_MEMBERS.get(resourceType) ?? []) {
    const value = valueAt(desired, row.path);
    if (value === undefined || value === row.placeholder) continue;
    keys.add(row.path[0]!);
  }
  return [...keys];
}

/**
 * Must run after all other patch corrections; a row's key must hold no create-only or read-only
 * member.
 */
export function withMaskedReadMembersResent(
  resourceType: string,
  patch: readonly JsonPatchOp[],
  desired: Readonly<Record<string, unknown>>
): JsonPatchOp[] {
  const keys = patch.length === 0 ? [] : keysHoldingMaskedMembers(resourceType, desired);
  if (keys.length === 0) return [...patch];
  const pointers = keys.map((key) => toPointer([key]));
  const rest = patch.filter(
    (op) => !pointers.some((p) => op.path === p || op.path.startsWith(`${p}/`))
  );
  return [
    ...rest,
    ...keys.map((key) => ({
      op: 'add' as const,
      path: toPointer([key]),
      value: structuredClone(desired[key]),
    })),
  ];
}
