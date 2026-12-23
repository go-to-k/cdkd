/** Add a row only by measurement against CloudFormation. */
import type { JsonPatchOp } from './json-patch-generator.js';

export const CC_READ_MODEL_ALIASES: ReadonlyMap<string, Readonly<Record<string, string>>> = new Map<
  string,
  Readonly<Record<string, string>>
>([
  [
    'AWS::AutoScaling::AutoScalingGroup',
    { NotificationConfiguration: 'NotificationConfigurations' },
  ],
]);

export function readModelAliasTarget(resourceType: string, property: string): string | undefined {
  const row = CC_READ_MODEL_ALIASES.get(resourceType);
  return row !== undefined && Object.hasOwn(row, property) ? row[property] : undefined;
}

/**
 * `live` with a value AWS reads back under its list spelling put back under the singular one. A
 * longer list holds entries that the singular never declared, so it says nothing.
 */
export function withAliasesRead<T extends Record<string, unknown> | undefined>(
  resourceType: string,
  live: T
): T {
  const row = CC_READ_MODEL_ALIASES.get(resourceType);
  if (row === undefined || live === undefined) return live;
  const out: Record<string, unknown> = { ...live };
  for (const [alias, readBack] of Object.entries(row)) {
    const list = live[readBack];
    if (live[alias] === undefined && Array.isArray(list) && list.length === 1) out[alias] = list[0];
  }
  return out as T;
}

function touches(path: string, key: string): boolean {
  const pointer = `/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;
  return path === pointer || path.startsWith(`${pointer}/`);
}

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
      // AWS's model lacks the alias, so an op below it would have no parent.
      const whole = Object.hasOwn(desired, alias)
        ? [
            ...result.filter((op) => !touches(op.path, alias)),
            { op: 'add' as const, path: pointer(alias), value: desired[alias] },
          ]
        : result;
      result = [
        ...whole,
        Object.hasOwn(desired, readBack)
          ? { op: 'add', path: pointer(readBack), value: desired[readBack] }
          : { op: 'remove', path: pointer(readBack) },
      ];
    } else if (onReadBack && !onAlias && Object.hasOwn(desired, alias)) {
      result = [...result, { op: 'add', path: pointer(alias), value: desired[alias] }];
    }
  }
  return result;
}
