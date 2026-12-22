// The SDK writes audited to replace the whole member they declare, and the template members it is
// built from; a Cloud Control patch can merge, so it never counts.
export const AUDITED_WHOLE_WRITES: Readonly<
  Record<string, { written: string; sources: readonly string[] }>
> = {
  'AWS::Lambda::Function': { written: 'Environment', sources: ['Environment'] },
  'AWS::SSM::Parameter': { written: 'Value', sources: ['Value'] },
  'AWS::SecretsManager::Secret': {
    written: 'SecretString',
    sources: ['SecretString', 'GenerateSecretString'],
  },
};

/** Whether a later write can prove `holder` off a held copy at all. */
export function provableByWrite(holder: unknown): boolean {
  const { path, provisionedBy, resourceType } = (holder ?? {}) as Record<string, unknown>;
  const audited =
    typeof resourceType === 'string' && Object.hasOwn(AUDITED_WHOLE_WRITES, resourceType)
      ? AUDITED_WHOLE_WRITES[resourceType]
      : undefined;
  return (
    audited !== undefined &&
    // An absent route is legacy SDK.
    provisionedBy !== 'cc-api' &&
    Array.isArray(path) &&
    path[0] === audited.written
  );
}
