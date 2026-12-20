import type { JsonPatchOp } from '../json-patch-generator.js';
import { isPlainObject, toPointer } from '../cc-patch-model.js';

/** One readable member a type's Cloud Control read handler returns masked. */
export interface CcReadMaskedMember {
  /** Property path segments from the top-level key down (objects only). */
  readonly path: readonly string[];
  /** The literal the read model holds in place of the value. */
  readonly placeholder: string;
}

/**
 * go-to-k/cdkd#8504: per type, members the schema leaves readable (not
 * write-only, so the #809 replay never re-adds them) but whose Cloud Control
 * read handler returns a placeholder instead of the value.
 *
 * Cloud Control applies an update patch onto its read model, so a patch that
 * leaves such a member's top-level key out sends the placeholder to the
 * service, which refuses it. CloudFormation hands its handler the template's
 * model, so its update carries the real value.
 *
 * - `AWS::EC2::VerifiedAccessTrustProvider`: `OidcOptions.ClientSecret` reads
 *   back as `REDACTED`, and `ModifyVerifiedAccessTrustProvider` refuses it
 *   ("Value of parameter ClientSecret in OidcOptions must contain only
 *   printable ascii characters and it can not be REDACTED"), so every update
 *   of a trust provider declaring `OidcOptions` failed, a Tags-only one
 *   included. Re-adding the declared `OidcOptions` beside the change succeeds
 *   (measured, us-east-1).
 *
 * Rows are measured. Readable members named like a secret in other
 * Cloud Control-routed schemas (`AWS::DirectConnect::*VirtualInterface`
 * `BgpPeers[].AuthKey`, `AWS::Invoicing::ProcurementPortalPreference`
 * `TestEnvPreference.ProcurementPortalSharedSecret`) need resources an
 * account cannot create on its own, so they stay unmeasured.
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

/**
 * go-to-k/cdkd#8506: the type's masked members as segment paths. Every reader
 * of the read model takes them from here: `cdkd drift` (and `cdkd import`'s
 * reconcile, the post-revert check, the unsettled convergence) leaves them
 * uncompared through `CloudControlProvider.getDriftUnknownPaths`, and
 * `drift --revert` sends the template's value there, as for a write-only one.
 */
export function maskedMemberPaths(resourceType: string): ReadonlyArray<readonly string[]> {
  return (CC_READ_MASKED_MEMBERS.get(resourceType) ?? []).map((row) => row.path);
}

/** The dotted paths of the type's masked members that `bag` holds as the placeholder. */
export function maskedPlaceholderPaths(
  resourceType: string,
  bag: Readonly<Record<string, unknown>>
): string[] {
  return (CC_READ_MASKED_MEMBERS.get(resourceType) ?? [])
    .filter((row) => valueAt(bag, row.path) === row.placeholder)
    .map((row) => row.path.join('.'));
}

/**
 * Whether `value`, read at `path` (segments from the top-level key), is the
 * type's placeholder for a masked member: no value, so never compared,
 * substituted or recorded as the one AWS holds.
 */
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

/**
 * `bag` (built from a read model) with each masked member that holds its
 * placeholder set back to `declared`'s value there, or dropped when
 * `declared` holds none: a record never stores the placeholder as AWS's
 * value. Copies only the objects on the way; `bag` by identity when nothing
 * changed.
 */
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

/**
 * `live` (a read model) without each masked member holding its placeholder,
 * copying only the objects on the way; `live` by identity when none does. A
 * comparison then treats the member as one the read model omits: unjudged.
 */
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

/**
 * The top-level keys whose desired value holds a real value at one of the
 * type's masked members: an update must send each whole, or Cloud Control
 * sends the read model's placeholder in its place. A desired value equal to
 * the placeholder is no value (a `drift --revert` bag is the read model), so
 * it never selects its key.
 */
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
 * `patch` with every key {@link keysHoldingMaskedMembers} names written whole
 * from `desired`: its own ops (whole or nested) are replaced by one `add`, and
 * a key the patch left out is added beside the change. A patch that writes
 * nothing is returned as it is: nothing is sent then. It runs after every
 * other correction, so a row's key must hold no member those carry (a
 * create-only or read-only one; the population test checks it). The whole
 * `add` also replaces the declared-leaf re-send of an unsettled key
 * (go-to-k/cdkd#8716), so such a key drops members AWS filled in beside it.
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
