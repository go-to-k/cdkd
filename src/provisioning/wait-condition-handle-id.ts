/** Placeholder physical id recorded by older cdkd versions, with no signal URL behind it. */
export const LEGACY_HANDLE_ID_PREFIX = 'cdkd-wait-condition-handle-';

export function isLegacyHandleId(physicalId: unknown): boolean {
  return typeof physicalId === 'string' && physicalId.startsWith(LEGACY_HANDLE_ID_PREFIX);
}
