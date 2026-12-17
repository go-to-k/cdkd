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
 * create-only or read-only one; the population test checks it).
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
