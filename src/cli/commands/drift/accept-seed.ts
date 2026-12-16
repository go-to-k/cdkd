/**
 * go-to-k/cdkd#8439: `--accept` writes each accepted change into the STORED
 * baseline. When a provider's `canonicalizeDriftPair` completed a block the
 * stored baseline lacks (one captured before the read mapped it: a Glue view's
 * `ViewDefinition`, a connection's `AuthenticationConfiguration`), an accepted
 * path inside that block would create it holding the accepted member alone,
 * and the next drift would compare that partial block, which is no longer
 * legacy-shaped, against the full live one. So the missing container is first
 * seeded from the completed baseline, then the accepted value written into it.
 */
import { defineOwnKey, ownValue } from '../../../utils/own-keys.js';
import { isPlainRecord } from './revert-merge.js';

type Bag = Record<string, unknown>;

interface PairProvider {
  canonicalizeDriftProperties?(resourceType: string, properties: Bag): Bag;
  canonicalizeDriftPair?(
    resourceType: string,
    baseline: Bag,
    aws: Bag,
    properties?: Bag
  ): Promise<{ baseline: Bag; aws: Bag }>;
}

/**
 * The baseline the comparison used, when the provider's pair rule changed the
 * stored one; `undefined` when it has none, changed nothing, or threw (the
 * accept then writes as before).
 */
export async function pairCompletedBaseline(
  provider: PairProvider,
  resourceType: string,
  stored: Bag,
  aws: Bag,
  properties: Bag
): Promise<Bag | undefined> {
  if (!provider.canonicalizeDriftPair) return undefined;
  const side = (bag: Bag): Bag =>
    provider.canonicalizeDriftProperties
      ? provider.canonicalizeDriftProperties(resourceType, bag)
      : bag;
  try {
    const baseline = side(stored);
    const pair = await provider.canonicalizeDriftPair(
      resourceType,
      baseline,
      side(aws),
      properties
    );
    return pair.baseline === baseline ? undefined : pair.baseline;
  } catch {
    return undefined;
  }
}

/**
 * Copy into `target` the first container on `path` that `target` lacks, from
 * `completed`, when `completed` holds it as an object. A container `target`
 * holds, malformed or not, is left alone; nothing is copied for a path whose
 * containers are all present.
 */
export function seedMissingContainer(target: Bag, completed: Bag, path: string): void {
  const segments = path.split('.');
  let cursor: Bag = target;
  let source: unknown = completed;
  for (let i = 0; i < segments.length - 1; i++) {
    const key = segments[i]!;
    const next = ownValue(cursor, key);
    const from = isPlainRecord(source) ? ownValue(source, key) : undefined;
    if (isPlainRecord(next)) {
      cursor = next;
      source = from;
      continue;
    }
    if (next === undefined && isPlainRecord(from)) defineOwnKey(cursor, key, structuredClone(from));
    return;
  }
}
