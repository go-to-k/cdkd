import type { ResourceChange } from '../types/state.js';
import type { DeployEngineOptions } from './deploy-engine/options.js';

export interface UnreachedRecreateTarget {
  logicalId: string;
  flag: '--recreate-via-cc-api' | '--recreate-via-sdk-provider';
  changeType: ResourceChange['changeType'] | undefined;
}

/**
 * A nested child gets the parent's option bag, but the ids were validated against the parent's
 * template only.
 */
export function recreateTargetIdsFor(
  recreateTargets: DeployEngineOptions['recreateTargets'],
  stackName: string
): ReadonlySet<string> | undefined {
  if (recreateTargets === undefined || recreateTargets.stackName !== stackName) return undefined;
  const ids = new Set([...recreateTargets.viaCcApi, ...recreateTargets.viaSdkProvider]);
  return ids.size > 0 ? ids : undefined;
}

export function promoteRecreateTargets(
  changes: Map<string, ResourceChange>,
  recreateTargets: DeployEngineOptions['recreateTargets'],
  stackName: string
): { promoted: string[]; unreached: UnreachedRecreateTarget[] } {
  const promoted: string[] = [];
  const unreached: UnreachedRecreateTarget[] = [];
  if (recreateTargets === undefined || recreateTargets.stackName !== stackName) {
    return { promoted, unreached };
  }
  const named: Array<[string, UnreachedRecreateTarget['flag']]> = [
    ...[...recreateTargets.viaCcApi].map((id): [string, UnreachedRecreateTarget['flag']] => [
      id,
      '--recreate-via-cc-api',
    ]),
    ...[...recreateTargets.viaSdkProvider].map((id): [string, UnreachedRecreateTarget['flag']] => [
      id,
      '--recreate-via-sdk-provider',
    ]),
  ];
  for (const [logicalId, flag] of named) {
    const change = changes.get(logicalId);
    if (change?.changeType === 'NO_CHANGE') {
      change.changeType = 'UPDATE';
      change.propertyChanges = [];
      promoted.push(logicalId);
    } else if (change?.changeType !== 'UPDATE') {
      unreached.push({ logicalId, flag, changeType: change?.changeType });
    }
  }
  return { promoted, unreached };
}
