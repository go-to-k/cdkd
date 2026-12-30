import { holderShown } from '../../provisioning/surviving-holders.js';
import { policyContentKey } from '../../provisioning/policy-document-content.js';
import type { InlinePolicyClaimed } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { safeMsg } from '../../utils/display-safe.js';
import { getLogger } from '../../utils/logger.js';
import type { StackRecordsView } from '../stack-records-scope.js';
import { isStandaloneInlinePolicyType } from './names.js';
import { inlinePolicyHolders } from './rollback-writers.js';

function sameDocument(a: unknown, b: unknown): boolean {
  return a !== undefined && b !== undefined && policyContentKey(a) === policyContentKey(b);
}

/**
 * For the delete of an inline policy: also claimed by a surviving record of another stack of the
 * nested tree. A stack's own records are left to `claimed`, which knows what this run wrote.
 */
export function claimedAcrossStacks(
  records: StackRecordsView | undefined,
  deleted: {
    readonly logicalId: string;
    readonly resourceType: string;
    readonly properties: Record<string, unknown> | undefined;
  },
  claimed: InlinePolicyClaimed | undefined
): InlinePolicyClaimed | undefined {
  const { logicalId, resourceType, properties } = deleted;
  if (resourceType !== 'AWS::IAM::Policy' && !isStandaloneInlinePolicyType(resourceType)) {
    return claimed;
  }
  const others: Record<string, ResourceState> = Object.fromEntries(
    [...(records?.survivors() ?? [])].filter(([holder]) => holder.includes('/'))
  );
  if (Object.keys(others).length === 0) return claimed;
  return (kind, principal, policyName) => {
    const { holders } = inlinePolicyHolders(others, kind, principal, policyName);
    if (holders.length === 0) return claimed?.(kind, principal, policyName) === true;
    const current = holders.some(
      ({ logicalId: holder, document }) =>
        records?.writtenFreshThisRun?.(holder) === true ||
        sameDocument(document, properties?.['PolicyDocument'])
    );
    if (!current) {
      getLogger().warn(
        safeMsg`${logicalId}: ${holderShown(holders[0]!.logicalId)} declares the same inline policy with another document, so the policy was left in place. Check that it holds what ${holders[0]!.logicalId} declares.`
      );
    }
    return true;
  };
}
