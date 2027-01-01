import { isDeepStrictEqual } from 'node:util';

/**
 * Refused on update even if unchanged. A key not also in WRITE_ONLY_KEYS_KEPT_WHEN_OMITTED is
 * inert.
 */
export const WRITE_ONLY_KEYS_REFUSED_ON_UPDATE: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['AWS::Connect::User', new Set(['Password'])],
]);

/**
 * Write-only keys this resource takes only at create. AWS refuses an update that holds one, changed
 * or not.
 */
export function createOnlyByValueKeys(
  resourceType: string,
  properties: Readonly<Record<string, unknown>>
): readonly string[] {
  // Only an ActiveMQ broker has users that AWS can change after the create.
  return resourceType === 'AWS::AmazonMQ::Broker' &&
    String(properties['EngineType']).toUpperCase() === 'RABBITMQ'
    ? ['Users']
    : [];
}

export function isWriteOnlyKeyRefusedOnUpdate(resourceType: string, key: string): boolean {
  return WRITE_ONLY_KEYS_REFUSED_ON_UPDATE.get(resourceType)?.has(key) === true;
}

/**
 * Compare as-written values: a reference moved to another secret is otherwise silently omitted
 * while state records the new one.
 */
export function movedReferencesRefusedOnUpdate(
  resourceType: string,
  desiredAsWritten: Record<string, unknown>,
  recordedAsWritten: Record<string, unknown>
): string[] {
  const keys = WRITE_ONLY_KEYS_REFUSED_ON_UPDATE.get(resourceType);
  if (keys === undefined) return [];
  const holdsReference = (value: unknown): boolean =>
    JSON.stringify(value)?.includes('{{resolve:') === true;
  return [...keys].filter((key) => {
    const desired = desiredAsWritten[key];
    const recorded = recordedAsWritten[key];
    if (desired === undefined || recorded === undefined) return false;
    if (isDeepStrictEqual(desired, recorded)) return false;
    return holdsReference(desired) || holdsReference(recorded);
  });
}
