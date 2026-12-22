/**
 * The physical id is the instance ARN; instance APIs take the id. Keep this module a leaf so the
 * resolver does not load the SDK client at startup.
 */
export function connectInstanceIdOf(physicalId: string): string {
  const marker = ':instance/';
  const at = physicalId.indexOf(marker);
  if (!physicalId.startsWith('arn:') || at < 0) return physicalId;
  return physicalId.slice(at + marker.length).split('/')[0] ?? physicalId;
}
