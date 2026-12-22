import type { UpdateContext } from '../types/resource.js';
import { ProvisioningError } from '../utils/error-handler.js';

type Bag = Record<string, unknown>;

function nameOf(index: unknown): unknown {
  return typeof index === 'object' && index !== null ? (index as Bag)['IndexName'] : undefined;
}

function valid(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length >= 3 &&
    name.length <= 255 &&
    !/[^a-zA-Z0-9_.-]/.test(name)
  );
}

/**
 * A rename deletes the old index before creating the new one, so validate the whole list before
 * planning either phase.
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
