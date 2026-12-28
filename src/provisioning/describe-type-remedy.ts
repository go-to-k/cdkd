import { isThrottlingError } from '../deployment/retryable-errors.js';
import { isPermissionDenial } from './identity-read-denied.js';

const TOO_MANY_REQUESTS: ReadonlySet<number> = new Set([429]);

/** What to do about a failed DescribeType lookup; `purpose` completes "Grant ... <purpose>". */
export function describeTypeRemedy(error: unknown, purpose: string): string {
  if (isThrottlingError(error, TOO_MANY_REQUESTS)) {
    return (
      'AWS throttled the lookup, so no permission is missing: run the command again while fewer ' +
      `processes call cloudformation:DescribeType ${purpose}`
    );
  }
  if (isPermissionDenial(error)) return `Grant cloudformation:DescribeType ${purpose}`;
  return `Run the command again once cloudformation:DescribeType answers ${purpose}`;
}
