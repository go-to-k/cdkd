/** An empty key is no key: create gets RDS's default, update keeps the current one. */
export function declaredPerformanceInsightsKmsKeyId(
  properties: Record<string, unknown>
): string | undefined {
  const key = properties['PerformanceInsightsKMSKeyId'];
  return key == null || key === '' ? undefined : (key as string);
}
