import type { StackInfo } from './assembly-reader.js';
import { SynthesisError } from '../utils/error-handler.js';
import { displaySafe } from '../utils/display-safe.js';

export interface FailedLookup {
  key: string;
  error: string;
}

export function failedLookupsError(failed: readonly FailedLookup[]): SynthesisError {
  return new SynthesisError(
    'Context lookup failed: ' +
      failed.map((f) => `${displaySafe(f.key)}: ${displaySafe(f.error)}`).join('; ') +
      '. Grant the permissions the lookup needs or refresh the AWS credentials, ' +
      'or supply the value in cdk.context.json or with -c <key>=<value>.'
  );
}

/**
 * A failure that no stack's error annotation carries cannot be placed, so it is refused whatever
 * the selection.
 */
export function refuseFailedLookups(
  selectedStacks: readonly StackInfo[],
  allStacks: readonly StackInfo[],
  failedLookups: readonly FailedLookup[] | undefined
): void {
  if (!failedLookups || failedLookups.length === 0) return;
  const askedBy = (stacks: readonly StackInfo[], f: FailedLookup): boolean =>
    f.error !== '' &&
    stacks.some((stack) =>
      stack.messages?.some((m) => m.level === 'error' && m.message.includes(f.error))
    );
  const hits = failedLookups.filter((f) => askedBy(selectedStacks, f) || !askedBy(allStacks, f));
  if (hits.length > 0) throw failedLookupsError(hits);
}
