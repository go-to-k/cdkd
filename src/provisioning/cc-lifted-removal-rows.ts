/** Rows for removals a plan-time rule refused unmeasured although CloudFormation completes them. */
import type { CcRemovalMeasurement } from './cc-top-level-removals.js';

const MEASURED = { measuredOn: '2026-12-22', evidence: '#8874' } as const;
export const RESET_8874: CcRemovalMeasurement = { ...MEASURED, verdict: 'reset' };
export const KEPT_8874: CcRemovalMeasurement = { ...MEASURED, verdict: 'kept-cfn-parity' };

/** Leaves the property out of the patch: its `remove` would drag this read-only member. */
export function keptWithReadOnly8874(member: string): CcRemovalMeasurement {
  return {
    ...KEPT_8874,
    omitRemoval: `a Cloud Control remove drags the read-only ${member}, while CloudFormation keeps the value`,
  };
}

/** Moving to a customer-managed secret drops the block instead (datasync-secret-move.ts, #8907). */
export const KEPT_CMK_UNLESS_CUSTOM: CcRemovalMeasurement = {
  ...keptWithReadOnly8874('CmkSecretConfig.SecretArn'),
  onlyWhileUndeclared: ['CustomSecretConfig'],
};

/** The API refuses only a request with nothing to modify, which a change of `sibling` avoids. */
export function unlessChanged8874(
  row: CcRemovalMeasurement,
  sibling: string
): CcRemovalMeasurement {
  return {
    ...row,
    ...MEASURED,
    onlyWhileSetUnchanged: sibling,
    nextStep: `${row.nextStep}, or change ${sibling} in the same deploy`,
  };
}
