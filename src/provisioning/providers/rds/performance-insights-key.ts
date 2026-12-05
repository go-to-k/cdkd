/**
 * go-to-k/cdkd#7713: the DB instance's declared `PerformanceInsightsKMSKeyId`
 * as an SDK call carries it. An empty key is no key, as the replacement rule
 * judges it (`isNullOrEmpty`): a create sends none (RDS picks its default key)
 * and an update sends none (RDS keeps the key it holds).
 */
export function declaredPerformanceInsightsKmsKeyId(
  properties: Record<string, unknown>
): string | undefined {
  const key = properties['PerformanceInsightsKMSKeyId'];
  return key == null || key === '' ? undefined : (key as string);
}
