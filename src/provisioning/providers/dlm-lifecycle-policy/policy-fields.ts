import type { UpdateContext } from '../../../types/resource.js';
import { filledDefaultsFrom } from '../../drift-declared-projection.js';

/**
 * A default (or MultiAvailabilityZone, `PolicyClass`) policy's configuration
 * fields: top-level in the template and in `CreateLifecyclePolicy` /
 * `UpdateLifecyclePolicy`, inside `PolicyDetails` in `GetLifecyclePolicy`
 * (go-to-k/cdkd#6854). `CrossRegionCopyConfiguration` is the
 * MultiAvailabilityZone policy's copy setting (go-to-k/cdkd#8474).
 */
export const DEFAULT_POLICY_SHORTHAND_KEYS = [
  'CreateInterval',
  'RetainInterval',
  'CopyTags',
  'ExtendDeletion',
  'CrossRegionCopyTargets',
  'CrossRegionCopyConfiguration',
  'Exclusions',
] as const;

/**
 * The properties `CreateLifecyclePolicy` takes and `UpdateLifecyclePolicy`
 * has no member for: a change is refused toward `--replace`. `PolicyClass`
 * (go-to-k/cdkd#8474) is create-only in the registry schema too, so a
 * template change already diffs as a replacement; the refusal covers the
 * state-borne paths (a rollback revert, `drift --revert`).
 */
export const REPLACE_ONLY_KEYS = ['DefaultPolicy', 'PolicyClass'] as const;

/**
 * The members DLM fills into `PolicyDetails` (and a default policy's
 * shorthand fields) when the template omits them, each with the values it
 * fills (go-to-k/cdkd#6854). Only an undeclared member holding one of these is
 * left out of the comparison; any other undeclared member (a schedule's
 * `FastRestoreRule` / `ShareRules` / `CrossRegionCopyRules` added out of band,
 * which the next update's whole `PolicyDetails` would wipe) is reported.
 *
 * Measured us-east-1, 2026-11-23: a custom policy gains `ResourceLocations:
 * [CLOUD]`, `PolicyLanguage: STANDARD`, a schedule's `CopyTags: false`, a
 * create rule's `Location: CLOUD` and a count retain rule's `Interval: 0`; a
 * default policy gains `PolicyType`, `PolicyLanguage: SIMPLIFIED`,
 * `ResourceType` (its `DefaultPolicy`, which cannot change in place) and an
 * exclusion's empty `ExcludeVolumeTypes` / `ExcludeTags`. The default policy's
 * remaining fields take DLM's documented defaults (`CreateInterval` 1,
 * `RetainInterval` 7, `CopyTags` / `ExtendDeletion` / `ExcludeBootVolumes`
 * false): a wrong entry reports drift, it never hides a change.
 */
export const DLM_FILLED_DEFAULTS = filledDefaultsFrom({
  ResourceLocations: [['CLOUD']],
  PolicyLanguage: ['STANDARD', 'SIMPLIFIED'],
  PolicyType: ['EBS_SNAPSHOT_MANAGEMENT'],
  ResourceType: ['VOLUME', 'INSTANCE'],
  CopyTags: [false],
  Location: ['CLOUD'],
  Interval: [0],
  ExcludeVolumeTypes: [[]],
  ExcludeTags: [[]],
  CreateInterval: [1],
  RetainInterval: [7],
  ExtendDeletion: [false],
  ExcludeBootVolumes: [false],
});

/** The configuration keys drift compares as declared only (go-to-k/cdkd#6854). */
export const DLM_CONFIGURATION_KEYS: readonly string[] = [
  'PolicyDetails',
  ...DEFAULT_POLICY_SHORTHAND_KEYS,
];

/**
 * Issue #5546: the properties `UpdateLifecyclePolicy` is not sent once the
 * template drops them, and which the policy therefore keeps. CloudFormation
 * keeps each one too: a CFn A/B in us-east-1 (2026-10-30) removed
 * `Description` alone and again beside a `State` + `RetainRule` change, then
 * `State` + `ExecutionRoleArn` together, then `PolicyDetails`; every update
 * was `UPDATE_COMPLETE`, CloudTrail's `UpdateLifecyclePolicy` request carried
 * no member for the removed property, and `GetLifecyclePolicy` still showed
 * the old value for three to four minutes after. #5004's A/B measured the
 * other six the same way. So cdkd sends no reset ('' is rejected for
 * `Description` anyway) and names what it kept.
 */
export const KEPT_ON_REMOVAL = [
  'Description',
  'ExecutionRoleArn',
  'State',
  'PolicyDetails',
  'CreateInterval',
  'RetainInterval',
  'CopyTags',
  'ExtendDeletion',
  'CrossRegionCopyTargets',
  // go-to-k/cdkd#8474's A/B (us-east-1, 2026-12-18): CloudFormation and the
  // raw API keep it when omitted; only a declared `{}` clears it, and a
  // struct missing `CopyInterval` or `Destinations` is refused by both.
  'CrossRegionCopyConfiguration',
  'Exclusions',
] as const;

/**
 * The {@link KEPT_ON_REMOVAL} properties this update leaves live: the previous
 * side declared a value (a recorded explicit null declared nothing) and the
 * desired side sends none, since `toSdkFields` drops a null as absent. The
 * caller's `removedProperties` decides removal, plus a desired explicit null,
 * which that set does not count; a direct call (no context) compares the bags.
 * Nothing on `drift --revert`, whose previous side is an AWS readback, so no
 * template ever declared what its desired side lacks.
 */
export function keptRemovedNames(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined
): string[] {
  if (context?.desiredFromAwsReadback) return [];
  const removed = context?.removedProperties;
  return KEPT_ON_REMOVAL.filter(
    (key) =>
      previousProperties[key] != null &&
      properties[key] == null &&
      (removed === undefined || removed.has(key) || properties[key] === null)
  );
}
