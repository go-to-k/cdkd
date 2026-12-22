import { MAX_CAUSE_CHAIN_DEPTH } from './marks.js';

export const CC_UNSUPPORTED_ACTION_ERROR_NAME = 'UnsupportedActionException';

/**
 * Stop at another resource's logicalId (nested-stack children). Never match message text: it can
 * quote template values and force a replacement.
 */
export function isUpdateUnsupportedError(error: unknown, logicalId: string): boolean {
  // A typed refusal is the --replace opt-in, never auto-fallback. Matched by name to avoid an
  // import cycle.
  if (
    (error as { name?: unknown } | null | undefined)?.name === 'ResourceUpdateNotSupportedError'
  ) {
    return false;
  }
  let current: unknown = error;
  for (
    let depth = 0;
    current !== null && current !== undefined && depth < MAX_CAUSE_CHAIN_DEPTH;
    depth++
  ) {
    const link = current as {
      name?: unknown;
      ccErrorCode?: unknown;
      ccOperation?: unknown;
      logicalId?: unknown;
      cause?: unknown;
    };
    if (typeof link.logicalId === 'string' && link.logicalId !== logicalId) return false;
    // No ccOperation check on `name`: the synchronous rejection carries none.
    if (link.name === CC_UNSUPPORTED_ACTION_ERROR_NAME) return true;
    // ccOperation is required: a CREATE or DELETE sub-operation's code says nothing about UPDATE
    // support.
    if (link.ccErrorCode === CC_UNSUPPORTED_ACTION_ERROR_NAME && link.ccOperation === 'UPDATE') {
      return true;
    }
    current = link.cause;
  }
  return false;
}
