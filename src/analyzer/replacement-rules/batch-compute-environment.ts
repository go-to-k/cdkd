import { isDeepStrictEqual } from 'node:util';
import type { ReplacementSiblings } from './types.js';

const INFRASTRUCTURE_UPDATE_MEMBERS = [
  'AllocationStrategy',
  'BidPercentage',
  'Ec2Configuration',
  'Ec2KeyPair',
  'ImageId',
  'InstanceRole',
  'InstanceTypes',
  'LaunchTemplate',
  'PlacementGroup',
  'Tags',
  'Type',
  'UpdateToLatestImageVersion',
] as const;

export const CREATE_ONLY_PATHS: ReadonlyArray<readonly string[]> = [
  ['SpotIamFleetRole'],
  ['ManagedInstancesProvider', 'InstanceLaunchTemplate', 'CapacityOptionType'],
  ['ManagedInstancesProvider', 'InstanceLaunchTemplate', 'FipsEnabled'],
];

function at(value: unknown, path: readonly string[]): unknown {
  let cursor = value;
  for (const segment of path) {
    if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) return undefined;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}

/** AWS Batch refuses any infrastructure update on Fargate and BEST_FIT (the default) environments. */
function noInfrastructureUpdate(current: unknown): 'fargate' | 'best-fit' | undefined {
  const type = at(current, ['Type']);
  if (type === 'FARGATE' || type === 'FARGATE_SPOT') return 'fargate';
  const strategy = at(current, ['AllocationStrategy']);
  return strategy === undefined || strategy === 'BEST_FIT' ? 'best-fit' : undefined;
}

function isExplicitFalse(value: unknown): boolean {
  return value === false || value === 'false';
}

/**
 * Explicit `ReplaceComputeEnvironment: false` never replaces, even if Batch refuses: replacing
 * drains the queue.
 */
export function batchComputeResourcesChangeReplaces(
  oldValue: unknown,
  newValue: unknown,
  siblings?: ReplacementSiblings
): boolean {
  if (CREATE_ONLY_PATHS.some((p) => !isDeepStrictEqual(at(oldValue, p), at(newValue, p)))) {
    return true;
  }
  const changed = (member: string): boolean =>
    !isDeepStrictEqual(at(oldValue, [member]), at(newValue, [member]));
  // Check both sides: Batch refuses an update from a BEST_FIT environment and to one.
  const bestFit =
    noInfrastructureUpdate(oldValue) === 'best-fit' ||
    noInfrastructureUpdate(newValue) === 'best-fit';
  const needsReplacement =
    INFRASTRUCTURE_UPDATE_MEMBERS.some(changed) ||
    (bestFit && (changed('Subnets') || changed('SecurityGroupIds')));
  if (!needsReplacement || siblings === undefined) return false;
  return !isExplicitFalse(siblings.newProperties['ReplaceComputeEnvironment']);
}
