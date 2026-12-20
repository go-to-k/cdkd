/**
 * go-to-k/cdkd#8696: a deprecated top-level key whose value Cloud Control's
 * read model reports under ANOTHER key, never under its own.
 *
 * Cloud Control applies an update patch to its READ model. A patch op on the
 * alias alone leaves the read-back key's copy of the old value in place, so
 * the handler keeps it: a removal of the alias changes nothing, and a new
 * alias value is added BESIDE the old one. CloudFormation hands the handler
 * the template's model, which holds no such copy. So a patch with an op on an
 * alias the previous template declared also re-states the read-back key from
 * the template: `remove` it when the template leaves it out, or `add` the
 * declared value when the template declares it and the patch has no op on
 * it. An alias newly declared has no old copy to clear, so its patch is sent
 * as is. The other way round, an op on the read-back key replaces the copy
 * that carried the alias's value, so a declared alias the patch leaves alone
 * is sent with it. A value AWS holds under the read-back key out of band (which
 * `cdkd drift` reports) goes with the re-statement.
 *
 * `removeReadBack` in `CC_TOP_LEVEL_REMOVALS` (go-to-k/cdkd#8643) is the
 * ledger's twin for two spellings of one current value: it acts on a `remove`
 * only, after a live read. A key the read model never reports under its own
 * name belongs here.
 *
 * The read-model omission guard (`cc-readback-omitted-removals.ts`) defers to
 * a row here: the removal does reach the handler, through the read-back key.
 *
 * A row joins by measurement only (us-east-1, Cloud Control A/B against a
 * CloudFormation deploy of the same templates):
 *
 * - `AWS::AutoScaling::AutoScalingGroup` `NotificationConfiguration`
 *   (`deprecatedProperties` in the registry schema) reads back as one entry of
 *   `NotificationConfigurations`. `remove /NotificationConfiguration` alone
 *   succeeded and AWS kept the notification; with `remove
 *   /NotificationConfigurations` it was deleted, as under CloudFormation. A
 *   changed singular value sent alone was added beside the old one; with the
 *   plural removed only the new one remained. With both keys declared, the
 *   read model holds the union, and re-sending the declared plural dropped
 *   the singular's entry, so a plural op alone also drops a singular still
 *   declared; sent with both keys, AWS held both. CloudFormation ended each of
 *   these with the template's notifications. A `remove` of the plural when
 *   the read model lacked it was accepted, so no read precedes it.
 *
 * Every other top-level `deprecatedProperties` entry of the registry is
 * classified in `tests/unit/provisioning/cc-read-model-aliases-population.test.ts`.
 */
import type { JsonPatchOp } from './json-patch-generator.js';

/** Per type: deprecated top-level key -> the top-level key its value reads back under. */
export const CC_READ_MODEL_ALIASES: ReadonlyMap<string, Readonly<Record<string, string>>> = new Map<
  string,
  Readonly<Record<string, string>>
>([
  [
    'AWS::AutoScaling::AutoScalingGroup',
    { NotificationConfiguration: 'NotificationConfigurations' },
  ],
]);

/** The key `property`'s value reads back under, when it is a measured alias. */
export function readModelAliasTarget(resourceType: string, property: string): string | undefined {
  const row = CC_READ_MODEL_ALIASES.get(resourceType);
  return row !== undefined && Object.hasOwn(row, property) ? row[property] : undefined;
}

/** Whether a patch `path` is the top-level `key` or a path under it. */
function touches(path: string, key: string): boolean {
  const pointer = `/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;
  return path === pointer || path.startsWith(`${pointer}/`);
}

/**
 * Extend a Cloud Control update patch so an op on a measured alias also
 * re-states the key its value reads back under (see the module comment).
 * `previous` and `desired` are the previous and current templates' resolved
 * properties, as the patch generator saw them. Every other patch is returned
 * as is.
 */
export function withCcReadModelAliasOps(
  resourceType: string,
  patch: JsonPatchOp[],
  previous: Readonly<Record<string, unknown>>,
  desired: Readonly<Record<string, unknown>>
): JsonPatchOp[] {
  const row = CC_READ_MODEL_ALIASES.get(resourceType);
  if (row === undefined) return patch;
  let result = patch;
  const pointer = (key: string): string => `/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;
  for (const [alias, readBack] of Object.entries(row)) {
    const onAlias = result.some((op) => touches(op.path, alias));
    const onReadBack = result.some((op) => touches(op.path, readBack));
    if (onAlias && !onReadBack && Object.hasOwn(previous, alias)) {
      result = [
        ...result,
        Object.hasOwn(desired, readBack)
          ? { op: 'add', path: pointer(readBack), value: desired[readBack] }
          : { op: 'remove', path: pointer(readBack) },
      ];
    } else if (onReadBack && !onAlias && Object.hasOwn(desired, alias)) {
      // The op replaces the read model's merged copy, which carried the
      // alias's value: send the declared alias with it.
      result = [...result, { op: 'add', path: pointer(alias), value: desired[alias] }];
    }
  }
  return result;
}
