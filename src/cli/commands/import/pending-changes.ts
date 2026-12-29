/**
 * Import sends nothing to AWS, so properties must record AWS's differing values, taken only from
 * the redacted baseline.
 */
import { computeDriftChanges } from '../drift/compare-changes.js';
import { revertPathSegments } from '../drift/redaction.js';
import { writeOnlyDriftPaths } from '../drift/baseline-keys.js';
import { natSecondaryReadback } from '../drift/nat-secondary-readback.js';
import { recordedSecrecyOf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { secretBearingKey, tagMap } from '../../../deployment/expected-baseline.js';
import { getReadOnlyPropertyPaths } from '../../../provisioning/read-only-properties.js';
import { DiffCalculator } from '../../../analyzer/diff-calculator.js';
import { tagsHeld } from '../../../deployment/unsettled-convergence.js';
import type { ResourceProvider, ReadCurrentStateContext } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { hasOwnKey } from '../../../utils/own-keys.js';
import { coerceCfnBoolean } from '../../../provisioning/config-shape.js';
import { unreadKeyOf } from '../../../provisioning/unread-keys.js';
import { logicalIdShown, resourceTypeShown } from '../../../provisioning/composite-id.js';
import {
  withoutEmptyNestedName,
  withoutGeneratedFallbackName,
} from '../../../provisioning/resource-name.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { withDeclaredAtMaskedPlaceholders } from '../../../provisioning/cloud-control/read-masked-members.js';
import type { getLogger } from '../../../utils/logger.js';

export interface PendingChangeOutcome {
  recorded: string[];
  unrecorded: { key: string; reason: UnrecordedReason }[];
  properties: Record<string, unknown>;
}

export type UnrecordedReason =
  | 'secret'
  | 'secret-not-compared'
  | 'replacement'
  | 'tags-shape'
  | 'not-read';

const TAGS = 'Tags';

export async function reconcileImportedProperties(args: {
  logicalId: string;
  resource: ResourceState;
  provider: ResourceProvider;
  observed: Record<string, unknown>;
  readContext?: ReadCurrentStateContext;
  /** What the read of `observed` noted it could not read: its value there is no AWS value. */
  unreadKeys?: ReadonlySet<string>;
}): Promise<PendingChangeOutcome> {
  const { logicalId, resource, provider } = args;
  const declared = resource.properties ?? {};
  const resourceType = resource.resourceType;
  const cloudControl = resource.provisionedBy === 'cc-api';
  const changes = await computeDriftChanges({
    resource,
    againstTemplate: true,
    logicalId,
    provider,
    comparisonBaseline: declared,
    aws: args.observed,
    // No principal lookup: a unique id where the template has an ARN means the principal was
    // re-created.
    resolvePrincipalUniqueId: async () => undefined,
    ...(args.readContext && { readContext: args.readContext }),
    ...(cloudControl && {
      readOnlyPathsLookup: getReadOnlyPropertyPaths(resourceType),
      writeOnlyPathsLookup: writeOnlyDriftPaths(resourceType),
    }),
  });
  const observed = natSecondaryReadback(resourceType, args.observed, declared);
  const differing = new Set<string>();
  let tagsCompared = false;
  for (const change of changes) {
    const key = topLevelKeyOf(change.path, declared);
    if (key === TAGS) tagsCompared = true;
    else if (key !== undefined) differing.add(key);
  }
  const unrecorded: PendingChangeOutcome['unrecorded'] = [];
  let candidate: Record<string, unknown> = structuredClone(declared);
  const recordable = withDeclaredAtMaskedPlaceholders(resourceType, observed, declared);
  const pending: string[] = [];
  const unread = new Set([...(args.unreadKeys ?? [])].map(unreadKeyOf));
  for (const key of Object.keys(declared).sort()) {
    if (unread.has(key)) unrecorded.push({ key, reason: 'not-read' });
  }
  for (const key of [...differing].sort()) {
    if (unread.has(key)) continue;
    if (secretBearingKey(resource, observed, key)) {
      unrecorded.push({ key, reason: 'secret' });
      continue;
    }
    if (hasOwnKey(recordable, key)) candidate[key] = structuredClone(recordable[key]);
    else delete candidate[key];
    pending.push(key);
  }
  // A recorded name the template does not declare would read as a removed name: a replacement.
  candidate = withoutGeneratedFallbackName(resourceType, declared, candidate);
  if (
    hasOwnKey(declared, TAGS) &&
    !unread.has(TAGS) &&
    (hasOwnKey(observed, TAGS) || tagsCompared)
  ) {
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
  for (const key of Object.keys(declared).sort()) {
    if (differing.has(key) || key === TAGS || unread.has(key)) continue;
    if (recordedSecrecyOf(resource, { field: 'properties', key }) !== 'clear') {
      unrecorded.push({ key, reason: 'secret-not-compared' });
    }
  }
  // Repeat until stable: a replacement rule may read a sibling key restored in the previous round.
  if (pending.length > 0) {
    const diff = new DiffCalculator();
    for (;;) {
      const verdicts = await diff.compareProperties(
        resourceType,
        withoutEmptyNestedName(resourceType, candidate),
        withoutEmptyNestedName(resourceType, declared)
      );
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
  return { recorded: pending.sort(), unrecorded, properties: candidate };
}

function topLevelKeyOf(path: string, properties: Record<string, unknown>): string | undefined {
  if (hasOwnKey(properties, path)) return path;
  for (const key of Object.keys(properties)) {
    if (path.startsWith(`${key}.`) || path.startsWith(`${key}[`)) return key;
  }
  const head = revertPathSegments(path)[0];
  return typeof head === 'string' && hasOwnKey(properties, head) ? head : undefined;
}

/** The true/false members of a declared tag that AWS holds otherwise, as AWS holds them. */
function liveTagFlags(declared: unknown, live: unknown): object {
  return Object.fromEntries(
    Object.entries(live ?? {}).filter(
      ([member, value]) =>
        typeof value === 'boolean' &&
        hasOwnKey(declared as object, member) &&
        coerceCfnBoolean((declared as Record<string, unknown>)[member]) !== value
    )
  );
}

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
      if (liveMap.has(Key)) {
        const held = (Array.isArray(live) ? (live as unknown[]) : []).find(
          (tag) => (tag as { Key?: unknown }).Key === Key
        );
        out.push({ ...(entry as object), ...liveTagFlags(entry, held), Value: liveMap.get(Key) });
      }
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
    const differing = o.outcome.unrecorded.filter(
      (u) => u.reason !== 'secret-not-compared' && u.reason !== 'not-read'
    );
    const unreadKeys = o.outcome.unrecorded.filter((u) => u.reason === 'not-read');
    const notCompared = o.outcome.unrecorded.filter((u) => u.reason === 'secret-not-compared');
    if (differing.length > 0) {
      const keys = differing.map((u) => `${u.key} (${reasonText(u.reason)})`).join(', ');
      const reported = differing.filter((u) => u.reason === 'replacement').map((u) => u.key);
      logger.warn(
        safeMsg`${logicalIdShown(id)} (${resourceTypeShown(o.resourceType)}) in ${stackLabel} differs from the ` +
          safeMsg`template in AWS at ${keys}. State records the template's value there, so the next ` +
          `'cdkd diff' does not show the difference and 'cdkd deploy' will not apply it: compare the ` +
          `resource in AWS with the template, and change one of them to match.` +
          (reported.length > 0 ? safeMsg` 'cdkd drift' reports ${reported.join(', ')}.` : '')
      );
    }
    if (unreadKeys.length > 0) {
      const keys = unreadKeys.map((u) => u.key).join(', ');
      logger.warn(
        safeMsg`${logicalIdShown(id)} (${resourceTypeShown(o.resourceType)}) in ${stackLabel}: cdkd could ` +
          safeMsg`not read ${keys} from AWS, so 'cdkd import' did not compare it and State keeps what the ` +
          `template declares there. If AWS holds another value, 'cdkd diff' does not show it and ` +
          `'cdkd deploy' will not apply it.`
      );
    }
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
    case 'not-read':
      return 'not read from AWS';
  }
}
