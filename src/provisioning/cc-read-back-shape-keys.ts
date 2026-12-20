import { appliedModel } from './cc-patch-model.js';
import type { UpdateContext } from '../types/resource/contexts.js';
import type { JsonPatchOp } from './json-patch-generator.js';

/** One measured shape: the key that marks it, and the other shape's read-back keys. */
export interface CcReadBackShape {
  /** The top-level key a model of this shape holds (the live or the requested one). */
  readonly marker: string;
  /**
   * Top-level keys the read model fills for this shape as well, although they
   * belong to the other shape, and which the update handler sends verbatim.
   */
  readonly readBack: readonly string[];
}

/**
 * Per type: a setting with two mutually exclusive shapes whose Cloud Control
 * read model fills members of BOTH, and whose update handler sends those
 * members from the model on every update (go-to-k/cdkd#8730).
 *
 * Cloud Control applies an update patch on top of the model its read handler
 * returns, so such a member rides along on every update, also one that never
 * touches the setting, where CloudFormation hands the handler the template's
 * model, which lacks it:
 *
 * - `AWS::RDS::DBInstance`: an instance joined to an AWS Managed Microsoft AD
 *   directory (`Domain` + `DomainIAMRoleName`) reads back the directory's
 *   `DomainFqdn` and `DomainDnsIps: []`, the self-managed Active Directory
 *   members. The handler's `ModifyDBInstance` sends `DomainFqdn`, `DomainOu`,
 *   `DomainAuthSecretArn` and `DomainDnsIps` from the model unconditionally
 *   (and `Domain` / `DomainIAMRoleName` only when they change), so every
 *   update of a joined instance reached RDS as a self-managed join, refused
 *   for PostgreSQL ("Self-managed Active Directory isn't supported for engine
 *   'postgres'"): removing `Domain` or `DomainIAMRoleName`, an unrelated
 *   change, and the rollback that re-sent the previous values. With the
 *   undeclared members removed the handler sends no domain member unless one
 *   changed, and disables the membership when the template drops every one,
 *   as under CloudFormation.
 *
 *   `DomainIAMRoleName` is listed too: a removed role is KEPT by AWS (the
 *   handler sends no unchanged or removed member), so it stays in the read
 *   model, and a later removal of `Domain` left the request holding the role.
 *   The handler disables the membership only when the request holds no domain
 *   member, so the instance stayed joined while the deploy succeeded (the
 *   integ's drop-both phase); CloudFormation's model lacks the role and leaves
 *   the directory. The marker itself is never removed by this pass: an
 *   undeclared `Domain` (a join the template never made) is kept, so an
 *   unrelated update cannot disable it.
 *
 * A shape whose marker neither model holds (an instance with no directory, or
 * a self-managed join whose `Domain` is unset) is left alone, so a
 * self-managed join made outside the template is not disabled by an unrelated
 * update. A type joins by measurement, never by reading its schema.
 */
export const CC_READ_BACK_SHAPE_KEYS: Readonly<Record<string, readonly CcReadBackShape[]>> = {
  'AWS::RDS::DBInstance': [
    {
      marker: 'Domain',
      readBack: [
        'DomainAuthSecretArn',
        'DomainDnsIps',
        'DomainFqdn',
        'DomainIAMRoleName',
        'DomainOu',
      ],
    },
  ],
};

/** Whether `resourceType` has shapes in {@link CC_READ_BACK_SHAPE_KEYS}. */
export function hasCcReadBackShapeKeys(resourceType: string): boolean {
  return Object.hasOwn(CC_READ_BACK_SHAPE_KEYS, resourceType);
}

/**
 * Extend a non-empty Cloud Control update patch so the request model holds no
 * listed `readBack` key the template does not declare, when the live model or
 * the requested one (the patch applied to it) holds the shape's `marker`:
 * every op on or under such a key is dropped, and `remove /<key>` is added
 * when the live model holds a non-null value there.
 *
 * "Declared" is `desired`'s top-level keys on a deploy or rollback; on
 * `cdkd drift --revert` (`context.desiredFromAwsReadback`) `desired` is the
 * read-back baseline, which holds the keys, so it is the template's top-level
 * declarations (`declaredSetProperties` / `declaredEmptyProperties`).
 *
 * The live model comes from `readLiveModel`, the shared best-effort read; an
 * unreadable one leaves the patch as generated (the update then fails as it
 * did before). A result that would send nothing returns the patch unchanged.
 * Every other type, or nothing to change, returns the same array.
 */
export async function withCcReadBackShapeKeyRemovals(
  resourceType: string,
  patch: JsonPatchOp[],
  desired: Record<string, unknown>,
  readLiveModel: () => Promise<Record<string, unknown> | undefined>,
  context?: Pick<
    UpdateContext,
    'desiredFromAwsReadback' | 'declaredEmptyProperties' | 'declaredSetProperties'
  >
): Promise<JsonPatchOp[]> {
  if (patch.length === 0 || !hasCcReadBackShapeKeys(resourceType)) return patch;
  const live = await readLiveModel();
  if (live === undefined) return patch;
  const revert = context?.desiredFromAwsReadback === true;
  const declared = (key: string): boolean =>
    revert
      ? context?.declaredSetProperties?.has(key) === true ||
        context?.declaredEmptyProperties?.has(key) === true
      : Object.hasOwn(desired, key);
  const requested = appliedModel(live, patch);
  let out = patch;
  const extra: JsonPatchOp[] = [];
  for (const { marker, readBack } of CC_READ_BACK_SHAPE_KEYS[resourceType]!) {
    if (!holds(live, marker) && !holds(requested, marker)) continue;
    for (const key of readBack) {
      if (declared(key)) continue;
      out = out.filter((op) => !touchesTopLevelKey(op.path, key));
      // A null member is no value: Cloud Control's patch base may lack it.
      if (Object.hasOwn(live, key) && live[key] !== null)
        extra.push({ op: 'remove', path: `/${escapeJsonPointer(key)}` });
    }
  }
  if (out === patch && extra.length === 0) return patch;
  const result = [...out, ...extra];
  return result.length === 0 ? patch : result;
}

/** Whether `model` holds `key` with a value (`null` and `""` are no value). */
function holds(model: Record<string, unknown> | undefined, key: string): boolean {
  if (model === undefined || !Object.hasOwn(model, key)) return false;
  const value = model[key];
  return value !== null && value !== undefined && value !== '';
}

/** Whether a patch `path` is the top-level `key` or a path under it. */
function touchesTopLevelKey(path: string, key: string): boolean {
  const pointer = `/${escapeJsonPointer(key)}`;
  return path === pointer || path.startsWith(`${pointer}/`);
}

/** RFC 6901, as `json-patch-generator.ts` spells the paths it emits. */
function escapeJsonPointer(key: string): string {
  return key.replace(/~/g, '~0').replace(/\//g, '~1');
}
