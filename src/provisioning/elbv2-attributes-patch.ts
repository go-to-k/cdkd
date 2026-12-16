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

// ELBv2 merges these collections by key. On a template-only baseline the
// caller must leave live-only keys out, even if a later read changes them.
export function elbv2AttributeKeys(resourceType: string): readonly string[] {
  const path = attributePaths.get(resourceType);
  return path ? [path.slice(1)] : [];
}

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
  const desired = attributes(op.value);
  if (!desired?.size) return patch;
  // The drift snapshot can be stale by the first send or a late-apply
  // retry. Each attempt shares the existing GetResource with other corrections.
  // The complete patch remains valid input when a model is unavailable.
  // Use the shared throttle refusal instead of guessing which keys changed.
  const current = await model.readRequired('compare the current ELBv2 attributes');
  const live = attributes(current?.[path.slice(1)]);
  if (!live) return patch;
  const changed = Array.from(desired, ([Key, Value]) => ({ Key, Value })).filter(
    ({ Key, Value }) => live.get(Key) !== Value
  );
  if (changed.length === desired.size) return patch;
  if (changed.length === 0) return patch.filter((_, i) => i !== index);
  return patch.map((item, i) => (i === index ? { ...item, value: changed } : item));
}

/**
 * For a Cloud Control read against a template, compare only declared keys.
 * On a mismatch keep the complete AWS list. Import and --accept need the
 * whole observed value, or the next comparison with that snapshot would drift.
 */
export function alignDeclaredElbv2Attributes(
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  const key = attributePaths.get(resourceType)?.slice(1);
  if (!key || !Object.hasOwn(baseline, key) || !Object.hasOwn(aws, key)) return aws;
  const declared = attributes(baseline[key]);
  const live = attributes(aws[key]);
  if (!declared || !live) return aws;
  for (const [name, value] of declared) {
    if (live.get(name) !== value) return aws;
  }
  return { ...aws, [key]: baseline[key] };
}
