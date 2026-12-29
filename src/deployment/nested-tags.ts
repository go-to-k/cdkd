/**
 * Tags of a part of a resource that its provider updates as a difference, like the resource's own.
 * A nested tag list sent whole with its property needs no entry: the write replaces it.
 */
import { tagHolderAt } from '../provisioning/tag-sends.js';
import { hasOwnKey } from '../utils/own-keys.js';
import { setOwn } from './expected-baseline.js';

type Bag = Record<string, unknown>;

/** Where each `Tags` is: `List[Member]` is an entry of a list, told apart by that member. */
export const NESTED_TAG_HOLDERS: ReadonlyMap<string, readonly string[]> = new Map([
  [
    'AWS::DynamoDB::GlobalTable',
    ['Replicas[Region]', 'Replicas[Region].ReplicaStreamSpecification'],
  ],
  ['AWS::DynamoDB::Table', ['StreamSpecification']],
  [
    'AWS::FraudDetector::Detector',
    [
      'EventType',
      'EventType.EntityTypes[Name]',
      'EventType.EventVariables[Name]',
      'EventType.Labels[Name]',
      'Rules[RuleId]',
      'Rules[RuleId].Outcomes[Name]',
    ],
  ],
]);

/** Read only while the template declares tags there, and whether that read then lists none as `[]`. */
const READ_WHERE_DECLARED: ReadonlyMap<string, { at: string; listsNone: boolean }> = new Map([
  ['AWS::DynamoDB::GlobalTable', { at: '/ReplicaStreamSpecification', listsNone: true }],
  ['AWS::DynamoDB::Table', { at: '/StreamSpecification', listsNone: false }],
]);

/**
 * Whether a read `holder` of nested tags shows them: without `Tags` it says there are none only where
 * they were asked for.
 */
export const showsNestedTags = (
  resourceType: string,
  address: string,
  holder: Readonly<Bag> | undefined,
  wasDeclared = false
): boolean => {
  if (holder === undefined) return false;
  if (hasOwnKey(holder, 'Tags')) return true;
  const rule = READ_WHERE_DECLARED.get(resourceType);
  return rule === undefined || !address.endsWith(rule.at) || (wasDeclared && !rule.listsNone);
};

interface Step {
  key: string;
  /** The member that tells the entries of a list apart. */
  by: string | undefined;
}

function stepsOf(resourceType: string, key: string): Step[][] {
  return (NESTED_TAG_HOLDERS.get(resourceType) ?? [])
    .map((path) =>
      path.split('.').map((part) => {
        const [name = '', by] = part.replace(']', '').split('[');
        return { key: name, by };
      })
    )
    .filter(([first]) => first!.key === key);
}

export function holdsNestedTags(resourceType: string, key: string): boolean {
  return stepsOf(resourceType, key).length > 0;
}

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function mapAt(
  bag: Bag,
  steps: readonly Step[],
  address: string,
  change: (holder: Bag, address: string) => Bag
): Bag {
  const [step, ...rest] = steps;
  if (step === undefined) return change(bag, address);
  const value = hasOwnKey(bag, step.key) ? bag[step.key] : undefined;
  const { by } = step;
  let next: unknown = value;
  if (by === undefined) {
    if (isBag(value)) next = mapAt(value, rest, address + tagHolderAt(step.key), change);
  } else if (Array.isArray(value)) {
    const entries = value.map((entry: unknown) =>
      isBag(entry) && typeof entry[by] === 'string'
        ? mapAt(entry, rest, address + tagHolderAt([step.key, entry[by]]), change)
        : entry
    );
    if (entries.some((entry, index) => entry !== value[index])) next = entries;
  }
  if (next === value) return bag;
  const out = { ...bag };
  setOwn(out, step.key, next);
  return out;
}

/** `bag` with each holder of nested tags under `key` as `change` returns it. */
export function mapNestedTagHolders(
  resourceType: string,
  key: string,
  bag: Bag,
  change: (holder: Bag, address: string) => Bag
): Bag {
  return stepsOf(resourceType, key).reduce((held, steps) => mapAt(held, steps, '', change), bag);
}

export function nestedTagHolders(
  resourceType: string,
  key: string,
  bag: Readonly<Bag> | undefined
): Map<string, Bag> {
  const out = new Map<string, Bag>();
  mapNestedTagHolders(resourceType, key, bag ?? {}, (holder, address) => {
    out.set(address, holder);
    return holder;
  });
  return out;
}
