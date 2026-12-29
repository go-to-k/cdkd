/**
 * Drifted top-level keys where AWS holds what the last deploy left (sent or removed) while the
 * baseline keeps the read taken before AWS applied it: reverting them would undo the deploy.
 */
import { alignMapKeys } from '../../../analyzer/drift-map-keys.js';
import { calculateResourceDrift, type PropertyDrift } from '../../../analyzer/drift-calculator.js';
import { isBucketConfigurationList } from '../../../provisioning/positional-list-classification.js';
import type { ResourceProvider } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { comparableRecordedValue } from '../../../deployment/deploy-engine/observed-capture-unapplied.js';
import { baselineIsTemplateList } from '../../../deployment/deploy-engine/untouched-list-entries.js';
import { isCapturedEmpty } from '../../../provisioning/cc-unset-at-capture.js';
import {
  elbv2AttributeKeys,
  elbv2AttributeValues,
} from '../../../provisioning/elbv2-attributes-patch.js';
import { sentUnshownKeysOf } from '../../../state/sent-unshown-keys.js';
import { hasOwnKey } from '../../../utils/own-keys.js';
import { collectDynamicReferencePaths, collectSecretMaskPaths } from './secret-resolution.js';
import { computeDriftChanges } from './compare-changes.js';
import type { DriftedOutcome } from './outcome.js';

function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
}

function valueAt(bag: unknown, segments: readonly string[]): { found: boolean; value: unknown } {
  let node = bag;
  for (const segment of segments) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) {
      return { found: false, value: undefined };
    }
    if (!hasOwnKey(node as Record<string, unknown>, segment)) {
      return { found: false, value: undefined };
    }
    node = (node as Record<string, unknown>)[segment];
  }
  return { found: node !== undefined && node !== null, value: node };
}

function holdsSecretText(value: unknown): boolean {
  return value !== undefined && value !== null && !comparableRecordedValue(value);
}

function maskedPathsOf(record: ResourceState, outcome: DriftedOutcome): string[] {
  const leaves = [
    ...(record.noEchoLeaves ?? []),
    ...(record.derivedSecretLeaves ?? []),
    ...(record.observedMaskedLeaves ?? []),
  ].map((leaf) => leaf.map(String).join('.'));
  return [
    ...leaves,
    ...(outcome.maskedPaths ?? []),
    ...(outcome.uncertifiedPaths ?? []),
    ...(outcome.noEchoParameterPaths ?? []),
    ...(outcome.maskedEchoPaths ?? []),
    ...(outcome.derivedSecretPaths ?? []),
  ];
}

function removalShownKeysOf(record: ResourceState): readonly unknown[] {
  const keys =
    record.provisionedBy === 'cc-api' ? record.ccRemovalShownKeys : record.sdkRemovalShownKeys;
  return Array.isArray(keys) ? keys : [];
}

function removalShown(record: ResourceState, key: string): boolean {
  return !valueAt(record.properties, [key]).found && removalShownKeysOf(record).includes(key);
}

function holdsNothing(aws: unknown, key: string): boolean {
  const live = valueAt(aws, [key]);
  return !live.found || live.value === '' || isCapturedEmpty(live.value);
}

function removedByLastDeploy(record: ResourceState, key: string, aws: unknown): boolean {
  return removalShown(record, key) && holdsNothing(aws, key);
}

function topLevelKey(change: PropertyDrift): string {
  return (change.keys ?? change.path.split('.'))[0]!;
}

/** An attribute AWS holds at the value the deploy sent where the baseline holds another. */
function sentAttributeHeld(record: ResourceState, key: string, aws: unknown): boolean {
  const sent = elbv2AttributeValues(valueAt(record.properties, [key]).value);
  const live = elbv2AttributeValues(valueAt(aws, [key]).value);
  if (sent === undefined || live === undefined) return false;
  const baseline = elbv2AttributeValues(valueAt(record.observedProperties, [key]).value);
  return [...sent].some(
    ([name, value]) => live.get(name) === value && baseline?.get(name) !== value
  );
}

