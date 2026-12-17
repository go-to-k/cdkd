import { isDeepStrictEqual } from 'node:util';
import type { UpdateContext } from '../../types/resource.js';
import {
  getSettledWriteOnlyPropertyPaths,
  holdsValueAt,
  writeOnlyKeysKeptWhenOmittedTable,
} from '../write-only-properties.js';

/**
 * go-to-k/cdkd#8485: the write-only top-level keys `CloudControlProvider.update`
 * may leave out of its patch while unchanged, because this deploy's value
 * carries nothing the type's read model lacks.
 *
 * A top-level key counts as write-only when only a NESTED member is
 * (`AWS::EC2::Instance` `BlockDeviceMappings`, through `NoDevice` /
 * `VirtualName`), and the #809 replay re-adds every write-only key so the
 * read-modify-write cannot lose its value. A key whose value holds no
 * write-only member loses nothing that way: Cloud Control applies the patch
 * onto its own read, which holds every readable member, so leaving the key
 * out hands the handler that read on both sides, as CloudFormation's
 * unrelated update hands it the template's value on both. Re-sending it made
 * the handler see a change and act (an instance re-armed every listed
 * device's `DeleteOnTermination` on a Tags-only deploy, #8482).
 *
 * Proven per key, never by type: the schema's write-only paths put it here
 * only through a nested member, the value holds none of them, and the
 * record's snapshot read after the last deploy (`observedBefore`, set only
 * on a deploy's in-place update) holds the key, so the read model returns it
 * (`readModelOmitted` keys excepted, #8171). Without that snapshot (a rollback
 * replay, `drift --revert`, an older record) the key is re-added as before.
 * A value that does hold a nested write-only member is re-added too: the read
 * lacks that member.
 */
export function keysCarryingNoWriteOnlyValue(
  resourceType: string,
  properties: Readonly<Record<string, unknown>>,
  context: Pick<UpdateContext, 'observedBeforeUpdate' | 'readModelOmittedKeys'> | undefined
): ReadonlySet<string> {
  const result = new Set<string>();
  const observedBefore = context?.observedBeforeUpdate;
  if (observedBefore === undefined) return result;
  const paths = getSettledWriteOnlyPropertyPaths(resourceType);
  const table = writeOnlyKeysKeptWhenOmittedTable().get(resourceType);
  for (const key of new Set(paths.map((path) => path[0]!))) {
    if (properties[key] === undefined || observedBefore[key] === undefined) continue;
    // #6788 / #8085 measured these re-sent beside the row's omitted keys.
    // A key travelling with every sibling (#8485's rows) keeps this rule too:
    // a value holding no write-only member loses nothing when left out.
    const listRow = table?.row.has(key) === true && !table.travelsWithEveryKey.has(key);
    if (listRow || table?.measuredBeside.has(key) === true) continue;
    if (context?.readModelOmittedKeys?.includes(key) === true) continue;
    // A top-level write-only path is held by any value, so such a key never passes.
    if (paths.some((path) => path[0] === key && holdsValueAt(properties, path))) continue;
    result.add(key);
  }
  return result;
}

/**
 * The write-only keys an update re-sends: all but a `readable` one
 * ({@link keysCarryingNoWriteOnlyValue}) left out unchanged. Only these cancel
 * or re-add a kept-when-omitted row key (go-to-k/cdkd#8485): a key the update
 * leaves out sends nothing beside it.
 */
export function writeOnlyKeysSent(
  writeOnly: ReadonlySet<string>,
  readable: ReadonlySet<string>,
  desired: Readonly<Record<string, unknown>>,
  previous: Readonly<Record<string, unknown>>
): ReadonlySet<string> {
  return new Set(
    [...writeOnly].filter((k) => !readable.has(k) || !isDeepStrictEqual(desired[k], previous[k]))
  );
}
