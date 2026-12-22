/** Must stay a leaf with no imports: importing the provider graph from here closes an import cycle. */

/**
 * Callers match delete errors by message: a "not found"-like phrase here reads as success and
 * drops the state row.
 */
export function nestedStackChildFailureMessage(
  childStackName: string,
  errorCount: number,
  alsoSkippedCount: number,
  alsoInterrupted: boolean,
  inspectCommand: string,
  holeNote = ''
): string {
  const extra: string[] = [];
  if (alsoSkippedCount > 0) extra.push(`${alsoSkippedCount} resource(s) were also skipped`);
  if (alsoInterrupted) extra.push('the child destroy was also interrupted');
  return (
    `Nested stack ${childStackName} failed to destroy: ${errorCount} resource(s) ` +
    `failed to delete` +
    (extra.length > 0 ? ` (${extra.join('; ')})` : '') +
    `. The child's state is PRESERVED and still lists them — inspect it, resolve ` +
    `the failure, and re-run the destroy. The parent's record of this nested stack ` +
    `is kept so the child stays reachable.` +
    holeNote +
    `\nInspect it with: ${inspectCommand}`
  );
}
