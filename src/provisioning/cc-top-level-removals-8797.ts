/**
 * go-to-k/cdkd#8797, us-east-1: removals of a top-level block holding a
 * read-only member, measured against CloudFormation in #8040 batch 13 and
 * against Cloud Control patches sent by hand. A plain `remove` drags the
 * read-only member, which Cloud Control refuses. A `reset` row is sent
 * through its `REMOVED_OBJECT_CARRY` shape (`cc-nested-create-only-patch.ts`);
 * a kept one names no op. Every #8797 row sits in the batch file that holds
 * its type's other rows; this file only defines the verdicts.
 */
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

const MEASURED_8797 = { measuredOn: '2026-12-21', evidence: '#8797' } as const;
/** Reset by CloudFormation; sent as the measured `REMOVED_OBJECT_CARRY` shape. */
export const RESET_8797: CcRemovalMeasurement = { ...MEASURED_8797, verdict: 'reset' };

/** Kept by CloudFormation, while Cloud Control cannot send the removal. */
export function kept8797(omitRemoval: string): CcRemovalMeasurement {
  return { ...MEASURED_8797, verdict: 'kept-cfn-parity', omitRemoval };
}
