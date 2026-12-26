import { PSEUDO_PARAMETER_NAMES } from '../../../deployment/intrinsic-resolver/pseudo-parameter-values.js';

/**
 * The pseudo parameters a NoEcho output's exact mask keeps as literals. Only names `Outputs`
 * spells are resolved, so an output reading no `AWS::AccountId` asks STS nothing.
 */
export async function scrubPseudoValues(
  outputs: unknown,
  resolve: (name: string) => Promise<unknown>
): Promise<ReadonlyMap<string, string>> {
  const text = JSON.stringify(outputs ?? {});
  const values = new Map<string, string>();
  for (const name of PSEUDO_PARAMETER_NAMES) {
    if (!text.includes(name)) continue;
    // An unanswered name stays a masked hole.
    const value = await resolve(name).catch(() => undefined);
    if (typeof value === 'string') values.set(name, value);
  }
  return values;
}
