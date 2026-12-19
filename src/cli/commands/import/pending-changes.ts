/**
 * go-to-k/cdkd#8212: an imported record's `properties` must not claim a value
 * AWS does not hold.
 *
 * `cdkd import` records the template's resolved properties, but adopting a
 * resource sends nothing to AWS. Where AWS holds another value, a record
 * claiming the template's would read as already applied: `cdkd diff` shows
 * nothing, `cdkd deploy` sends nothing, and `cdkd drift` compares the live
 * value against a baseline read from the same AWS, so it is silent too. This
 * module compares each adopted record's template properties against the
 * baseline the import just read from AWS, under `cdkd drift`'s own comparison
 * rules (`computeDriftChanges`), and records AWS's value for each top-level
 * key that differs. The next diff then shows the template's change as pending
 * and the next deploy applies it.
 *
 * WHAT IS RECORDED is the REDACTED observed baseline's value, never a raw
 * readback: the same bag the import already persists as `observedProperties`,
 * so this adds no value to state that state did not already hold.
 *
 * A key or member AWS's read does not report differs like any other value:
 * the readback contract (`ResourceProvider.readCurrentState`) reports what the
 * provider manages, an unreadable path is the provider's `getDriftUnknownPaths`
 * (ignored by the comparison, a list path through `*` included,
 * go-to-k/cdkd#8428), and on a Cloud Control record the schema's write-only
 * and read-only paths are looked up and ignored, as `cdkd drift` does for a
 * record compared against its template. An absent top-level key is
 * recorded absent, so the next deploy adds it.
 *
 * NOT RECORDED, WARNED by key name (never value) instead, so a key the next
 * deploy will not apply is named:
 *  - the record holds a secret mask / `NoEcho` / derived-secret position for
 *    the key, or either side holds a mask or a dynamic reference there (a
 *    masked or reference-bearing value written into `properties` would be
 *    sent back as text);
 *  - the template value holds a secret the comparison skipped (a dynamic
 *    reference this import does not resolve, a `NoEcho` mask), so it was not
 *    compared;
 *  - the next diff would REPLACE the resource for the recorded value, by the
 *    DIFF's own verdict (`DiffCalculator.compareProperties`: hand rules, then
 *    the schema's create-only paths); CloudFormation's import never replaces;
 *  - `Tags` in a shape this module cannot merge.
 *
 * `Tags` MERGE, as the deploy merges them (`MERGE_SEMANTICS_KEYS`): a tag AWS
 * holds that the template does not declare is not a difference, and the
 * recorded list names only the template's tags (at AWS's values, a tag AWS
 * lacks left out), so the next deploy adds or corrects the template's tags and
 * never removes a tag another tool put on the resource.
 *
 * A resource with no comparable baseline (its provider reads nothing back,
 * the read failed or found nothing, or the baseline was refused) cannot be
 * compared; the caller names it in one warning.
 */
