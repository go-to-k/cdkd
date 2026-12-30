import { hasOwnKey } from '../utils/own-keys.js';

type Bag = Record<string, unknown>;
type Step = string | { readonly by: string };

interface RepickedMember {
  /** From the property's name on; a list is walked by the member that names its entries. */
  readonly path: readonly [string, ...Step[]];
  /** The SDK provider sends the property with every update, not only when it changed. */
  readonly sentWithEveryUpdate?: true;
}

/**
 * Members AWS chooses again whenever it is sent the property without them, so what it holds after
 * a write is its own choice. Add a row only from a measurement: where AWS keeps the member instead,
 * a row hides a change made outside cdkd.
 */
export const REPICKED_MEMBERS: Readonly<Record<string, readonly RepickedMember[]>> = {
  'AWS::DLM::LifecyclePolicy': [
    {
      path: ['PolicyDetails', 'Schedules', { by: 'Name' }, 'CreateRule', 'Times'],
      sentWithEveryUpdate: true,
    },
  ],
};

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const memberOf = (value: unknown, key: string): unknown =>
  isBag(value) && hasOwnKey(value, key) ? value[key] : undefined;

const isOmitted = (value: unknown): boolean =>
  value === undefined || value === null || (Array.isArray(value) && value.length === 0);

export type RepickedPath = readonly (string | { readonly by: string; readonly is: string })[];

/** Where `declared` leaves the choice to AWS, whether or not a write sent the property. */
export function repickedPaths(
  resourceType: string,
  declared: Bag
): { path: RepickedPath; sentWithEveryUpdate: boolean }[] {
  if (!hasOwnKey(REPICKED_MEMBERS, resourceType)) return [];
  const expand = (value: unknown, steps: readonly Step[]): RepickedPath[] => {
    const [step, ...rest] = steps;
    if (step === undefined) return isOmitted(value) ? [[]] : [];
    if (typeof step === 'string') {
      return expand(memberOf(value, step), rest).map((path) => [step, ...path]);
    }
    if (!Array.isArray(value)) return [];
    return value.flatMap((entry) => {
      const is = memberOf(entry, step.by);
      return typeof is === 'string'
        ? expand(entry, rest).map((path) => [{ by: step.by, is }, ...path])
        : [];
    });
  };
  return REPICKED_MEMBERS[resourceType]!.flatMap(({ path, sentWithEveryUpdate }) =>
    expand(declared, path).map((found) => ({
      path: found,
      sentWithEveryUpdate: sentWithEveryUpdate === true,
    }))
  );
}

function without(value: unknown, [step, ...rest]: RepickedPath): unknown {
  if (step === undefined) return undefined;
  if (typeof step !== 'string') {
    return Array.isArray(value)
      ? value.map((entry) => (memberOf(entry, step.by) === step.is ? without(entry, rest) : entry))
      : value;
  }
  if (!isBag(value) || !hasOwnKey(value, step)) return value;
  if (rest.length > 0) return { ...value, [step]: without(value[step], rest) };
  const { [step]: _picked, ...others } = value;
  return others;
}

/** `sent` without what a later write of `declared` has AWS choose again. */
export const withoutRepicked = (resourceType: string, sent: Bag, declared: Bag): Bag =>
  repickedPaths(resourceType, declared).reduce<Bag>(
    (bag, { path }) => without(bag, path) as Bag,
    sent
  );
