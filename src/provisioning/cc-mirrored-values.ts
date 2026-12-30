import { MIRRORED_TOP_LEVEL_VALUES } from './mirrored-values.js';
import type { UpdateContext } from '../types/resource/contexts.js';
import { hasOwnKey } from '../utils/own-keys.js';
import { isInterruptedWaitError } from './interrupt-watch.js';
import type { JsonPatchOp } from './json-patch-generator.js';

type Bag = Record<string, unknown>;

/** The spelling AWS takes where the two differ. Add a type only after measuring it. */
export const MIRRORED_VALUE_WINNER: Readonly<Record<string, 'top' | 'member'>> = {
  'AWS::Cognito::UserPool': 'member',
  'AWS::DMS::Endpoint': 'top',
};

const at = (bag: unknown, path: readonly string[]): unknown =>
  path.reduce<unknown>(
    (value, key) =>
      typeof value === 'object' && value !== null && hasOwnKey(value, key)
        ? (value as Bag)[key]
        : undefined,
    bag
  );
const isSet = (value: unknown): boolean => value !== undefined && value !== null && value !== '';

/**
 * Cloud Control applies the patch to what AWS reads back, so the old value under the spelling the
 * template leaves out reaches the handler too, and wins over the new one.
 */
export async function withMirroredCopiesRemoved(
  resourceType: string,
  patch: JsonPatchOp[],
  desired: Bag,
  readLiveModel: (requireModel: boolean) => Promise<Bag | undefined>,
  context?: Pick<UpdateContext, 'desiredFromAwsReadback' | 'declaredSetProperties'>,
  previous: Bag = {}
): Promise<JsonPatchOp[]> {
  if (!hasOwnKey(MIRRORED_TOP_LEVEL_VALUES, resourceType)) return patch;
  const winner = MIRRORED_VALUE_WINNER[resourceType];
  const touches = (path: readonly string[], ops: readonly JsonPatchOp[]): boolean =>
    path.some((_key, i) => ops.some((op) => op.path === `/${path.slice(0, i + 1).join('/')}`));
  // A revert starts from what AWS holds, so a top-level value there may be undeclared.
  const undeclared = (path: readonly string[]): boolean =>
    !isSet(at(desired, path)) ||
    (path.length === 1 &&
      context?.desiredFromAwsReadback === true &&
      context.declaredSetProperties?.has(path[0]!) === false);
  const writing = patch.filter((op) => op.op !== 'remove');
  const pairs = Object.entries(MIRRORED_TOP_LEVEL_VALUES[resourceType]!)
    .flatMap(([parent, members]) =>
      Object.entries(members).map(([member, source]) =>
        winner === 'top'
          ? { written: [parent, member], copy: [source] }
          : { written: [source], copy: [parent, member] }
      )
    )
    .filter(
      ({ written, copy }) =>
        isSet(at(desired, written)) &&
        undeclared(copy) &&
        touches(written, writing) &&
        // Cloud Control refuses to remove what the patch removed already.
        !touches(copy, patch)
    );
  if (pairs.length === 0) return patch;
  const changed = pairs.some(
    ({ written }) => String(at(previous, written)) !== String(at(desired, written))
  );
  // An unchanged value needs no removal unless AWS holds another, so a failed read stops nothing.
  const live = await (changed
    ? readLiveModel(true)
    : readLiveModel(false).catch((error: unknown) => {
        if (isInterruptedWaitError(error)) throw error;
        return undefined;
      }));
  const stale = pairs.filter(({ written, copy }) => {
    const held = at(live, copy);
    return held !== undefined && String(held) !== String(at(desired, written));
  });
  if (stale.length === 0) return patch;
  return [
    ...patch,
    ...stale.map(({ copy }) => ({ op: 'remove' as const, path: `/${copy.join('/')}` })),
  ];
}
