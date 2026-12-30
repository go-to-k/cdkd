import type { InlinePolicyPrincipalKind } from '../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../types/state.js';
import {
  POLICY_LIST_FIELDS,
  PRINCIPAL_KINDS,
  ownPoliciesChange,
  policyNameOfId,
  sameIamName,
  standaloneInlinePolicyOf,
} from './names.js';

export type InlinePolicyWrite = 'create' | 'update';

/**
 * Any doubt must answer `false`: a wrong `true` leaves a removed policy's document attached, owned
 * by no record.
 */
export function isInlinePolicyClaimedByCompletedWriter(
  args: {
    selfLogicalId: string;
    writers: ReadonlyMap<string, InlinePolicyWrite>;
    changes: ReadonlyMap<string, ResourceChange>;
    stateResources: Record<string, ResourceState>;
  },
  kind: InlinePolicyPrincipalKind,
  principal: string,
  policyName: string
): boolean {
  const { selfLogicalId, writers, changes, stateResources } = args;
  for (const [lid, write] of writers) {
    if (lid === selfLogicalId || !Object.hasOwn(stateResources, lid)) continue;
    const record = stateResources[lid]!;
    const standalone = standaloneInlinePolicyOf(record.resourceType, record.properties);
    if (standalone !== undefined) {
      if (
        standalone.kind === kind &&
        sameIamName(standalone.principal, principal) &&
        sameIamName(standalone.policyName, policyName)
      ) {
        return true;
      }
      continue;
    }
    // Cloud Control writes may not re-put unchanged entries, so they claim nothing.
    if (record.provisionedBy === 'cc-api') continue;
    const props = record.properties ?? {};
    if (record.resourceType === 'AWS::IAM::Policy') {
      if (!sameIamName(policyNameOfId(record.physicalId), policyName)) continue;
      const listed = props[POLICY_LIST_FIELDS[kind]];
      if (Array.isArray(listed) && listed.some((p) => sameIamName(p, principal))) return true;
      continue;
    }
    if (!Object.hasOwn(PRINCIPAL_KINDS, record.resourceType)) continue;
    if (PRINCIPAL_KINDS[record.resourceType] !== kind) continue;
    if (!sameIamName(record.physicalId, principal)) continue;
    if (write !== 'create' && !ownPoliciesChange(changes.get(lid))) continue;
    const policies = props['Policies'];
    if (!Array.isArray(policies)) continue;
    const declares = policies.some(
      (entry) =>
        typeof entry === 'object' &&
        entry !== null &&
        !Array.isArray(entry) &&
        sameIamName((entry as Record<string, unknown>)['PolicyName'], policyName)
    );
    if (declares) return true;
  }
  return false;
}
