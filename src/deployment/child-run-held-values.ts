type HeldValues = ReadonlyMap<string, ReadonlyMap<string, unknown>>;

const heldByChildRun = new Map<string, HeldValues>();

const childRunKey = (runId: string, childStackName: string, region: string): string =>
  JSON.stringify([runId, childStackName, region]);

/** For a revert later in this process: the journal and the records hold these values as `***`. */
export function keepChildRunHeldValues(
  runId: string,
  childStackName: string,
  region: string,
  held: HeldValues
): void {
  if (held.size > 0) heldByChildRun.set(childRunKey(runId, childStackName, region), held);
}

export const heldValuesOfChildRun = (
  runId: string,
  childStackName: string,
  region: string
): HeldValues | undefined => heldByChildRun.get(childRunKey(runId, childStackName, region));
