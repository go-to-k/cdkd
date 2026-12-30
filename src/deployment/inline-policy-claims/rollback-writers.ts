import type { InlinePolicyClaimed, InlinePolicyPrincipalKind } from '../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../types/state.js';
import { type InlinePolicyWrite, isInlinePolicyClaimedByCompletedWriter } from './claimed.js';
import {
  IAM_NAME,
  POLICY_LIST_FIELDS,
  PRINCIPAL_KINDS,
  isStandaloneInlinePolicyType,
  removalKey,
  policyNameOfId,
  sameIamName,
  standaloneInlinePolicyOf,
} from './names.js';

/** One instance per state bag, shared by all replays over it; a nested child's revert has its own. */
export class RollbackInlinePolicyWriters {
  private readonly entries = new Map<
    string,
    { write: InlinePolicyWrite; record: ResourceState; policiesChanged: boolean }
  >();
  private readonly removals = new Map<
    string,
    {
      kind: InlinePolicyPrincipalKind;
      principal: string;
      policyName: string;
      removers: Map<string, ResourceState | undefined>;
    }
  >();
  private readonly unsettled = new Map<
    object,
    { logicalId: string; state: 'pending' | 'failed' }
  >();

  notePending(ops: ReadonlyArray<{ logicalId: string }>): void {
    for (const op of ops) {
      if (!this.unsettled.has(op))
        this.unsettled.set(op, { logicalId: op.logicalId, state: 'pending' });
    }
  }

  /** Completing an op also settles earlier entries of its logical id. */
  noteOutcome(op: { logicalId: string }, completed: boolean): void {
    if (!completed) {
      this.unsettled.set(op, { logicalId: op.logicalId, state: 'failed' });
      return;
    }
    for (const [key, entry] of this.unsettled) {
      if (key === op || entry.logicalId === op.logicalId) this.unsettled.delete(key);
    }
  }

  record(
    logicalId: string,
    write: InlinePolicyWrite,
    record: ResourceState,
    policiesChanged: boolean,
    via: 'sdk' | 'cc-api' | undefined
  ): void {
    // A standalone inline policy's write is its one name, so record it whatever the route; other
    // Cloud Control writes are not recorded.
    if (via === 'cc-api' && !isStandaloneInlinePolicyType(record.resourceType)) {
      this.entries.delete(logicalId);
      return;
    }
    this.entries.set(logicalId, { write, record, policiesChanged });
  }

  claimedFor(
    resourceType: string,
    logicalId: string,
    stateResources: Record<string, ResourceState>
  ): InlinePolicyClaimed | undefined {
    if (
      resourceType !== 'AWS::IAM::Policy' &&
      !Object.hasOwn(PRINCIPAL_KINDS, resourceType) &&
      !isStandaloneInlinePolicyType(resourceType)
    ) {
      return undefined;
    }
    return (kind, principal, policyName) => {
      const writers = new Map<string, InlinePolicyWrite>();
      const changes = new Map<string, ResourceChange>();
      for (const [lid, entry] of this.entries) {
        if (!Object.hasOwn(stateResources, lid) || stateResources[lid] !== entry.record) continue;
        writers.set(lid, entry.write);
        if (entry.policiesChanged) {
          changes.set(lid, {
            logicalId: lid,
            changeType: 'UPDATE',
            resourceType: entry.record.resourceType,
            propertyChanges: [
              {
                path: 'Policies',
                oldValue: undefined,
                newValue: undefined,
                requiresReplacement: false,
              },
            ],
          });
        }
      }
      const claimed = isInlinePolicyClaimedByCompletedWriter(
        { selfLogicalId: logicalId, writers, changes, stateResources },
        kind,
        principal,
        policyName
      );
      if (!claimed) {
        const key = removalKey(kind, principal, policyName);
        const noted = this.removals.get(key) ?? {
          kind,
          principal,
          policyName,
          removers: new Map(),
        };
        noted.removers.set(logicalId, stateResources[logicalId]);
        this.removals.set(key, noted);
      }
      return claimed;
    };
  }

