/** EC2 ENI allocations have both a count and a list in the read model (#8040). */
import { isIP } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import type { UpdateContext } from '../types/resource.js';
import { CC_TOP_LEVEL_REMOVALS } from './cc-top-level-removals.js';
import {
  livePrivateAddresses,
  SECONDARY_ADDRESS_KEY,
} from './cloud-control/eni-secondary-addresses.js';
import type { JsonPatchOp } from './json-patch-generator.js';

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
 * A single remove can succeed while the other key keeps the allocation.
 * Never touch a switch to the paired key or a nested change. The shared
 * read is mandatory here: sending a partial patch can silently lose the
 * record of the allocation. A missing member in a successful read is fine.
 */
export async function withCcRemovalReadBackResets(
  resourceType: string,
  patch: JsonPatchOp[],
  desired: Bag,
  readLive: () => Promise<Bag | undefined>,
  context?: UpdateContext,
  keep?: (list: string, entries: Bag[], dropCount?: string) => void,
  attempted: Bag = {}
): Promise<JsonPatchOp[]> {
  const rows = CC_TOP_LEVEL_REMOVALS.get(resourceType);
  if (!rows) return patch;
  let result = patch;
  let live: Bag | undefined;
  for (const op of patch) {
    const key = op.path.slice(1);
    // The opposite direction of a dropped count: allocating that many
    // *new* prefixes cannot restore the identities the old ENI held.
    const restoreCount =
      context?.replayingState === true &&
      (op.op === 'add' || op.op === 'replace') &&
      key.endsWith('PrefixCount');
    if (op.op !== 'remove' && !restoreCount) continue;
    const privateReplay =
      context?.replayingState &&
      key === SECONDARY_ADDRESS_KEY &&
      !Object.hasOwn(desired, key) &&
      !Object.hasOwn(desired, 'SecondaryPrivateIpAddressCount');
    const other = privateReplay
      ? 'SecondaryPrivateIpAddressCount'
      : Object.hasOwn(rows, key) && rows[key]?.removeReadBack;
    if (!other || (!restoreCount && Object.hasOwn(desired, key)) || Object.hasOwn(desired, other))
      continue;
    const path = `/${other}`;
    // A list-to-count rollback emits both ops. Consume the matching list
    // removal in either order before restoring the saved identities.
    if (restoreCount) result = result.filter((p) => p.op !== 'remove' || p.path !== path);
    if (result.some((p) => p.path === path || p.path.startsWith(`${path}/`))) continue;
    live ??= await readLive();
    if (!live || Object.keys(live).length === 0) {
      throw new Error(
        `Cannot safely update ${key}: Cloud Control GetResource did not return the current network interface model. Check read permissions and retry the update.`
      );
    }
    if (context?.replayingState) {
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
    if (Object.hasOwn(live, other)) result = [...result, { op: 'remove', path }];
  }
  return result;
}
