/**
 * Name check is required: `[{Key,Value}]` shape alone also matches non-tag lists
 * (`LoadBalancerAttributes`). `PrincipalTags` maps session tags to token claims, and Cognito fills
 * it in itself.
 */
export function isTagListKey(key: string): boolean {
  return key.endsWith('Tags') && key !== 'PrincipalTags';
}
