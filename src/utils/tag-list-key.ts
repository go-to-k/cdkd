/**
 * Name check is required: `[{Key,Value}]` shape alone also matches non-tag lists
 * (`LoadBalancerAttributes`).
 */
export function isTagListKey(key: string): boolean {
  return key === 'Tags' || key.endsWith('Tags');
}