  /**
   * A remover never holds its own removal: a partly failed delete would get the revoked grant put
   * back.
   */
  takeHeldRemovals(stateResources: Record<string, ResourceState>): HeldInlinePolicyRemoval[] {
    const held: HeldInlinePolicyRemoval[] = [];
    for (const [key, { kind, principal, policyName, removers }] of this.removals) {
      const { holders, unreadable } = inlinePolicyHolders(
        stateResources,
        kind,
        principal,
        policyName
      );
      const others = holders.filter(
        (h) =>
          !removers.has(h.logicalId) || stateResources[h.logicalId] !== removers.get(h.logicalId)
      );
      if (others.length === 0) continue;
      this.removals.delete(key);
      const open = new Set([...this.unsettled.values()].map((u) => u.logicalId));
      const unsettled = [...new Set(others.map((h) => h.logicalId))].filter((id) => open.has(id));
      held.push({ kind, holders: others, unreadable, unsettled });
    }
    return held;
  }
}

export interface HeldInlinePolicyRemoval {
  kind: InlinePolicyPrincipalKind;
  holders: InlinePolicyHolder[];
  unreadable: string[];
  unsettled: string[];
}

export interface InlinePolicyHolder {
  logicalId: string;
  principal: string;
  policyName: string;
  document: unknown;
}

export function inlinePolicyHolders(
  stateResources: Record<string, ResourceState>,
  kind: InlinePolicyPrincipalKind,
  principal: string,
  policyName: string
): { holders: InlinePolicyHolder[]; unreadable: string[] } {
  const holders: InlinePolicyHolder[] = [];
  const unreadable: string[] = [];
  const unnamed = (v: unknown): boolean => typeof v !== 'string' || !IAM_NAME.test(v);
  for (const [logicalId, record] of Object.entries(stateResources)) {
    if (record === null || typeof record !== 'object') continue;
    const props = record.properties ?? {};
    const standalone = standaloneInlinePolicyOf(record.resourceType, props);
    if (standalone !== undefined) {
      if (standalone.kind !== kind) continue;
      const principalMatches = sameIamName(standalone.principal, principal);
      const nameMatches = sameIamName(standalone.policyName, policyName);
      if (principalMatches && nameMatches) {
        holders.push({
          logicalId,
          principal: standalone.principal as string,
          policyName: standalone.policyName as string,
          document: props['PolicyDocument'],
        });
      } else if (
        (principalMatches || unnamed(standalone.principal)) &&
        (nameMatches || unnamed(standalone.policyName))
      ) {
        unreadable.push(logicalId);
      }
      continue;
    }
    if (record.resourceType === 'AWS::IAM::Policy') {
      const heldName = policyNameOfId(record.physicalId);
      const nameMatches = sameIamName(heldName, policyName);
      if (!nameMatches && !unnamed(heldName)) continue;
      const listed = props[POLICY_LIST_FIELDS[kind]];
      const entries = Array.isArray(listed) ? (listed as unknown[]) : [];
      const named = entries.find((p) => sameIamName(p, principal));
      if (nameMatches && typeof named === 'string') {
        holders.push({
          logicalId,
          principal: named,
          policyName: heldName as string,
          document: props['PolicyDocument'],
        });
      } else if (named !== undefined || entries.some(unnamed)) {
        unreadable.push(logicalId);
      }
      continue;
    }
    if (!Object.hasOwn(PRINCIPAL_KINDS, record.resourceType)) continue;
    if (PRINCIPAL_KINDS[record.resourceType] !== kind) continue;
    const principalMatches = sameIamName(record.physicalId, principal);
    if (!principalMatches && !unnamed(record.physicalId)) continue;
    const policies = props['Policies'];
    if (!Array.isArray(policies)) continue;
    for (const entry of policies as unknown[]) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
      const name = (entry as Record<string, unknown>)['PolicyName'];
      if (principalMatches && sameIamName(name, policyName)) {
        holders.push({
          logicalId,
          principal: record.physicalId,
          policyName: name as string,
          document: (entry as Record<string, unknown>)['PolicyDocument'],
        });
      } else if (unnamed(name) || sameIamName(name, policyName)) {
        unreadable.push(logicalId);
      }
    }
  }
  return { holders, unreadable: [...new Set(unreadable)] };
}
