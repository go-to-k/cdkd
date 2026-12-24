import { appliedModel } from './cc-patch-model.js';
import type { UpdateContext } from '../types/resource/contexts.js';
import type { JsonPatchOp } from './json-patch-generator.js';

export interface CcReadBackShape {
  readonly marker: string;
  readonly readBack: readonly string[];
}

/**
 * Never list the marker (an unrelated update would disable it). AWS keeps a removed
 * DomainIAMRoleName, so it must be listed.
 */
export const CC_READ_BACK_SHAPE_KEYS: Readonly<Record<string, readonly CcReadBackShape[]>> = {
  'AWS::RDS::DBInstance': [
    {
      marker: 'Domain',
      readBack: [
        'DomainAuthSecretArn',
        'DomainDnsIps',
        'DomainFqdn',
        'DomainIAMRoleName',
        'DomainOu',
      ],
    },
  ],
  // AWS fills the aggregation type into a step policy, and refuses it on a simple one.
  'AWS::AutoScaling::ScalingPolicy': [
    { marker: 'ScalingAdjustment', readBack: ['MetricAggregationType'] },
  ],
};

export function hasCcReadBackShapeKeys(resourceType: string): boolean {
  return Object.hasOwn(CC_READ_BACK_SHAPE_KEYS, resourceType);
}

export async function withCcReadBackShapeKeyRemovals(
  resourceType: string,
  patch: JsonPatchOp[],
  desired: Record<string, unknown>,
  readLiveModel: () => Promise<Record<string, unknown> | undefined>,
  context?: Pick<
    UpdateContext,
    'desiredFromAwsReadback' | 'declaredEmptyProperties' | 'declaredSetProperties'
  >
): Promise<JsonPatchOp[]> {
  if (patch.length === 0 || !hasCcReadBackShapeKeys(resourceType)) return patch;
  const live = await readLiveModel();
  if (live === undefined) return patch;
  const revert = context?.desiredFromAwsReadback === true;
  const declared = (key: string): boolean =>
    revert
      ? context?.declaredSetProperties?.has(key) === true ||
        context?.declaredEmptyProperties?.has(key) === true
      : Object.hasOwn(desired, key);
  const requested = appliedModel(live, patch);
  let out = patch;
  const extra: JsonPatchOp[] = [];
  for (const { marker, readBack } of CC_READ_BACK_SHAPE_KEYS[resourceType]!) {
    if (!holds(live, marker) && !holds(requested, marker)) continue;
    for (const key of readBack) {
      if (declared(key)) continue;
      out = out.filter((op) => !touchesTopLevelKey(op.path, key));
      // A null member gets no `remove`: Cloud Control's patch base may lack it.
      if (Object.hasOwn(live, key) && live[key] !== null)
        extra.push({ op: 'remove', path: `/${escapeJsonPointer(key)}` });
    }
  }
  if (out === patch && extra.length === 0) return patch;
  const result = [...out, ...extra];
  return result.length === 0 ? patch : result;
}

function holds(model: Record<string, unknown> | undefined, key: string): boolean {
  if (model === undefined || !Object.hasOwn(model, key)) return false;
  const value = model[key];
  return value !== null && value !== undefined && value !== '';
}

function touchesTopLevelKey(path: string, key: string): boolean {
  const pointer = `/${escapeJsonPointer(key)}`;
  return path === pointer || path.startsWith(`${pointer}/`);
}

function escapeJsonPointer(key: string): string {
  return key.replace(/~/g, '~0').replace(/\//g, '~1');
}
