/**
 * Drifted top-level keys where AWS holds what the last deploy left (sent or removed) while the
 * baseline keeps the read taken before AWS applied it: reverting them would undo the deploy.
 */
import { alignMapKeys } from '../../../analyzer/drift-map-keys.js';
import type { PropertyDrift } from '../../../analyzer/drift-calculator.js';
import { savedListShowsWrite } from './saved-list-write.js';
import type { ResourceProvider } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { comparableRecordedValue } from '../../../deployment/deploy-engine/observed-capture-unapplied.js';
import { baselineIsTemplateList } from '../../../deployment/deploy-engine/untouched-list-entries.js';
import { isCapturedEmpty } from '../../../provisioning/cc-unset-at-capture.js';
import {
  elbv2AttributeKeys,
  elbv2AttributeValues,
} from '../../../provisioning/elbv2-attributes-patch.js';
import { repickedPaths, withoutRepicked } from '../../../provisioning/repicked-members.js';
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

/**
 * Whether a change is only in what AWS chose for a member the template omits. The comparison with
 * the template passes any value there, so AWS agreeing with it says nothing about what was sent.
 */
async function onlyInChosenMembers(
  record: ResourceState,
  outcome: DriftedOutcome,
  provider: ResourceProvider
): Promise<(change: PropertyDrift) => boolean> {
  const { resourceType, observedProperties } = record;
  const declared = record.properties ?? {};
  if (repickedPaths(resourceType, declared).length === 0) return () => false;
  const comparisonBaseline = withoutRepicked(resourceType, observedProperties ?? {}, declared);
  const others = await computeDriftChanges({
    resource: { ...record, observedProperties: comparisonBaseline },
    logicalId: outcome.logicalId,
    provider,
    comparisonBaseline,
    aws: withoutRepicked(resourceType, outcome.awsProperties, declared),
    resolvePrincipalUniqueId: async () => undefined,
  });
  return (change) => !others.some((other) => overlaps(other.path, change.path));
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

export function holdsMaskedPath(
  record: ResourceState,
  outcome: DriftedOutcome,
  key: string
): boolean {
  return maskedPathsOf(record, outcome).some((leaf) => overlaps(leaf, key));
}

/** The drifted keys whose removal the read right after still showed, and where AWS holds a value. */
export function removalShownDriftKeys(record: ResourceState, outcome: DriftedOutcome): string[] {
  return [...new Set(outcome.changes.map(topLevelKey))]
    .filter((key) => removalShown(record, key) && !holdsNothing(outcome.awsProperties, key))
    .sort();
}

export function sentUnshownDriftKeys(
  record: ResourceState,
  outcome: DriftedOutcome,
  provider?: ResourceProvider
): string[] {
  const unshown = sentUnshownKeysOf(record);
  const removals = new Set(removalShownDriftKeys(record, outcome));
  return [...new Set(outcome.changes.map(topLevelKey))]
    .filter(
      (key) =>
        (unshown.has(key) &&
          !savedListShowsWrite(record, key, provider) &&
          !baselineIsTemplateList(
            record.resourceType,
            key,
            record.observedProperties,
            record.properties
          )) ||
        removals.has(key)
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
  const isChosen = await onlyInChosenMembers(record, outcome, provider).catch(() => () => false);
  const held = candidates
    .filter((change) => !differing.some((d) => overlaps(d.path, change.path)) && !isChosen(change))
    .map(topLevelKey);
  return [...new Set([...removed, ...held])];
}
