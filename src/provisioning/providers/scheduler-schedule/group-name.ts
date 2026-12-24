export function scheduleGroupNameOf(
  properties: Record<string, unknown> | undefined
): string | undefined {
  const group = properties?.['GroupName'];
  return typeof group === 'string' && group.length > 0 ? group : undefined;
}
