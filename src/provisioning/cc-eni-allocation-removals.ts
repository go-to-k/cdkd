/**
 * One value the read model spells under several top-level keys (#8040):
 * EC2 ENI allocations as a count and a list, Glue Job capacity (#8643).
 */
import { isIP } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import type { UpdateContext } from '../types/resource.js';
import { CC_TOP_LEVEL_REMOVALS } from './cc-top-level-removals.js';
import {
  livePrivateAddresses,
  NETWORK_INTERFACE_TYPE,
  SECONDARY_ADDRESS_KEY,
} from './cloud-control/eni-secondary-addresses.js';
import type { JsonPatchOp } from './json-patch-generator.js';
import {
  withPairedSpellingsCleared,
  withReplayCompanionsRestored,
} from './cc-paired-spelling-writes.js';

type Bag = Readonly<Record<string, unknown>>;

/**
 * A failed update need not have applied. The restored template may omit
 * both keys while the interface already held addresses (e.g. after removing
 * Ipv6AddressCount). Never trade them for a fresh allocation by count.
 * Only replay the exact address fields of a validated, known baseline.
 */
function restoredList(model: Bag | undefined, list: string, count: string): Bag[] | undefined {
  if (!model || Object.keys(model).length === 0) return undefined;
  const entries = Object.hasOwn(model, list) ? model[list] : [];
  if (!Array.isArray(entries) || (Object.hasOwn(model, count) && model[count] !== entries.length)) {
    return undefined;
  }
  const field = list === 'Ipv6Addresses' ? 'Ipv6Address' : list.slice(0, -2);
  const suffix = field === 'Ipv6Address' ? '' : field === 'Ipv4Prefix' ? '/28' : '/80';
  const out: Bag[] = [];
  for (const entry of entries) {
    const value: unknown = entry?.[field];
    if (
      typeof value !== 'string' ||
      !value.endsWith(suffix) ||
      value.includes('%') ||
      isIP(value.slice(0, value.length - suffix.length)) !== (field === 'Ipv4Prefix' ? 4 : 6)
    ) {
      return undefined;
    }
    out.push({ [field]: value });
  }
  return out;
}

/**
 * A single remove can succeed while another live spelling of the same value
 * keeps it: the read model's paired key (`removeReadBack`, #8040) or a
 * whole group of them (Glue Job capacity, NAT gateway secondaries, #8643).
 * When the removed key and the whole group are undeclared, remove every
 * member the read holds. Never touch a switch to a paired key or a nested
 * change. The shared read is mandatory here: sending a partial patch can
 * silently lose the record of the allocation. A missing member in a
 * successful read is fine. The rollback restore below is the ENI's alone.
 */
export async function withCcRemovalReadBackResets(
  resourceType: string,
  patch: JsonPatchOp[],
  desired: Bag,
  readLive: (purpose: string) => Promise<Bag | undefined>,
  context?: UpdateContext,
  keep?: (list: string, entries: Bag[], dropCount?: string) => void,
  attempted: Bag = {}
): Promise<JsonPatchOp[]> {
  // #8801: a rollback's companions of a written key, then a written key's
  // deprecated spelling the read model still holds.
  patch = withReplayCompanionsRestored(resourceType, patch, desired, context);
  patch = await withPairedSpellingsCleared(resourceType, patch, desired, readLive);
  const rows = CC_TOP_LEVEL_REMOVALS.get(resourceType);
  if (!rows) return patch;
  const eniReplay = context?.replayingState === true && resourceType === NETWORK_INTERFACE_TYPE;
  let result = patch;
  let live: Bag | undefined;
  for (const op of patch) {
    const key = op.path.slice(1);
    // The opposite direction of a dropped count: allocating that many
    // *new* prefixes cannot restore the identities the old ENI held.
    const restoreCount =
      eniReplay && (op.op === 'add' || op.op === 'replace') && key.endsWith('PrefixCount');
    if (op.op !== 'remove' && !restoreCount) continue;
    const privateReplay =
      eniReplay &&
      key === SECONDARY_ADDRESS_KEY &&
      !Object.hasOwn(desired, key) &&
      !Object.hasOwn(desired, 'SecondaryPrivateIpAddressCount');
    const group = privateReplay
      ? ['SecondaryPrivateIpAddressCount']
      : Object.hasOwn(rows, key)
        ? rows[key]?.removeReadBack
        : undefined;
    if (
      !group ||
      group.length === 0 ||
      (!restoreCount && Object.hasOwn(desired, key)) ||
      group.some((member) => Object.hasOwn(desired, member))
    )
      continue;
    const other = group[0]!;
    // A list-to-count rollback emits both ops. Consume the matching list
    // removal in either order before restoring the saved identities.
    if (restoreCount) result = result.filter((p) => p.op !== 'remove' || p.path !== `/${other}`);
    const touched = (member: string): boolean =>
      result.some((p) => p.path === `/${member}` || p.path.startsWith(`/${member}/`));
    const members = group.filter((member) => !touched(member));
    if (members.length === 0) continue;
    live ??= await readLive(
      resourceType === NETWORK_INTERFACE_TYPE
        ? 'identify the network interface allocations to preserve or release'
        : 'identify the other live spellings of a removed property'
    );
    if (!live || Object.keys(live).length === 0) {
      throw new Error(
        `Cannot safely update ${key}: Cloud Control GetResource did not return the current ${resourceType} model. Check read permissions and retry the update.`
      );
    }
    if (eniReplay) {
      const [count, list] = key.endsWith('Count') ? [key, other] : [other, key];
      // Private lists with a usable snapshot were normalized before the diff.
      const original = privateReplay
        ? undefined
        : restoredList(context.restoredObservedProperties, list, count);
      if (!original || (restoreCount && String(original.length) !== String(op.value))) {
        // A live address is not evidence that this deploy assigned it.
        // Private secondaries are released individually. The other lists
        // are cleared as a whole, so never claim a mixed allocation.
        const held = privateReplay
          ? livePrivateAddresses(live, attempted)
          : restoredList(live, list, count);
        if (!held || !keep) {
          throw new Error(
            `Cannot safely roll back ${key}: the previous network interface allocation is unknown. Check that GetResource returns a valid ${list} list.`
          );
        }
        // A restored count already satisfied by AWS needs no override.
        // Keep that declaration without inferring ownership of any list.
        if (restoreCount && String(held.length) === String(op.value)) {
          keep(list, []);
        } else {
          const declared = restoredList(attempted, list, count);
          const owned =
            privateReplay ||
            held.every((entry) => declared?.some((d) => isDeepStrictEqual(d, entry)));
          keep(list, owned ? held : [], count);
        }
        result = result.filter((p) => p !== op);
        continue;
      }
      if (original.length > 0) {
        result = result.filter((p) => p !== op);
        if (!isDeepStrictEqual(original, live[list])) {
          if (Object.hasOwn(live, count)) result.push({ op: 'remove', path: `/${count}` });
          result.push({ op: 'add', path: `/${list}`, value: original });
        }
        continue;
      }
    }
    if (!Object.hasOwn(live, key)) result = result.filter((p) => p !== op);
    for (const member of members) {
      if (Object.hasOwn(live, member)) result = [...result, { op: 'remove', path: `/${member}` }];
    }
  }
  return result;
}
