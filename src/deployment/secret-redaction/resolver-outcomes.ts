import type { RecordedSecretValues } from './pairs.js';

/**
 * All resolutions sharing a pass bag must evaluate the same conditions table; otherwise use a
 * separate bag.
 */
const CONFLICTING: unique symbol = Symbol('cdkd.resolver-outcome.conflicting');

const takenBranches = new WeakMap<
  RecordedSecretValues,
  WeakMap<object, boolean | typeof CONFLICTING>
>();

export function recordTakenIfBranch(
  secrets: RecordedSecretValues,
  source: object,
  tookTrueBranch: boolean
): void {
  let taken = takenBranches.get(secrets);
  if (taken === undefined) {
    taken = new WeakMap();
    takenBranches.set(secrets, taken);
  }
  const previous = taken.get(source);
  if (previous === undefined) taken.set(source, tookTrueBranch);
  else if (previous !== tookTrueBranch) taken.set(source, CONFLICTING);
}

export function takenIfBranchOf(
  secrets: RecordedSecretValues,
  source: object
): boolean | undefined {
  const taken = takenBranches.get(secrets)?.get(source);
  return taken === CONFLICTING ? undefined : taken;
}

const droppedElements = new WeakMap<
  RecordedSecretValues,
  WeakMap<object, readonly number[] | typeof CONFLICTING>
>();

export function recordDroppedArrayElements(
  secrets: RecordedSecretValues,
  source: readonly unknown[],
  dropped: readonly number[]
): void {
  let arrays = droppedElements.get(secrets);
  if (arrays === undefined) {
    arrays = new WeakMap();
    droppedElements.set(secrets, arrays);
  }
  const previous = arrays.get(source);
  if (previous === undefined) arrays.set(source, [...dropped]);
  else if (
    previous !== CONFLICTING &&
    (previous.length !== dropped.length || previous.some((index, i) => index !== dropped[i]))
  ) {
    arrays.set(source, CONFLICTING);
  }
}

export function droppedArrayElementsOf(
  secrets: RecordedSecretValues,
  source: readonly unknown[]
): readonly number[] | undefined {
  const dropped = droppedElements.get(secrets)?.get(source);
  return dropped === CONFLICTING ? undefined : dropped;
}

/**
 * The parts of an `Fn::Join` list that reach the joined text: a part that resolved to
 * `AWS::NoValue` drops out with its delimiter (#9255).
 */
export function keptJoinParts(
  secrets: RecordedSecretValues | undefined,
  parts: readonly unknown[]
): readonly unknown[] {
  const dropped = secrets === undefined ? undefined : droppedArrayElementsOf(secrets, parts);
  return parts.filter((part, index) => !dropped?.includes(index) && !isBareNoValue(part));
}

function isBareNoValue(part: unknown): boolean {
  return (
    typeof part === 'object' &&
    part !== null &&
    !Array.isArray(part) &&
    Object.keys(part).length === 1 &&
    (part as Record<string, unknown>)['Ref'] === 'AWS::NoValue'
  );
}
