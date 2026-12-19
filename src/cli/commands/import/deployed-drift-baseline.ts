/**
 * go-to-k/cdkd#8654: a `--migrate-from-cloudformation` record whose
 * `properties` come from the template CloudFormation last DEPLOYED keeps them
 * (go-to-k/cdkd#6840: CloudFormation leaves an out-of-band change alone on
 * its next update, so the next `cdkd deploy` does too). Its drift baseline,
 * though, is the import's own read of AWS, which already holds an
 * out-of-band change made while CloudFormation managed the stack: left as
 * read, `cdkd drift` compares AWS with itself and never reports a difference
 * CloudFormation's drift detection does.
 *
 * So each top-level key where AWS differs from the deployed properties (the
 * #8212 comparison, `reconcileImportedProperties`) takes the DEPLOYED value
 * in the baseline: `cdkd drift` then reports it as drift (expected the
 * deployed value, actual AWS's), `--revert` restores it and `--accept` keeps
 * AWS's, as for a change made after the migration.
 *
 * WHAT IS WRITTEN is the record's own `properties` value at that key, which
 * state already persists, so no value reaches state that it did not hold. A
 * key holding a secret on either side (`reason: 'secret'`) keeps AWS's read
 * and is WARNED by key name: a secret position cannot be compared.
 */
import type { ResourceState } from '../../../types/state.js';
import { hasOwnKey } from '../../../utils/own-keys.js';
import { logicalIdShown, resourceTypeShown } from '../../../provisioning/composite-id.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { getLogger } from '../../../utils/logger.js';
import { tagMap, type PendingChangeOutcome } from './pending-changes.js';

const TAGS = 'Tags';

/** What {@link seedDeployedDifferences} did for one record. */
export interface DeployedDifferenceOutcome {
  /** Top-level keys whose baseline now holds the deployed value. */
  seeded: string[];
  /** Differing keys left at AWS's read: they hold a secret, or `Tags` in a shape cdkd cannot merge. */
  unseeded: { key: string; reason: 'secret' | 'tags-shape' }[];
}

/**
 * Write the deployed value into `resource.observedProperties` at each key
 * the comparison found differing in AWS. `outcome` is
 * `reconcileImportedProperties`' answer for this record, whose `recorded`
 * keys (and keys left unrecorded only because recording AWS's value would
 * replace the resource) are the differing ones.
 */
export function seedDeployedDifferences(
  resource: ResourceState,
  outcome: PendingChangeOutcome
): DeployedDifferenceOutcome {
  const observed = resource.observedProperties;
  const declared = resource.properties ?? {};
  if (observed === undefined) return { seeded: [], unseeded: [] };
  const differing = new Set(outcome.recorded);
  for (const u of outcome.unrecorded) if (u.reason === 'replacement') differing.add(u.key);
  const unseeded: DeployedDifferenceOutcome['unseeded'] = [];
  for (const u of outcome.unrecorded) {
    if (u.reason === 'secret' || u.reason === 'tags-shape')
      unseeded.push({ key: u.key, reason: u.reason });
  }
  const seeded: string[] = [];
  for (const key of [...differing].sort()) {
    if (key === TAGS) {
      const tags = deployedTagsOverLive(declared[TAGS], observed[TAGS]);
      if (tags === undefined) {
        unseeded.push({ key: TAGS, reason: 'tags-shape' });
        continue;
      }
      observed[TAGS] = tags;
    } else if (hasOwnKey(declared, key)) {
      observed[key] = structuredClone(declared[key]);
    } else {
      delete observed[key];
    }
    seeded.push(key);
  }
  unseeded.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { seeded, unseeded };
}

/**
 * AWS's tags with each tag the deployed template declares at its deployed
 * value (one AWS lacks added), in AWS's shape: a tag only AWS holds stays, so
 * drift never reports another tool's tag. `undefined` for a shape cdkd cannot
 * merge.
 */
function deployedTagsOverLive(declared: unknown, live: unknown): unknown {
  const want = tagMap(declared);
  const have = tagMap(live);
  if (want === undefined || have === undefined) return undefined;
  const merged = new Map(have);
  for (const [k, v] of want) merged.set(k, v);
  if (live !== undefined && live !== null && !Array.isArray(live)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of merged) {
      Object.defineProperty(out, k, {
        value: v,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return [...merged].map(([Key, Value]) => ({ Key, Value }));
}

/**
 * One info line naming the migrated resources whose baseline now carries a
 * deployed value, and one warning per resource with a differing key drift
 * cannot report. Logical ids, types and keys only, never a value.
 */
export function reportDeployedDifferences(
  logger: Pick<ReturnType<typeof getLogger>, 'info' | 'warn'>,
  stackLabel: string,
  outcomes: ReadonlyMap<string, { resourceType: string; outcome: DeployedDifferenceOutcome }>
): void {
  const sorted = [...outcomes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const seeded = sorted.filter(([, o]) => o.outcome.seeded.length > 0);
  if (seeded.length > 0) {
    const listed = seeded
      .map(([id, o]) => safeMsg`${logicalIdShown(id)} (${o.outcome.seeded.join(', ')})`)
      .join(', ');
    logger.info(
      safeMsg`${seeded.length} migrated resource(s) in ${stackLabel} differ in AWS from the template CloudFormation last deployed: ${listed}. ` +
        `As in CloudFormation, 'cdkd deploy' leaves those values alone; 'cdkd drift' reports them, ` +
        `'--revert' restores the deployed values and '--accept' keeps AWS's.`
    );
  }
  for (const [id, o] of sorted) {
    if (o.outcome.unseeded.length === 0) continue;
    const keys = o.outcome.unseeded
      .map(
        (u) =>
          `${u.key} (${u.reason === 'secret' ? 'holds a secret' : 'tags in a shape cdkd cannot merge'})`
      )
      .join(', ');
    logger.warn(
      safeMsg`${logicalIdShown(id)} (${resourceTypeShown(o.resourceType)}) in ${stackLabel} differs in AWS from the ` +
        safeMsg`template CloudFormation last deployed at ${keys}, so 'cdkd drift' does not report it: compare ` +
        `the resource in AWS with the template, and change one of them to match.`
    );
  }
}
