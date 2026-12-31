import { type Bag, intrinsicOf, isBag } from './template-reads.js';

export const WRITES_TEXT: ReadonlySet<string> = new Set([
  'Ref',
  'Fn::GetAtt',
  'Fn::ImportValue',
  'Fn::GetStackOutput',
  'Fn::Sub',
  'Fn::Join',
  'Fn::Base64',
  'Fn::ToJsonString',
]);
const LISTS_TEXT = new Set(['Ref', 'Fn::GetAtt', 'Fn::Split', 'Fn::Cidr', 'Fn::GetAZs']);

const isText = (value: unknown): boolean => typeof value === 'string';

/** Whether `node` is text whatever it picks: JSON writes a number or a boolean without quotes. */
export function yieldsText(node: unknown, mappings: Bag): boolean {
  if (!isBag(node)) return isText(node);
  const [name, args] = intrinsicOf(node) ?? [''];
  if (Array.isArray(args)) {
    if (name === 'Fn::If') return args.slice(1).every((branch) => yieldsText(branch, mappings));
    if (name === 'Fn::Select') return membersAreText(args[1], mappings);
    if (name === 'Fn::FindInMap') return mappedAre(args, mappings, isText, yieldsText);
  }
  return WRITES_TEXT.has(name);
}

function membersAreText(list: unknown, mappings: Bag): boolean {
  if (Array.isArray(list)) return list.every((member) => yieldsText(member, mappings));
  const [name, args] = intrinsicOf(list) ?? [''];
  if (name === 'Fn::If' && Array.isArray(args)) {
    return args.slice(1).every((branch) => membersAreText(branch, mappings));
  }
  if (name === 'Fn::FindInMap' && Array.isArray(args)) {
    const texts = (value: unknown): boolean => Array.isArray(value) && value.every(isText);
    return mappedAre(args, mappings, texts, membersAreText);
  }
  return LISTS_TEXT.has(name);
}

/** Checks each value a mapping can answer, and what stands in for a missing one. */
export function mappedAre(
  [map, top, second, options]: readonly unknown[],
  mappings: Bag,
  accepts: (value: unknown) => boolean,
  fallback: (node: unknown, mappings: Bag) => boolean
): boolean {
  const rows = typeof map === 'string' ? mappings[map] : undefined;
  if (!isBag(rows)) return false;
  const under = (bag: Bag, key: unknown): unknown[] =>
    typeof key !== 'string' ? Object.values(bag) : Object.hasOwn(bag, key) ? [bag[key]] : [];
  return (
    under(rows, top).every((row) => isBag(row) && under(row, second).every(accepts)) &&
    (!isBag(options) || fallback(options['DefaultValue'], mappings))
  );
}
