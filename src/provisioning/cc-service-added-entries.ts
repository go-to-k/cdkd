import { isPlainObject, parsePointer, toPointer } from './cc-patch-model.js';
import type { JsonPatchOp } from './json-patch-generator.js';
import type { UpdateContext } from '../types/resource/contexts.js';

type Bag = Readonly<Record<string, unknown>>;

interface ServiceAddedList {
  readonly identity: (entry: Bag) => string;
  readonly entries: readonly Bag[];
  /** Whether the service adds them to a resource declared like this. */
  readonly when: (desired: Bag) => boolean;
}

/**
 * Entries a service adds to a declared list by itself, measured on AWS. Never infer one from a
 * record that lacks it: an entry a failed deploy sent would then stay, as an open port here.
 */
export const CC_SERVICE_ADDED_ENTRIES: Readonly<
  Record<string, Readonly<Record<string, ServiceAddedList>>>
> = {
  'AWS::GameLift::Fleet': {
    // A Realtime Servers fleet, which runs a script, gets the ports its clients connect to.
    EC2InboundPermissions: {
      identity: (rule) =>
        JSON.stringify([
          Number(rule['FromPort']),
          Number(rule['ToPort']),
          String(rule['IpRange']).trim(),
          String(rule['Protocol']).toUpperCase(),
        ]),
      entries: [
        { FromPort: 33400, ToPort: 33500, IpRange: '0.0.0.0/0', Protocol: 'UDP' },
        { FromPort: 1900, ToPort: 2000, IpRange: '0.0.0.0/0', Protocol: 'TCP' },
      ],
      when: (desired) => typeof desired['ScriptId'] === 'string' && desired['ScriptId'] !== '',
    },
  },
};

type Evidence = Pick<UpdateContext, 'desiredFromAwsReadback'> | undefined;

const entriesOf = (bag: Bag, key: string): Bag[] => {
  const list = bag[key];
  return Array.isArray(list) ? list.filter(isPlainObject) : [];
};

const listsOf = (
  resourceType: string,
  desired: Bag,
  context: Evidence
): Array<[string, ServiceAddedList]> =>
  // A drift revert's bag is an AWS read-back, which already holds what the service added.
  context?.desiredFromAwsReadback === true || !Object.hasOwn(CC_SERVICE_ADDED_ENTRIES, resourceType)
    ? []
    : Object.entries(CC_SERVICE_ADDED_ENTRIES[resourceType]!).filter(([, row]) =>
        row.when(desired)
      );

function serviceAdded(key: string, row: ServiceAddedList, live: Bag, desired: Bag): Bag[] {
  const added = new Set(row.entries.map(row.identity));
  for (const entry of entriesOf(desired, key)) added.delete(row.identity(entry));
  return entriesOf(live, key).filter((entry) => added.has(row.identity(entry)));
}

/** A read model as if the service had added nothing, to compare it with what the template asks. */
export function withoutServiceAddedEntries<T extends Bag | undefined>(
  resourceType: string,
  live: T,
  desired: Bag,
  context: Evidence
): T {
  if (live === undefined) return live;
  let result: Bag = live;
  for (const [key, row] of listsOf(resourceType, desired, context)) {
    const added = serviceAdded(key, row, live, desired);
    if (added.length === 0) continue;
    const list = (live[key] as Bag[]).filter((entry) => !added.includes(entry));
    result = { ...result, [key]: list };
  }
  return result as T;
}

/** Both sides of a read-back comparison without the entries the service added. */
export function comparedWithoutServiceAdded<
  T extends { previous: Record<string, unknown>; desired: Bag; live: Bag | undefined },
>(resourceType: string, sides: T, context: Evidence): T {
  const strip = <B extends Bag | undefined>(bag: B): B =>
    withoutServiceAddedEntries(resourceType, bag, sides.desired, context);
  return { ...sides, previous: strip(sides.previous), live: strip(sides.live) };
}

/**
 * Cloud Control applies the patch to the live list, so writing the declared list alone also drops
 * what the service added: write the declared entries plus those.
 */
export async function withServiceAddedEntriesKept(
  resourceType: string,
  patch: JsonPatchOp[],
  desired: Bag,
  requireModel: (purpose: string) => Promise<Bag>,
  context: Evidence
): Promise<JsonPatchOp[]> {
  let result = patch;
  for (const [key, row] of listsOf(resourceType, desired, context)) {
    const writes = (op: JsonPatchOp): boolean => parsePointer(op.path)?.[0] === key;
    if (!result.some(writes)) continue;
    const live = await requireModel(`keep the ${key} entries the service added`);
    const added = serviceAdded(key, row, live, desired);
    if (added.length === 0) continue;
    const value = [...((desired[key] as unknown[] | undefined) ?? []), ...added];
    result = [...result.filter((op) => !writes(op)), { op: 'add', path: toPointer([key]), value }];
  }
  return result;
}