import { computeDriftChanges } from '../drift/compare-changes.js';
import { revertPathSegments } from '../drift/redaction.js';
import { writeOnlyDriftPaths } from '../drift/baseline-keys.js';
import { natSecondaryReadback } from '../drift/nat-secondary-readback.js';
import { recordedSecrecyOf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { getReadOnlyPropertyPaths } from '../../../provisioning/read-only-properties.js';
import { DiffCalculator } from '../../../analyzer/diff-calculator.js';
import { tagsHeld } from '../../../deployment/unsettled-convergence.js';
import type { ResourceProvider, ReadCurrentStateContext } from '../../../types/resource.js';
import type { PropertyDrift } from '../../../analyzer/drift-calculator.js';
import type { ResourceState } from '../../../types/state.js';
import { hasOwnKey } from '../../../utils/own-keys.js';
import { logicalIdShown, resourceTypeShown } from '../../../provisioning/composite-id.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { withDeclaredAtMaskedPlaceholders } from '../../../provisioning/cloud-control/read-masked-members.js';
import type { getLogger } from '../../../utils/logger.js';

/** What {@link reconcileImportedProperties} decided for one record. */
export interface PendingChangeOutcome {
  /** Top-level keys whose value in {@link properties} is AWS's. */
  recorded: string[];
  /** Keys left at the template's value, so the next deploy will not apply a difference there. */
  unrecorded: { key: string; reason: UnrecordedReason }[];
  /**
   * The comparison's own changes (paths, the template's and AWS's value), so a
   * caller can act on the differing LEAVES, not whole keys (go-to-k/cdkd#8654).
   */
  changes: PropertyDrift[];
  /**
   * The record's `properties` with AWS's value at each recorded key. A NEW
   * bag: the caller writes it once every record of the stack is compared, so
   * a sibling's read context never sees a half-reconciled stack.
   */
  properties: Record<string, unknown>;
}

export type UnrecordedReason = 'secret' | 'secret-not-compared' | 'replacement' | 'tags-shape';

/** The tag key. */
const TAGS = 'Tags';

/**
 * Compare `resource.properties` (the template's, as the import resolved them)
 * against `observed` (the redacted baseline the import read) and answer the
 * bag to record, holding AWS's value at each top-level key that differs.
 * Never mutates `resource`.
 */
export async function reconcileImportedProperties(args: {
  logicalId: string;
  resource: ResourceState;
  provider: ResourceProvider;
  observed: Record<string, unknown>;
  readContext?: ReadCurrentStateContext;
}): Promise<PendingChangeOutcome> {
  const { logicalId, resource, provider } = args;
  const declared = resource.properties ?? {};
  const resourceType = resource.resourceType;
  // The TEMPLATE bag against the live one, as `cdkd drift` compares a record
  // with no observed baseline, with the same Cloud Control schema lookups it
  // makes for such a record.
  const cloudControl = resource.provisionedBy === 'cc-api';
  const changes = await computeDriftChanges({
    resource,
    againstTemplate: true,
    logicalId,
    provider,
    comparisonBaseline: declared,
    aws: args.observed,
    // No principal lookup: a unique id AWS reports where the template names an
    // ARN means the principal was re-created, which the template's ARN fixes.
    resolvePrincipalUniqueId: async () => undefined,
    ...(args.readContext && { readContext: args.readContext }),
    ...(cloudControl && {
      readOnlyPathsLookup: getReadOnlyPropertyPaths(resourceType),
      writeOnlyPathsLookup: writeOnlyDriftPaths(resourceType),
    }),
  });
  // Record the same count drift compares even when only the list was read.
  const observed = natSecondaryReadback(resourceType, args.observed, declared);
  const differing = new Set<string>();
  let tagsCompared = false;
  for (const change of changes) {
    const key = topLevelKeyOf(change.path, declared);
    if (key === TAGS) tagsCompared = true;
    else if (key !== undefined) differing.add(key);
  }
  const unrecorded: PendingChangeOutcome['unrecorded'] = [];
  const candidate: Record<string, unknown> = structuredClone(declared);
  // go-to-k/cdkd#8506: a member the read returns masked keeps the template's value.
  const recordable = withDeclaredAtMaskedPlaceholders(resourceType, observed, declared);
  const pending: string[] = [];
  for (const key of [...differing].sort()) {
    if (secretBearingKey(resource, observed, key)) {
      unrecorded.push({ key, reason: 'secret' });
      continue;
    }
    if (hasOwnKey(recordable, key)) candidate[key] = structuredClone(recordable[key]);
    else delete candidate[key];
    pending.push(key);
  }
  // `Tags` merge, whatever the comparator said about tags only AWS holds. A
  // read reporting no `Tags` key reports no tags, unless the comparison left
  // `Tags` out (a write-only or unreadable path: never evidence).
  if (hasOwnKey(declared, TAGS) && (hasOwnKey(observed, TAGS) || tagsCompared)) {
    const tags = mergedTags(declared[TAGS], hasOwnKey(observed, TAGS) ? observed[TAGS] : undefined);
    if (tags === 'shape') {
      unrecorded.push({ key: TAGS, reason: 'tags-shape' });
    } else if (tags !== undefined) {
      if (secretBearingKey(resource, observed, TAGS)) {
        unrecorded.push({ key: TAGS, reason: 'secret' });
      } else {
        candidate[TAGS] = tags;
        pending.push(TAGS);
      }
    }
  }
  // A secret the comparison skips (a dynamic reference, a `NoEcho` mask) was
  // never compared: say so.
  for (const key of Object.keys(declared).sort()) {
    if (differing.has(key) || key === TAGS) continue;
    if (recordedSecrecyOf(resource, { field: 'properties', key }) !== 'clear') {
      unrecorded.push({ key, reason: 'secret-not-compared' });
    }
  }
  // The next diff compares the template against what is recorded: a recorded
  // key it would REPLACE the resource for goes back to the template's value.
  // Repeated, since a hand rule may read a sibling the previous round restored.
  if (pending.length > 0) {
    const diff = new DiffCalculator();
    for (;;) {
      const verdicts = await diff.compareProperties(resourceType, candidate, declared);
      const replacing = verdicts
        .filter((v) => v.requiresReplacement && pending.includes(v.path))
        .map((v) => v.path);
      if (replacing.length === 0) break;
      for (const key of replacing) {
        candidate[key] = structuredClone(declared[key]);
        pending.splice(pending.indexOf(key), 1);
        unrecorded.push({ key, reason: 'replacement' });
      }
    }
  }
  unrecorded.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { recorded: pending.sort(), unrecorded, changes, properties: candidate };
}

/** The top-level key of `properties` a comparator path sits under. */
function topLevelKeyOf(path: string, properties: Record<string, unknown>): string | undefined {
  if (hasOwnKey(properties, path)) return path;
  for (const key of Object.keys(properties)) {
    if (path.startsWith(`${key}.`) || path.startsWith(`${key}[`)) return key;
  }
  const head = revertPathSegments(path)[0];
  return typeof head === 'string' && hasOwnKey(properties, head) ? head : undefined;
}

/**
 * Whether `key` carries anything secret on either side: a dynamic reference
 * or a mask in the template value, a mask in AWS's redacted value, or a
 * coordinate a secret-tracking field of the record names under it.
 */
function secretBearingKey(
  resource: ResourceState,
  observed: Record<string, unknown>,
  key: string
): boolean {
  if (recordedSecrecyOf(resource, { field: 'properties', key }) !== 'clear') return true;
  if (recordedSecrecyOf({ properties: observed }, { field: 'properties', key }) !== 'clear') {
    return true;
  }
  const coordinates = [
    ...(Array.isArray(resource.derivedSecretLeaves) ? resource.derivedSecretLeaves : []),
    ...(Array.isArray(resource.observedMaskedLeaves) ? resource.observedMaskedLeaves : []),
  ];
  if (coordinates.some((c) => Array.isArray(c) && c[0] === key)) return true;
  const inputs = resource.maskedPropertyInputFingerprints;
  return inputs !== null && typeof inputs === 'object' && hasOwnKey(inputs, key);
}

/**
 * The template's tags at AWS's values (a tag AWS lacks left out), `undefined`
 * when AWS holds every template tag as declared, `'shape'` when either side
 * is not a CloudFormation tag list or tag map.
 */
function mergedTags(declared: unknown, live: unknown): unknown {
  if (tagMap(declared) === undefined) return 'shape';
  if (tagsHeld(declared, live)) return undefined;
  const liveMap = tagMap(live);
  if (liveMap === undefined) return 'shape';
  if (Array.isArray(declared)) {
    const out: unknown[] = [];
    for (const entry of declared) {
      const { Key } = (entry ?? {}) as { Key?: unknown };
      if (typeof Key !== 'string') return 'shape';
      if (liveMap.has(Key)) out.push({ ...(entry as object), Value: liveMap.get(Key) });
    }
    return out;
  }
  if (declared !== null && typeof declared === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(declared)) {
      if (liveMap.has(key))
        Object.defineProperty(out, key, {
          value: liveMap.get(key),
          enumerable: true,
          writable: true,
          configurable: true,
        });
    }
    return out;
  }
  return 'shape';
}

