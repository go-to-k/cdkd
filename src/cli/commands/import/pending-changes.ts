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
 * NOT RECORDED, WARNED by key name (never value) instead, so a key the next
 * deploy will not apply is named:
 *  - the template value spells a dynamic reference, or the record holds a
 *    secret mask / `NoEcho` / derived-secret position for the key, or the
 *    baseline holds a mask there (a masked or reference-bearing value written
 *    into `properties` would be sent back as text);
 *  - a create-only path differs (recording it would make the next deploy
 *    REPLACE the adopted resource; CloudFormation's import never replaces);
 *  - `Tags` in a shape this module cannot merge.
 *
 * NOT RECORDED, SILENTLY: a key AWS's read does not report at all (write-only
 * or unread members are not evidence of a difference), and a key whose only
 * differences are members AWS does not report.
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
import { isDeepStrictEqual } from 'node:util';
import { computeDriftChanges } from '../drift/compare-changes.js';
import { revertPathSegments } from '../drift/redaction.js';
import { carriesSecretMask } from '../../../deployment/secret-redaction.js';
import { valueMentionsDynamicReference } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import {
  createOnlyChangeRequiresReplacement,
  getCreateOnlyPropertyPaths,
} from '../../../provisioning/create-only-properties.js';
import { tagsHeld } from '../../../deployment/unsettled-convergence.js';
import type { ResourceProvider, ReadCurrentStateContext } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { hasOwnKey } from '../../../utils/own-keys.js';
import { logicalIdShown, resourceTypeShown } from '../../../provisioning/composite-id.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { getLogger } from '../../../utils/logger.js';

/** What {@link reconcileImportedProperties} did to one record. */
export interface PendingChangeOutcome {
  /** Top-level keys whose `properties` value now holds AWS's. */
  recorded: string[];
  /** Differing keys left at the template's value, so the next deploy will not apply them. */
  unrecorded: { key: string; reason: UnrecordedReason }[];
}

export type UnrecordedReason = 'secret' | 'create-only' | 'tags-shape';

/** The tag key. */
const TAGS = 'Tags';

/**
 * Compare `resource.properties` (the template's, as the import resolved them)
 * against `observed` (the redacted baseline the import read) and record AWS's
 * value for each top-level key that differs, mutating `resource.properties`.
 * Never throws for a comparison it cannot make: a throw leaves the record
 * untouched and is the caller's to report.
 */
export async function reconcileImportedProperties(args: {
  logicalId: string;
  resource: ResourceState;
  provider: ResourceProvider;
  observed: Record<string, unknown>;
  readContext?: ReadCurrentStateContext;
}): Promise<PendingChangeOutcome> {
  const { logicalId, resource, provider, observed } = args;
  const properties = resource.properties ?? {};
  // The TEMPLATE bag against the live one: a view with no observed baseline is
  // what `cdkd drift` compares for a record that has none.
  const { observedProperties: _baseline, ...view } = resource;
  const changes = await computeDriftChanges({
    resource: view as ResourceState,
    logicalId,
    provider,
    comparisonBaseline: properties,
    aws: observed,
    // No principal lookup: a unique id AWS reports where the template names an
    // ARN means the principal was re-created, which the template's ARN fixes.
    resolvePrincipalUniqueId: async () => undefined,
    ...(args.readContext && { readContext: args.readContext }),
  });
  // Group the differences by the top-level key they sit under.
  const byKey = new Map<string, { awsReported: boolean }>();
  for (const change of changes) {
    const key = topLevelKeyOf(change.path, properties);
    if (key === undefined) continue;
    const entry = byKey.get(key) ?? { awsReported: false };
    if (change.awsValue !== undefined) entry.awsReported = true;
    byKey.set(key, entry);
  }
  const outcome: PendingChangeOutcome = { recorded: [], unrecorded: [] };
  // `Tags` is judged by merge, whatever the comparator said about extra tags.
  byKey.delete(TAGS);
  const differing = [...byKey]
    .filter(([key, { awsReported }]) => awsReported && hasOwnKey(observed, key))
    .map(([key]) => key);
  const createOnly =
    differing.length > 0 ? await getCreateOnlyPropertyPaths(resource.resourceType) : [];
  for (const key of differing.sort()) {
    if (secretBearingKey(resource, observed, key)) {
      outcome.unrecorded.push({ key, reason: 'secret' });
      continue;
    }
    if (
      createOnlyChangeRequiresReplacement(
        createOnly,
        key,
        properties[key],
        observed[key],
        isDeepStrictEqual
      )
    ) {
      outcome.unrecorded.push({ key, reason: 'create-only' });
      continue;
    }
    properties[key] = structuredClone(observed[key]);
    outcome.recorded.push(key);
  }
  if (hasOwnKey(properties, TAGS) && hasOwnKey(observed, TAGS)) {
    const tags = mergedTags(properties[TAGS], observed[TAGS]);
    if (tags === 'shape') {
      outcome.unrecorded.push({ key: TAGS, reason: 'tags-shape' });
    } else if (tags !== undefined) {
      if (secretBearingKey(resource, observed, TAGS)) {
        outcome.unrecorded.push({ key: TAGS, reason: 'secret' });
      } else {
        properties[TAGS] = tags;
        outcome.recorded.push(TAGS);
      }
    }
  }
  resource.properties = properties;
  return outcome;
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
  const declared = (resource.properties ?? {})[key];
  if (valueMentionsDynamicReference(declared) || carriesSecretMask(declared)) return true;
  if (valueMentionsDynamicReference(observed[key]) || carriesSecretMask(observed[key])) return true;
  const coordinates = [
    ...(Array.isArray(resource.noEchoLeaves) ? resource.noEchoLeaves : []),
    ...(Array.isArray(resource.derivedSecretLeaves) ? resource.derivedSecretLeaves : []),
    ...(Array.isArray(resource.observedMaskedLeaves) ? resource.observedMaskedLeaves : []),
  ];
  if (coordinates.some((c) => Array.isArray(c) && c[0] === key)) return true;
  for (const field of [
    resource.maskedPropertyFingerprints,
    resource.maskedPropertyInputFingerprints,
  ]) {
    if (field !== null && typeof field === 'object' && hasOwnKey(field, key)) return true;
  }
  return false;
}

/**
 * The template's tags at AWS's values (a tag AWS lacks left out), `undefined`
 * when AWS holds every template tag as declared, `'shape'` when either side
 * is not a CloudFormation tag list or tag map.
 */
function mergedTags(declared: unknown, live: unknown): unknown {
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

function tagMap(value: unknown): Map<string, unknown> | undefined {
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
    if (o.outcome.unrecorded.length === 0) continue;
    const keys = o.outcome.unrecorded.map((u) => `${u.key} (${reasonText(u.reason)})`).join(', ');
    logger.warn(
      safeMsg`${logicalIdShown(id)} (${resourceTypeShown(o.resourceType)}) in ${stackLabel} differs from the ` +
        safeMsg`template in AWS at ${keys}. State records the template's value there, so the next ` +
        `'cdkd diff' does not show the difference and 'cdkd deploy' will not apply it: compare the ` +
        `resource in AWS with the template, and change one of them to match.`
    );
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
    case 'create-only':
      return 'create-only: applying it would replace the resource';
    case 'tags-shape':
      return 'tags in a shape cdkd cannot merge';
  }
}
