/**
 * Drifted top-level keys where AWS holds what the last deploy sent while the baseline keeps the
 * read taken before AWS applied it: reverting them would undo the deploy.
 */
import type { PropertyDrift } from '../../../analyzer/drift-calculator.js';
import type { ResourceProvider } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { comparableRecordedValue } from '../../../deployment/deploy-engine/observed-capture-unapplied.js';
import { isCapturedEmpty } from '../../../provisioning/cc-unset-at-capture.js';
import { elbv2AttributeKeys } from '../../../provisioning/elbv2-attributes-patch.js';
import { hasOwnKey } from '../../../utils/own-keys.js';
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

function removedByLastDeploy(record: ResourceState, change: PropertyDrift, aws: unknown): boolean {
  const segments = change.keys ?? change.path.split('.');
  if (segments.length !== 1 || record.provisionedBy !== 'cc-api') return false;
  const key = segments[0]!;
  if (valueAt(record.properties, [key]).found) return false;
  if (!(record.ccRemovalShownKeys ?? []).includes(key)) return false;
  const live = valueAt(aws, [key]);
  return !live.found || live.value === '' || isCapturedEmpty(live.value);
}

function topLevelKey(change: PropertyDrift): string {
  return (change.keys ?? change.path.split('.'))[0]!;
}

/**
 * Whole top-level keys: a revert sends a drifted key's whole baseline value. Never calls AWS, and
 * never compares a masked or secret-referencing value.
 */
export async function deploySentKeys(
  record: ResourceState,
  outcome: DriftedOutcome,
  provider: ResourceProvider
): Promise<string[]> {
  if (record.observedProperties === undefined) return [];
  const masked = maskedPathsOf(record, outcome);
  const eligible = outcome.changes.filter(
    (change) =>
      !masked.some((path) => overlaps(path, change.path)) &&
      !holdsSecretText(change.stateValue) &&
      !holdsSecretText(change.awsValue)
  );
  const removed = eligible
    .filter((change) => removedByLastDeploy(record, change, outcome.awsProperties))
    .map(topLevelKey);
  // Against the template, an ELBv2 attribute list matching every declared attribute takes the
  // template's list, so an undeclared attribute AWS changed would compare equal.
  const aligned = elbv2AttributeKeys(record.resourceType);
  const candidates = eligible.filter((change) => {
    const segments = change.keys ?? change.path.split('.');
    if (aligned.includes(segments[0]!)) return false;
    const sent = valueAt(record.properties, segments);
    return (
      sent.found && !holdsSecretText(sent.value) && valueAt(outcome.awsProperties, segments).found
    );
  });
  if (candidates.length === 0) return removed;
  let differing: PropertyDrift[];
  try {
    // A pair canonicalizer may read AWS; without it this comparison only finds more differences.
    const offline = Object.create(provider, {
      canonicalizeDriftPair: { value: undefined },
    }) as ResourceProvider;
    differing = await computeDriftChanges({
      resource: record,
      logicalId: outcome.logicalId,
      provider: offline,
      comparisonBaseline: record.properties ?? {},
      aws: outcome.awsProperties,
      resolvePrincipalUniqueId: async () => undefined,
      againstTemplate: true,
    });
  } catch {
    return removed;
  }
  const held = candidates
    .filter((change) => !differing.some((d) => overlaps(d.path, change.path)))
    .map(topLevelKey);
  return [...new Set([...removed, ...held])];
}
