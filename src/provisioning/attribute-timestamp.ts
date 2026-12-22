/** CloudFormation prints no fraction for a whole-second timestamp, so drop `.000`. */
export function isoTimestampAttribute(value: Date | undefined | null): string | undefined {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return undefined;
  return value.toISOString().replace(/\.000Z$/, 'Z');
}