export function tagMap(value: unknown): Map<string, unknown> | undefined {
  if (value === undefined || value === null) return new Map();
  if (Array.isArray(value)) {
    const map = new Map<string, unknown>();
    for (const entry of value) {
      if (entry === null || typeof entry !== 'object') return undefined;
      const { Key, Value } = entry as { Key?: unknown; Value?: unknown };
      if (typeof Key !== 'string') return undefined;
      map.set(Key, Value);
    }
    return map;
  }
  if (typeof value === 'object') return new Map(Object.entries(value as Record<string, unknown>));
  return undefined;
}

/**
 * The import's report of {@link reconcileImportedProperties} over a stack:
 * one info line naming the resources whose pending changes were recorded, one
 * warning per resource with a key left unapplied, and one warning naming the
 * resources that could not be compared. Logical ids, types and KEYS only,
 * never a value.
 */
export function reportImportedPendingChanges(
  logger: Pick<ReturnType<typeof getLogger>, 'info' | 'warn'>,
  stackLabel: string,
  outcomes: ReadonlyMap<string, { resourceType: string; outcome: PendingChangeOutcome }>,
  uncompared: ReadonlyMap<string, string>
): void {
  const recorded = [...outcomes]
    .filter(([, o]) => o.outcome.recorded.length > 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (recorded.length > 0) {
    const listed = recorded
      .map(([id, o]) => safeMsg`${logicalIdShown(id)} (${o.outcome.recorded.join(', ')})`)
      .join(', ');
    logger.info(
      safeMsg`${recorded.length} imported resource(s) in ${stackLabel} differ from the template in AWS: ${listed}. ` +
        `State records AWS's values for those properties, so the next 'cdkd diff' shows the template's ` +
        `change and 'cdkd deploy' applies it.`
    );
  }
  for (const [id, o] of [...outcomes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const differing = o.outcome.unrecorded.filter((u) => u.reason !== 'secret-not-compared');
    const notCompared = o.outcome.unrecorded.filter((u) => u.reason === 'secret-not-compared');
    if (differing.length > 0) {
      const keys = differing.map((u) => `${u.key} (${reasonText(u.reason)})`).join(', ');
      logger.warn(
        safeMsg`${logicalIdShown(id)} (${resourceTypeShown(o.resourceType)}) in ${stackLabel} differs from the ` +
          safeMsg`template in AWS at ${keys}. State records the template's value there, so the next ` +
          `'cdkd diff' does not show the difference and 'cdkd deploy' will not apply it: compare the ` +
          `resource in AWS with the template, and change one of them to match.`
      );
    }
    // No comparison was made here, so nothing is claimed to differ.
    if (notCompared.length > 0) {
      const keys = notCompared.map((u) => u.key).join(', ');
      logger.warn(
        safeMsg`${logicalIdShown(id)} (${resourceTypeShown(o.resourceType)}) in ${stackLabel}: ${keys} ` +
          (notCompared.length === 1
            ? `holds a secret, so 'cdkd import' did not compare it with AWS. If AWS holds another `
            : `hold a secret, so 'cdkd import' did not compare them with AWS. If AWS holds another `) +
          `value there, 'cdkd diff' does not show it and 'cdkd deploy' will not apply it.`
      );
    }
  }
  if (uncompared.size > 0) {
    const listed = [...uncompared]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([id, type]) => safeMsg`${logicalIdShown(id)} (${resourceTypeShown(type)})`)
      .join(', ');
    logger.warn(
      safeMsg`${uncompared.size} imported resource(s) in ${stackLabel} could not be compared with AWS: ${listed}. ` +
        `State records the template's properties for them, so a property AWS holds differently is not ` +
        `shown by 'cdkd diff' and will not be applied by 'cdkd deploy'.`
    );
  }
}

function reasonText(reason: UnrecordedReason): string {
  switch (reason) {
    case 'secret':
      return 'holds a secret or dynamic reference';
    case 'replacement':
      return 'applying it would replace the resource';
    case 'secret-not-compared':
      return 'holds a secret, not compared';
    case 'tags-shape':
      return 'tags in a shape cdkd cannot merge';
  }
}
