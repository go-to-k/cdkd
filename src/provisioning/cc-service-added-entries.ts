import { isPlainObject, parsePointer, toPointer } from './cc-patch-model.js';
import type { JsonPatchOp } from './json-patch-generator.js';
import type { UpdateContext } from '../types/resource/contexts.js';

type Entry = Readonly<Record<string, unknown>>;

/** The network address of an IPv4 CIDR block, so `10.1.2.3/8` and `10.0.0.0/8` are one block. */
function cidrIdentity(value: unknown): string {
  const text = String(value).trim().toLowerCase();
  const match = /^(\d+)\.(\d+)\.(\d+)\.(\d+)(?:\/(\d+))?$/.exec(text);
  const [a, b, c, d, bits] = (match?.slice(1) ?? []).map((n) => Number(n ?? 32));
  if (match === null || [a, b, c, d].some((n) => n! > 255) || bits! > 32) return text;
  const size = 2 ** (32 - bits!);
  const address = ((a! * 256 + b!) * 256 + c!) * 256 + d!;
  return `${Math.floor(address / size) * size}/${bits}`;
}

/**
 * Lists the service adds entries of its own to, by the identity of an entry: a declared entry and
 * AWS's spelling of it must give the same one, or its removal is not sent. CloudFormation changes
 * only entries the template declared. Add a list only after measuring that on AWS.
 */
export const CC_SERVICE_ADDED_ENTRIES: Readonly<
  Record<string, Readonly<Record<string, (entry: Entry) => string>>>
> = {
  // A Realtime Servers fleet gets the ports its clients connect to.
  'AWS::GameLift::Fleet': {
    EC2InboundPermissions: (rule) =>
      JSON.stringify([
        Number(rule['FromPort']),
        Number(rule['ToPort']),
        cidrIdentity(rule['IpRange']),
        String(rule['Protocol']).toUpperCase(),
      ]),
  },
};

type Bag = Readonly<Record<string, unknown>>;
type Sides = { readonly previous: Bag; readonly desired: Bag };
type Evidence =
  | Pick<
      UpdateContext,
      | 'desiredFromAwsReadback'
      | 'unsettledProperties'
      | 'unsettledRecordedValues'
      | 'unsettledForwardValues'
      | 'observedBeforeUpdate'
      | 'currentRecordObservedProperties'
      | 'restoredObservedProperties'
    >
  | undefined;

const entriesOf = (bag: Bag | undefined, key: string): Entry[] | undefined => {
  if (bag === undefined || !Object.hasOwn(bag, key) || bag[key] == null) return [];
  const list = bag[key];
  return Array.isArray(list) && list.every(isPlainObject) ? list : undefined;
};

/** The entries of `live` the service added, or undefined when a list cannot be read as entries. */
function serviceAdded(
  key: string,
  identity: (entry: Entry) => string,
  live: Bag,
  { previous, desired }: Sides,
  context: Evidence
): Entry[] | undefined {
  // An unsettled key's previous side is AWS's own list, so only the recorded values say what was sent.
  const unsettled = context?.unsettledProperties?.has(key) === true;
  const forward = context?.unsettledForwardValues;
  const sent = unsettled ? [context?.unsettledRecordedValues, forward] : [previous];
  const lists = [...sent, desired].map((bag) => entriesOf(bag, key));
  const held = entriesOf(live, key);
  if (held === undefined || lists.some((list) => list === undefined)) return undefined;
  const declared = new Set(lists.flatMap((list) => list!.map(identity)));
  const added = held.filter((entry) => !declared.has(identity(entry)));
  if (!unsettled || (forward !== undefined && Object.hasOwn(forward, key))) return added;
  // An earlier failed deploy may have sent entries no record names; an older read tells them apart.
  const older = [
    context?.observedBeforeUpdate,
    context?.currentRecordObservedProperties,
    context?.restoredObservedProperties,
  ].find((bag) => bag !== undefined && Object.hasOwn(bag, key));
  const seen = older && entriesOf(older, key);
  if (seen === undefined) return added;
  const known = new Set(seen.map(identity));
  return added.filter((entry) => known.has(identity(entry)));
}

const listsOf = (resourceType: string, context: Evidence): Array<[string, (e: Entry) => string]> =>
  // A drift revert's bag is an AWS read-back, which already holds what the service added.
  context?.desiredFromAwsReadback === true || !Object.hasOwn(CC_SERVICE_ADDED_ENTRIES, resourceType)
    ? []
    : Object.entries(CC_SERVICE_ADDED_ENTRIES[resourceType]!);

/** The live model as if the service had added nothing, to compare it with what cdkd sent. */
export function withoutServiceAddedEntries<T extends Bag | undefined>(
  resourceType: string,
  live: T,
  sides: Sides,
  context: Evidence
): T {
  if (live === undefined) return live;
  let result: Bag = live;
  for (const [key, identity] of listsOf(resourceType, context)) {
    const added = serviceAdded(key, identity, live, sides, context);
    if (!added?.length) continue;
    const list = (live[key] as Entry[]).filter((entry) => !added.includes(entry));
    result = { ...result, [key]: list };
  }
  return result as T;
}

/**
 * Cloud Control applies the patch to the live list, so writing the declared list alone also drops
 * what the service added: write the declared entries plus the live ones never declared.
 */
export async function withServiceAddedEntriesKept(
  resourceType: string,
  patch: JsonPatchOp[],
  sides: Sides,
  readRequired: (
    purpose: string,
    requireModel?: boolean
  ) => Promise<Record<string, unknown> | undefined>,
  context: Evidence
): Promise<JsonPatchOp[]> {
  let result = patch;
  for (const [key, identity] of listsOf(resourceType, context)) {
    const writes = (op: JsonPatchOp): boolean => parsePointer(op.path)?.[0] === key;
    if (!result.some(writes)) continue;
    const live = await readRequired(`keep the ${key} entries the service added`, true);
    const added = live && serviceAdded(key, identity, live, sides, context);
    if (!added?.length) continue;
    const value = [...entriesOf(sides.desired, key)!, ...added];
    result = [...result.filter((op) => !writes(op)), { op: 'add', path: toPointer([key]), value }];
  }
  return result;
}
