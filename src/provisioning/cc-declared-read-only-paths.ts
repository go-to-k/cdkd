/**
 * CloudFormation ignores read-only template values (except CFN_APPLIED_READ_ONLY_PATHS) but Cloud
 * Control refuses patches naming them: drop from both sides.
 */
import { isDeepStrictEqual } from 'node:util';
import { displayIdent } from '../utils/display-safe.js';
import { ProvisioningError } from '../utils/error-handler.js';

/**
 * Read-only in the schema yet applied by CloudFormation; Cloud Control refuses them, so a change
 * must fail rather than be dropped.
 */
export const CFN_APPLIED_READ_ONLY_PATHS: ReadonlyMap<string, readonly string[]> = new Map([
  ['AWS::DLM::LifecyclePolicy', ['PolicyDetails.CrossRegionCopyConfiguration']],
]);

export function changedCfnAppliedReadOnlyPaths(
  resourceType: string,
  previous: Record<string, unknown>,
  desired: Record<string, unknown>
): string[] {
  return (CFN_APPLIED_READ_ONLY_PATHS.get(resourceType) ?? []).filter((path) => {
    const at = path.split('.');
    return !isDeepStrictEqual(valueAt(previous, at), valueAt(desired, at));
  });
}

export function refuseUndeliverableReadOnlyChange(
  resourceType: string,
  logicalId: string,
  physicalId: string,
  [previous, desired]: readonly [Record<string, unknown>, Record<string, unknown>]
): void {
  const undeliverable = changedCfnAppliedReadOnlyPaths(resourceType, previous, desired);
  if (undeliverable.length === 0) return;
  throw new ProvisioningError(
    `Failed to update resource ${logicalId}: ${undeliverable.join(', ')} changed, ` +
      'and Cloud Control refuses to update it (the schema marks it read-only) although ' +
      'CloudFormation applies it, so it cannot be changed in place on this route. ' +
      `To apply the value, recreate the resource with it (--replace-resource ${displayIdent(logicalId)})`,
    resourceType,
    logicalId,
    physicalId
  );
}

/** Nested values may be shared with the caller: replace with pruned copies, never mutate. */
export function dropDeclaredReadOnlyPaths(
  bags: ReadonlyArray<Record<string, unknown>>,
  readOnlyPaths: readonly string[] | undefined,
  refuseFor?: { resourceType: string; logicalId: string; physicalId: string },
  keepEmptied: (at: readonly string[]) => boolean = () => false
): boolean {
  if (refuseFor && bags.length === 2) {
    const { resourceType, logicalId, physicalId } = refuseFor;
    refuseUndeliverableReadOnlyChange(resourceType, logicalId, physicalId, [bags[0]!, bags[1]!]);
  }
  if (readOnlyPaths === undefined || readOnlyPaths.length === 0) return false;
  const originals = bags.map((bag) => ({ ...bag }));
  let changed = false;
  bags.forEach((bag, index) => {
    const heldElsewhere = (at: readonly string[]): boolean =>
      keepEmptied(at) ||
      originals.some((other, i) => i !== index && valueAt(other, at) !== undefined);
    for (const path of readOnlyPaths as readonly string[]) {
      const segments: string[] = path.split('.');
      const head = segments[0]!;
      if (!Object.hasOwn(bag, head)) continue;
      if (segments.length === 1) {
        delete bag[head];
        changed = true;
        continue;
      }
      const pruned = withoutPath(bag[head], segments.slice(1), [head], heldElsewhere);
      if (pruned === bag[head]) continue;
      changed = true;
      if (pruned === EMPTIED) delete bag[head];
      else bag[head] = pruned;
    }
  });
  return changed;
}

const EMPTIED: unique symbol = Symbol('emptied');

/**
 * An emptied object stays `{}` if the other bag holds it, or a member removal becomes a
 * whole-object removal.
 */
function withoutPath(
  value: unknown,
  segments: readonly string[],
  at: readonly string[],
  keep: (at: readonly string[]) => boolean
): unknown {
  const [key, ...rest] = segments as [string, ...string[]];
  if (key === '*' && rest.length > 0 && Array.isArray(value)) {
    const elements = value.map((item) => withoutPath(item, rest, [...at, key], keep));
    if (elements.every((item, index) => item === value[index])) return value;
    const emptied = elements.every((item) => item === EMPTIED);
    return emptied && !keep(at) ? EMPTIED : elements.map((item) => (item === EMPTIED ? {} : item));
  }
  if (!isPlainObject(value)) return value;
  if (!Object.hasOwn(value, key)) return value;
  const inner = rest.length === 0 ? EMPTIED : withoutPath(value[key], rest, [...at, key], keep);
  if (inner === value[key]) return value;
  const copy: Record<string, unknown> = { ...value };
  if (inner === EMPTIED) delete copy[key];
  else copy[key] = inner;
  return Object.keys(copy).length === 0 && !keep(at) ? EMPTIED : copy;
}

function valueAt(bag: Record<string, unknown>, path: readonly string[]): unknown {
  let node: unknown = bag;
  for (const segment of path) {
    if (!isPlainObject(node) || !Object.hasOwn(node, segment)) return undefined;
    node = node[segment];
  }
  return node;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
