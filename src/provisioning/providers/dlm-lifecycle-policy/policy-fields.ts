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

const ENTRY_DEFAULTS = { CopyTags: false, Location: 'CLOUD', Interval: 0 } as const;

/**
 * Every object inside a list entry with AWS's defaults for what it omits, on the sent side and the
 * read alike: entries are compared whole. Leaving the defaults out instead would hide a declared
 * `false` AWS does not hold.
 */
export function withEntryDefaults(value: unknown, inEntry = false): unknown {
  if (Array.isArray(value)) return value.map((entry) => withEntryDefaults(entry, true));
  if (typeof value !== 'object' || value === null) return value;
  const own = Object.fromEntries(
    Object.entries(value).map(([key, member]) => [key, withEntryDefaults(member, inEntry)])
  );
  // A tag keeps its shape, by which tag lists are compared in any order.
  return inEntry && !Object.hasOwn(own, 'Key') ? { ...ENTRY_DEFAULTS, ...own } : own;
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
