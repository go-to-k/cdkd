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
 * So each LEAF where AWS differs from the deployed properties (the #8212
 * comparison, `reconcileImportedProperties`, which reports leaf paths) takes
 * the DEPLOYED value in the baseline, written into a copy of AWS's read:
 * `cdkd drift` then reports it (expected the deployed value, actual AWS's),
 * `--revert` restores it and `--accept` keeps AWS's, as for a change made
 * after the migration. Only the differing leaves change, so a member AWS
 * fills in that the template never sets (a default) stays as read and is not
 * reported; a scalar takes AWS's type where the template spells it as a
 * string (`"60"` for `60`), so a revert that restores the value converges.
 *
 * WHAT IS WRITTEN is the record's own `properties` value at that leaf, which
 * state already persists; the caller runs the bag back through the state
 * redaction. A key holding a secret on either side (`reason: 'secret'`)
 * keeps AWS's read and is WARNED by key name: a secret position cannot be
 * compared.
 */
import type { ResourceState } from '../../../types/state.js';
import { hasOwnKey } from '../../../utils/own-keys.js';
import { logicalIdShown, resourceTypeShown } from '../../../provisioning/composite-id.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { getLogger } from '../../../utils/logger.js';
import { revertPathSegments } from '../drift/redaction.js';
import { tagMap, type PendingChangeOutcome } from './pending-changes.js';

const TAGS = 'Tags';

/** What {@link seedDeployedDifferences} decided for one record. */
export interface DeployedDifferenceOutcome {
  /** Top-level keys whose baseline now holds the deployed value at a differing leaf. */
  seeded: string[];
  /** Differing keys left at AWS's read: they hold a secret, or `Tags` in a shape cdkd cannot merge. */
  unseeded: { key: string; reason: 'secret' | 'tags-shape' }[];
  /** The baseline to record: AWS's read with the deployed value at each differing leaf. */
  baseline: Record<string, unknown> | undefined;
}

/**
 * The baseline for `resource`: a copy of its `observedProperties` with the
 * deployed value at each leaf `outcome` (that record's
 * `reconcileImportedProperties` answer) found differing under a key it would
 * record, or leave unrecorded only because recording AWS's value would
 * replace the resource. Never mutates `resource`.
 */
export function seedDeployedDifferences(
  resource: ResourceState,
  outcome: PendingChangeOutcome
): DeployedDifferenceOutcome {
  const read = resource.observedProperties;
  if (read === undefined) return { seeded: [], unseeded: [], baseline: undefined };
  const declared = resource.properties ?? {};
  const differing = new Set(outcome.recorded);
  for (const u of outcome.unrecorded) if (u.reason === 'replacement') differing.add(u.key);
  const unseeded: DeployedDifferenceOutcome['unseeded'] = [];
  for (const u of outcome.unrecorded) {
    if (u.reason === 'secret' || u.reason === 'tags-shape')
      unseeded.push({ key: u.key, reason: u.reason });
  }
  const baseline = structuredClone(read);
  const seeded = new Set<string>();
  if (differing.has(TAGS)) {
    const tags = deployedTagsOverLive(declared[TAGS], baseline[TAGS]);
    if (tags === undefined) unseeded.push({ key: TAGS, reason: 'tags-shape' });
    else {
      baseline[TAGS] = tags;
      seeded.add(TAGS);
    }
  }
  for (const change of outcome.changes) {
    const segments = revertPathSegments(change.path);
    const key = segments[0];
    if (typeof key !== 'string' || key === TAGS || !differing.has(key)) continue;
    if (!hasOwnKey(declared, key)) continue;
    if (!setLeaf(baseline, segments, inAwsType(change.stateValue, change.awsValue))) {
      // A shape the read does not share (a scalar where the template holds a
      // struct): the whole deployed value, which drift reports as it stands.
      baseline[key] = structuredClone(declared[key]);
    }
    seeded.add(key);
  }
  unseeded.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { seeded: [...seeded].sort(), unseeded, baseline: seeded.size > 0 ? baseline : read };
}

/**
 * `deployed` in the scalar type AWS reports at that leaf, when the template
 * spells it otherwise (a `Number` parameter's `"60"` for AWS's `60`); any
 * other value as it is.
 */
function inAwsType(deployed: unknown, aws: unknown): unknown {
  if (typeof deployed === 'string') {
    if (typeof aws === 'number' && deployed.trim() !== '' && Number.isFinite(Number(deployed))) {
      return Number(deployed);
    }
    if (typeof aws === 'boolean' && (deployed === 'true' || deployed === 'false')) {
      return deployed === 'true';
    }
  }
  if (typeof aws === 'string' && (typeof deployed === 'number' || typeof deployed === 'boolean')) {
    return String(deployed);
  }
  return structuredClone(deployed);
}

/** Write `value` at `segments` in `bag`, creating missing containers; false on a shape clash. */
function setLeaf(
  bag: Record<string, unknown>,
  segments: (string | number)[],
  value: unknown
): boolean {
  let node: unknown = bag;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    const next = segments[i + 1]!;
    if (node === null || typeof node !== 'object') return false;
    if (Array.isArray(node) !== (typeof seg === 'number')) return false;
    const container = node as Record<string | number, unknown>;
    let child = container[seg];
    if (child === undefined) {
      child = typeof next === 'number' ? [] : {};
      container[seg] = child;
    }
    node = child;
  }
  const last = segments[segments.length - 1]!;
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node) !== (typeof last === 'number')) return false;
  (node as Record<string | number, unknown>)[last] = value;
  return true;
}

/**
 * AWS's tags with each tag the deployed template declares at its deployed
 * value (one AWS lacks added), in AWS's shape, or the template's when AWS
 * reports none: a tag only AWS holds stays, so drift never reports another
 * tool's tag. `undefined` for a shape cdkd cannot merge.
 */
function deployedTagsOverLive(declared: unknown, live: unknown): unknown {
  const want = tagMap(declared);
  const have = tagMap(live);
  if (want === undefined || have === undefined) return undefined;
  const merged = new Map(have);
  for (const [k, v] of want) merged.set(k, v);
  const asMap =
    live === undefined || live === null ? !Array.isArray(declared) : !Array.isArray(live);
  if (asMap) {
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
