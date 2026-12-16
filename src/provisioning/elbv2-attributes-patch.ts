import type { JsonPatchOp } from './json-patch-generator.js';

const LOAD_BALANCER_TYPE = 'AWS::ElasticLoadBalancingV2::LoadBalancer';
const TARGET_GROUP_TYPE = 'AWS::ElasticLoadBalancingV2::TargetGroup';
const LISTENER_TYPE = 'AWS::ElasticLoadBalancingV2::Listener';

const attributePaths = new Map([
  [LOAD_BALANCER_TYPE, '/LoadBalancerAttributes'],
  [TARGET_GROUP_TYPE, '/TargetGroupAttributes'],
  [LISTENER_TYPE, '/ListenerAttributes'],
]);

function attributes(list: unknown): Map<string, string> | undefined {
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
 * On drift revert both sides include service defaults. ELBv2 merges the submitted
 * attributes by key. Replaying the whole read can exceed the API limit (23 keys
 * for one timeout change, limit 20, #8332). Keep the full desired model for
 * verification and narrow only an unambiguous wire operation.
 */
export function withChangedElbv2Attributes(
  resourceType: string,
  patch: JsonPatchOp[],
  previous: Record<string, unknown>
): JsonPatchOp[] {
  const path = attributePaths.get(resourceType);
  if (!path) return patch;
  const index = patch.findIndex((op) => op.path === path);
  if (index < 0) return patch;
  const op = patch[index]!;
  if (op.op !== 'add' && op.op !== 'replace') return patch;
  const live = attributes(previous[path.slice(1)]);
  const desired = attributes(op.value);
  if (!live || !desired) return patch;
  const changed = Array.from(desired, ([Key, Value]) => ({ Key, Value })).filter(
    ({ Key, Value }) => live.get(Key) !== Value
  );
  // Also preserves an explicit empty list.
  if (changed.length === desired.size) return patch;
  if (changed.length === 0) return patch.filter((_, i) => i !== index);
  return patch.map((item, i) => (i === index ? { ...item, value: changed } : item));
}
