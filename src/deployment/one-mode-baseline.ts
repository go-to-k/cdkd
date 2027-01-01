import { isDeepStrictEqual } from 'node:util';
import { withOneMode } from '../provisioning/exclusive-modes.js';
import { hasOwnKey } from '../utils/own-keys.js';
import type { ExpectedBaseline, ExpectedBaselineArgs } from './expected-baseline.js';

/** Keeps the settings of a mode AWS was switched to outside cdkd out of `expected`. */
export function keepOneMode(
  expected: ExpectedBaseline,
  { record, read, sentFrom }: ExpectedBaselineArgs,
  earlier: Record<string, unknown> | undefined
): void {
  const before = expected.baseline;
  const oneMode = withOneMode(
    record.resourceType,
    before,
    record.properties ?? {},
    record.provisionedBy,
    {
      read,
      earlier,
      removed: (key) => sentFrom?.some((bag) => hasOwnKey(bag, key)) === true,
    }
  );
  if (oneMode === before) return;
  const moved = Object.keys({ ...oneMode, ...before }).filter(
    (key) => !isDeepStrictEqual(oneMode[key], before[key])
  );
  expected.baseline = oneMode;
  expected.seeded = [...new Set([...expected.seeded, ...moved])].sort();
}
