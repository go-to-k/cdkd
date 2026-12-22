/**
 * The update waits for Describe to show a new port, CA cert or Multi-AZ; a fixed describe never
 * does.
 */
export function appliedAfterModify(
  input: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (input === undefined) return {};
  const applied: Record<string, unknown> = {};
  if (input['DBPortNumber'] !== undefined) {
    applied['Endpoint'] = { Port: input['DBPortNumber'] };
  }
  if (input['CACertificateIdentifier'] !== undefined) {
    applied['CACertificateIdentifier'] = input['CACertificateIdentifier'];
    applied['CertificateDetails'] = { CAIdentifier: input['CACertificateIdentifier'] };
  }
  if (input['MultiAZ'] !== undefined) {
    const multiAZ = String(input['MultiAZ']) === 'true';
    applied['MultiAZ'] = multiAZ;
    if (multiAZ) applied['SecondaryAvailabilityZone'] = 'us-east-1b';
  }
  return applied;
}
