import type { ResourceUpdateResult } from '../types/resource.js';

/** Must stay a leaf (type imports only), or it closes an import cycle. */

export function updatePartialReason(result: ResourceUpdateResult | undefined): string | undefined {
  if (!result || result.outcome !== 'partial') return undefined;
  // An untyped producer may give a missing or non-string reason; a partial update must still
  // return a string.
  if (typeof result.reason !== 'string') return UNSPECIFIED_PARTIAL_REASON;
  const trimmed = result.reason.trim();
  return trimmed === '' ? UNSPECIFIED_PARTIAL_REASON : trimmed;
}

export const UNSPECIFIED_PARTIAL_REASON = 'provider reported a partial update without a reason';

// Not "skipped": the resource was updated, and RESOURCE_SKIPPED means it was not destroyed.
export function updatePartialMessage(reason: string): string {
  return `partial (${reason})`;
}