async function compareAgainstTemplate(
  record: ResourceState,
  outcome: DriftedOutcome,
  provider: ResourceProvider
): Promise<PropertyDrift[]> {
  return computeDriftChanges({
    resource: record,
    logicalId: outcome.logicalId,
    provider,
    comparisonBaseline: record.properties ?? {},
    aws: outcome.awsProperties,
    resolvePrincipalUniqueId: async () => undefined,
    againstTemplate: true,
  });
}

// Older captures marked whole S3 configuration lists unshown when S3 listed their IDs in another order.
function bucketSnapshotShowsWrite(record: ResourceState, key: string): boolean {
  const { resourceType, properties, observedProperties } = record;
  if (!isBucketConfigurationList(resourceType, key)) return false;
  const sent = properties?.[key];
  const read = observedProperties?.[key];
  if (
    !Array.isArray(sent) ||
    !Array.isArray(read) ||
    sent.length < 2 ||
    read.length !== sent.length ||
    !comparableRecordedValue(sent) ||
    !comparableRecordedValue(read)
  )
    return false;
  return (
    calculateResourceDrift(
      { [key]: sent },
      { [key]: read },
      {
        resourceType,
        declaredProperties: properties,
        unionWalkObjects: true,
      }
    ).length === 0
  );
}

export function sentUnshownDriftKeys(record: ResourceState, outcome: DriftedOutcome): string[] {
  const unshown = sentUnshownKeysOf(record);
  return [...new Set(outcome.changes.map(topLevelKey))]
    .filter(
      (key) =>
        (unshown.has(key) &&
          !bucketSnapshotShowsWrite(record, key) &&
          !baselineIsTemplateList(
            record.resourceType,
            key,
            record.observedProperties,
            record.properties
          )) ||
        (removalShown(record, key) && !holdsNothing(outcome.awsProperties, key))
    )
    .sort();
}

/**
 * Whole top-level keys: a revert sends a drifted key's whole baseline value. Never compares a
 * masked or secret-referencing value.
 */
export async function deploySentKeys(
  recorded: ResourceState,
  outcome: DriftedOutcome,
  provider: ResourceProvider
): Promise<string[]> {
  if (recorded.observedProperties === undefined) return [];
  // `outcome` is addressed by the keys its read holds.
  const record = {
    ...recorded,
    properties: alignMapKeys(
      recorded.resourceType,
      outcome.awsProperties,
      recorded.properties ?? {}
    ),
  };
  const secretPaths = new Set<string>();
  collectDynamicReferencePaths(record.properties ?? {}, secretPaths);
  collectSecretMaskPaths(record.properties ?? {}, secretPaths);
  const masked = [...maskedPathsOf(record, outcome), ...secretPaths];
  // Only a change at or around a masked or secret-bearing leaf is left out; its siblings decide.
  const eligible = outcome.changes.filter(
    (change) =>
      !masked.some((leaf) => overlaps(leaf, change.path)) &&
      !holdsSecretText(change.stateValue) &&
      !holdsSecretText(change.awsValue)
  );
  // Against the template, an ELBv2 attribute list matching every declared attribute takes the
  // template's list, so it is compared per attribute instead.
  const attributeKeys = new Set(elbv2AttributeKeys(record.resourceType));
  const removed = eligible
    .map(topLevelKey)
    .filter(
      (key) =>
        removedByLastDeploy(record, key, outcome.awsProperties) ||
        (attributeKeys.has(key) && sentAttributeHeld(record, key, outcome.awsProperties))
    );
  const candidates = eligible.filter((change) => {
    const segments = change.keys ?? change.path.split('.');
    return (
      !attributeKeys.has(segments[0]!) &&
      valueAt(record.properties, segments).found &&
      valueAt(outcome.awsProperties, segments).found
    );
  });
  if (candidates.length === 0) return [...new Set(removed)];
  let differing: PropertyDrift[];
  try {
    // A pair canonicalizer may read AWS; an "equal" verdict only refuses.
    differing = await compareAgainstTemplate(record, outcome, provider);
  } catch {
    try {
      const offline = Object.create(provider, {
        canonicalizeDriftPair: { value: undefined },
      }) as ResourceProvider;
      differing = await compareAgainstTemplate(record, outcome, offline);
    } catch {
      return [...new Set(removed)];
    }
  }
  const held = candidates
    .filter((change) => !differing.some((d) => overlaps(d.path, change.path)))
    .map(topLevelKey);
  return [...new Set([...removed, ...held])];
}
