import type { UpdateContext } from '../../../types/resource.js';
import { filledDefaultsFrom } from '../../drift-declared-projection.js';

export const DEFAULT_POLICY_SHORTHAND_KEYS = [
  'CreateInterval',
  'RetainInterval',
  'CopyTags',
  'ExtendDeletion',
  'CrossRegionCopyTargets',
  'CrossRegionCopyConfiguration',
  'Exclusions',
] as const;

export const REPLACE_ONLY_KEYS = ['DefaultPolicy', 'PolicyClass'] as const;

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

const isBag = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Each schedule with AWS's defaults for what it omits, on the sent side and the read alike: list
 * entries are compared whole. Leaving the defaults out instead would hide a declared `false` AWS
 * does not hold.
 */
export function withScheduleDefaults(details: unknown): unknown {
  if (!isBag(details) || !Array.isArray(details['Schedules'])) return details;
  const Schedules = details['Schedules'].map((entry: unknown) => {
    if (!isBag(entry)) return entry;
    const { CreateRule, RetainRule } = entry;
    return {
      CopyTags: false,
      ...entry,
      ...(isBag(CreateRule) && {
        CreateRule: { Location: 'CLOUD', Interval: 0, ...CreateRule },
      }),
      ...(isBag(RetainRule) && { RetainRule: { Interval: 0, ...RetainRule } }),
    };
  });
  return { ...details, Schedules };
}

export const DLM_CONFIGURATION_KEYS: readonly string[] = [
  'PolicyDetails',
  ...DEFAULT_POLICY_SHORTHAND_KEYS,
];

/**
 * UpdateLifecyclePolicy is not sent removed properties: CloudFormation keeps them too ('' is
 * rejected for `Description`).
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
  // CloudFormation and AWS keep it when omitted; only `{}` clears it, and a partial struct is
  // refused.
  'CrossRegionCopyConfiguration',
  'Exclusions',
] as const;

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
