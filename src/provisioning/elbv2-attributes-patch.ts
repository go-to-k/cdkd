import type { UpdateLiveModel } from './cloud-control/update-live-read.js';
import type { JsonPatchOp } from './json-patch-generator.js';

const LOAD_BALANCER_TYPE = 'AWS::ElasticLoadBalancingV2::LoadBalancer';
const TARGET_GROUP_TYPE = 'AWS::ElasticLoadBalancingV2::TargetGroup';
const LISTENER_TYPE = 'AWS::ElasticLoadBalancingV2::Listener';

const attributePaths = new Map([
  [LOAD_BALANCER_TYPE, '/LoadBalancerAttributes'],
  [TARGET_GROUP_TYPE, '/TargetGroupAttributes'],
  [LISTENER_TYPE, '/ListenerAttributes'],
]);

export function elbv2AttributeKeys(resourceType: string): readonly string[] {
  const path = attributePaths.get(resourceType);
  return path ? [path.slice(1)] : [];
}

export function elbv2AttributeValues(list: unknown): Map<string, string> | undefined {
  if (!Array.isArray(list)) return undefined;
  const values = new Map<string, string>();
  for (const entry of list) {
    if (
      entry == null ||
      typeof entry !== 'object' ||
      Array.isArray(entry) ||
      !Object.hasOwn(entry, 'Key') ||
      !Object.hasOwn(entry, 'Value') ||
      Object.keys(entry).length !== 2 ||
      typeof entry.Key !== 'string' ||
      entry.Key === '' ||
      typeof entry.Value !== 'string' ||
      values.has(entry.Key)
    )
      return undefined;
    values.set(entry.Key, entry.Value);
  }
  return values;
}

/**
 * ELBv2 merges attributes by key and caps a call at 20, so replaying the whole read on drift
 * revert can fail.
 */
export async function withChangedElbv2Attributes(
  resourceType: string,
  patch: JsonPatchOp[],
  model: Pick<UpdateLiveModel, 'readRequired'>
): Promise<JsonPatchOp[]> {
  const path = attributePaths.get(resourceType);
  if (!path) return patch;
  const index = patch.findIndex((op) => op.path === path);
  if (index < 0) return patch;
  const op = patch[index]!;
  if (op.op !== 'add' && op.op !== 'replace') return patch;
  const desired = elbv2AttributeValues(op.value);
  if (!desired?.size) return patch;
  const current = await model.readRequired('compare the current ELBv2 attributes');
  const live = elbv2AttributeValues(current?.[path.slice(1)]);
  if (!live) return patch;
  const changed = Array.from(desired, ([Key, Value]) => ({ Key, Value })).filter(
    ({ Key, Value }) => live.get(Key) !== Value
  );
  if (changed.length === desired.size) return patch;
  if (changed.length === 0) return patch.filter((_, i) => i !== index);
  return patch.map((item, i) => (i === index ? { ...item, value: changed } : item));
}

export function alignDeclaredElbv2Attributes(
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  const key = attributePaths.get(resourceType)?.slice(1);
  if (!key || !Object.hasOwn(baseline, key) || !Object.hasOwn(aws, key)) return aws;
  const declared = elbv2AttributeValues(baseline[key]);
  const live = elbv2AttributeValues(aws[key]);
  if (!declared || !live) return aws;
  for (const [name, value] of declared) {
    if (live.get(name) !== value) return aws;
  }
  return { ...aws, [key]: baseline[key] };
}
