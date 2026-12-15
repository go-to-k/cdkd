import type { UpdateContext } from '../types/resource.js';
import { ProvisioningError } from '../utils/error-handler.js';

type Bag = Record<string, unknown>;

function nameOf(index: unknown): unknown {
  return typeof index === 'object' && index !== null ? (index as Bag)['IndexName'] : undefined;
}

// Both CreateVectorIndexAction and CreateGlobalSecondaryIndexAction require
// 3–255 characters. Check after scalar coercion: a numeric 7 is now "7".
function valid(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length >= 3 &&
    name.length <= 255 &&
    !/[^a-zA-Z0-9_.-]/.test(name)
  );
}

/**
 * #8362: a rename deletes the old index before creating the new one, even
 * earlier on a billing flip. Validate the whole replacement list before
 * planning either phase. A bare delete and an in-place edit have no new name.
 * An invalid list from state cannot be corrected in the template. Keep the
 * previous list as a unit so its absence never means "delete these indexes".
 */
export function guardIndexReplacements(
  desired: Bag,
  previous: Bag,
  context: UpdateContext | undefined,
  resourceType: string,
  logicalId: string,
  physicalId: string,
  warn: (message: string) => void
): Bag {
  const keys = ['VectorIndexes', 'GlobalSecondaryIndexes'];
  // GSI deletes can precede vector creates, including the first vector
  // index on this table. Check both lists before either planner runs.
  const invalid = keys.find((key) => {
    const entries = desired[key];
    return Array.isArray(entries) && entries.some((entry) => !valid(nameOf(entry)));
  });
  if (!invalid) return desired;
  const removing = keys.some((key) => {
    const before = previous[key];
    const after = desired[key];
    if (!Array.isArray(before) || !before.length || before === after) return false;
    const names = new Set(Array.isArray(after) ? after.map(nameOf) : []);
    return before.some((entry) => {
      const name = nameOf(entry);
      return valid(name) && !names.has(name);
    });
  });
  if (!removing) return desired;
  // Do not echo a resolved name, even if it is only one character long.
  const detail =
    `${resourceType} ${logicalId}: every ${invalid} entry must carry a string IndexName ` +
    'of 3 to 255 letters (A-Z, a-z), digits, underscores, periods or hyphens';
  if (!context?.replayingState && !context?.desiredFromAwsReadback) {
    throw new ProvisioningError(
      detail + '. Correct the index name before replacing the existing index.',
      resourceType,
      logicalId,
      physicalId
    );
  }
  warn(detail + '. Kept the previous vector and global secondary indexes.');
  const kept = { ...desired };
  for (const key of keys) {
    if (previous[key] === undefined) delete kept[key];
    else kept[key] = previous[key];
  }
  return kept;
}
