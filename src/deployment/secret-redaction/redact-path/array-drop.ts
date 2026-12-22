import { type RecordedSecretValues, resolvedPlaintextOf } from '../pairs.js';
import { isSingleDynamicReferenceToken, isPlainObject } from '../rules.js';
import { droppedArrayElementsOf } from '../resolver-outcomes.js';

type ArrayElementDrop = 'always' | 'never' | 'maybe' | 'unknown';

const NEVER_DROPPING_INTRINSICS: ReadonlySet<string> = new Set([
  'Fn::Join',
  'Fn::Sub',
  'Fn::Select',
  'Fn::Split',
  'Fn::GetAtt',
]);

function arrayElementDrop(element: unknown, depth = 0): ArrayElementDrop {
  if (depth > 16) return 'unknown';
  if (!isPlainObject(element)) return 'never';
  if (Object.hasOwn(element, 'Ref')) return element['Ref'] === 'AWS::NoValue' ? 'always' : 'never';
  const keys = Object.keys(element);
  const intrinsics = keys.filter((key) => key.startsWith('Fn::') || key === 'Condition');
  if (intrinsics.length === 0) return 'never';
  if (keys.length !== 1) return 'unknown';
  if (NEVER_DROPPING_INTRINSICS.has(keys[0]!)) return 'never';
  if (keys[0] !== 'Fn::If') return 'unknown';
  const args = element['Fn::If'];
  if (!Array.isArray(args) || args.length !== 3) return 'unknown';
  const branches = [arrayElementDrop(args[1], depth + 1), arrayElementDrop(args[2], depth + 1)];
  if (branches.includes('unknown')) return 'unknown';
  if (branches.every((branch) => branch === 'never')) return 'never';
  if (branches.every((branch) => branch === 'always')) return 'always';
  return 'maybe';
}

export function sourceElementsKeptFor(
  source: readonly unknown[],
  bagLength: number,
  secrets?: RecordedSecretValues
): unknown[] | undefined {
  const recorded = secrets && droppedArrayElementsOf(secrets, source);
  if (recorded !== undefined) {
    if (source.length - recorded.length !== bagLength) return undefined;
    return source.filter((_, i) => !recorded.includes(i));
  }
  const drops = source.map((element) => arrayElementDrop(element));
  if (drops.includes('unknown')) return undefined;
  const always = drops.filter((drop) => drop === 'always').length;
  const maybe = drops.filter((drop) => drop === 'maybe').length;
  const dropped = source.length - bagLength;
  let dropMaybe: boolean;
  if (dropped === always) dropMaybe = false;
  else if (dropped === always + maybe) dropMaybe = true;
  else return undefined;
  return source.filter((_, i) => drops[i] === 'never' || (drops[i] === 'maybe' && !dropMaybe));
}

export function keptLiteralsCorroborate(
  kept: readonly unknown[],
  bag: readonly unknown[],
  secrets: RecordedSecretValues
): boolean {
  return kept.every((element, i) => keptElementCorroborates(element, bag[i], secrets));
}

function isIntrinsicNode(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
}

function keptElementCorroborates(
  source: unknown,
  bag: unknown,
  secrets: RecordedSecretValues,
  depth = 0
): boolean {
  if (depth > 16) return false;
  if (typeof source === 'string') {
    if (!source.includes('{{resolve:')) return source === bag;
    return isSingleDynamicReferenceToken(source) && resolvedPlaintextOf(secrets, source) === bag;
  }
  if (source === null || typeof source !== 'object') return source === bag;
  if (isIntrinsicNode(source)) return true;
  if (Array.isArray(source)) {
    return (
      Array.isArray(bag) &&
      bag.length === source.length &&
      source.every((element, i) => keptElementCorroborates(element, bag[i], secrets, depth + 1))
    );
  }
  if (!isPlainObject(source) || !isPlainObject(bag)) return false;
  if (Object.keys(bag).some((key) => !Object.hasOwn(source, key))) return false;
  return Object.entries(source).every(([key, value]) =>
    Object.hasOwn(bag, key)
      ? keptElementCorroborates(value, bag[key], secrets, depth + 1)
      : arrayElementDrop(value) === 'always' || arrayElementDrop(value) === 'maybe'
  );
}

function corroboratesWhateverResolves(source: unknown, depth = 0): boolean {
  if (depth > 16) return false;
  if (typeof source === 'string') return !source.includes('{{resolve:');
  if (source === null || typeof source !== 'object') return true;
  if (isIntrinsicNode(source)) return true;
  if (Array.isArray(source)) {
    return source.every(
      (element) =>
        arrayElementDrop(element) === 'never' && corroboratesWhateverResolves(element, depth + 1)
    );
  }
  if (!isPlainObject(source)) return false;
  // `resolveValue` dispatches a `Ref`/`Fn::*` key beside others as that intrinsic; an
  // `Fn::FindInMap` `DefaultValue` can drop an element unclassified.
  if (Object.keys(source).some((key) => key === 'Ref' || key.startsWith('Fn::'))) return false;
  return Object.values(source).every(
    (value) =>
      arrayElementDrop(value) !== 'unknown' && corroboratesWhateverResolves(value, depth + 1)
  );
}

export function arrayPairsWhateverDrops(source: readonly unknown[]): boolean {
  const mayDrop = source.some(
    (element) =>
      isPlainObject(element) &&
      (Object.hasOwn(element, 'Fn::If') ||
        element['Ref'] === 'AWS::NoValue' ||
        (Array.isArray(element['Fn::FindInMap']) && element['Fn::FindInMap'].length > 3))
  );
  if (!mayDrop) return true;
  return source.every((element) => corroboratesWhateverResolves(element));
}
