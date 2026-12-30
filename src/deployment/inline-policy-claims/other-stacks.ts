import { holderShown } from '../../provisioning/surviving-holders.js';
import { policyContentKey } from '../../provisioning/policy-document-content.js';
import type { InlinePolicyClaimed, InlinePolicyPrincipalKind } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { safeMsg } from '../../utils/display-safe.js';
import { getLogger } from '../../utils/logger.js';
import type { StackRecordsView, StackWrite } from '../stack-records-scope.js';
import {
  isInlinePolicyPrincipalType,
  isStandaloneInlinePolicyType,
  POLICY_LIST_FIELDS,
  removalKey,
  sameIamName,
} from './names.js';
import { type InlinePolicyHolder, inlinePolicyHolders } from './rollback-writers.js';

function sameDocument(a: unknown, b: unknown): boolean {
  return a !== undefined && b !== undefined && policyContentKey(a) === policyContentKey(b);
}

type Properties = Record<string, unknown>;

const memberNames = (list: unknown, name: (member: unknown) => unknown): Set<unknown> =>
  new Set(Array.isArray(list) ? list.map(name) : []);
const policyNameOf = (member: unknown): unknown =>
  (member as { PolicyName?: unknown } | null | undefined)?.PolicyName;

/** The document the resource gave the policy. */
function documentOf(
  resourceType: string,
  properties: Properties | undefined,
  policyName: string
): unknown {
  if (!isInlinePolicyPrincipalType(resourceType)) return properties?.['PolicyDocument'];
  const policies = properties?.['Policies'];
  const entry = Array.isArray(policies)
    ? (policies as unknown[]).find((member) => sameIamName(policyNameOf(member), policyName))
    : undefined;
  return (entry as { PolicyDocument?: unknown } | undefined)?.PolicyDocument;
}

/** Whether an update takes an inline policy off a principal: its name, or the principal, goes. */
export function updateDropsInlinePolicy(
  resourceType: string,
  desired: Properties,
  previous: Properties
): boolean {
  const dropped = (key: string, name: (member: unknown) => unknown): boolean => {
    const kept = memberNames(desired[key], name);
    return [...memberNames(previous[key], name)].some((member) => !kept.has(member));
  };
  if (isInlinePolicyPrincipalType(resourceType)) return dropped('Policies', policyNameOf);
  return (
    resourceType === 'AWS::IAM::Policy' &&
    (desired['PolicyName'] !== previous['PolicyName'] ||
      Object.values(POLICY_LIST_FIELDS).some((key) => dropped(key, (member) => member)))
  );
}

export interface AcrossStacksClaim {
  readonly claimed: InlinePolicyClaimed;
  /** Names each policy that was left with a document its holder may not declare. */
  readonly warnOfOtherDocuments: () => void;
}

const NAME_PROPERTY: Record<string, string> = {
  'AWS::IAM::Policy': 'PolicyName',
  'AWS::IAM::Role': 'RoleName',
  'AWS::IAM::User': 'UserName',
  'AWS::IAM::Group': 'GroupName',
};

/**
 * The record another stack is about to have. With unknown new values its recorded ones count: a
 * removal there asks once its own are known, so the two never leave the policy to each other.
 */
function writtenRecord({ before, resourceType, properties }: StackWrite): ResourceState {
  if (before !== undefined && properties === undefined) return before;
  // A role, user or group being made holds nothing of the existing one, whatever name it declares.
  if (before === undefined && isInlinePolicyPrincipalType(resourceType)) {
    return { resourceType, physicalId: '', properties: {} } as unknown as ResourceState;
  }
  const key = NAME_PROPERTY[resourceType] ?? '';
  const declared = properties?.[key];
  const name = typeof declared === 'string' ? declared : undefined;
  // The recorded id is the real name, which a prefix can set apart from the declared one.
  const renamed = name !== undefined && name !== before?.properties?.[key];
  return {
    ...before,
    resourceType,
    physicalId: before === undefined || renamed ? (name ?? '') : before.physicalId,
    properties: properties ?? {},
  } as ResourceState;
}

/**
 * For the removal of an inline policy: also claimed by a surviving record of another stack of the
 * nested tree. A stack's own records are left to `claimed`, which knows what this run wrote.
 */
export function claimedAcrossStacks(
  records: StackRecordsView | undefined,
  removed: {
    readonly logicalId: string;
    readonly resourceType: string;
    readonly properties: Properties | undefined;
  },
  claimed: InlinePolicyClaimed | undefined
): AcrossStacksClaim | undefined {
  const { logicalId, resourceType, properties } = removed;
  if (
    records?.own === undefined ||
    (resourceType !== 'AWS::IAM::Policy' &&
      !isStandaloneInlinePolicyType(resourceType) &&
      !isInlinePolicyPrincipalType(resourceType))
  ) {
    return undefined;
  }
  const writing = (): Array<readonly [string, StackWrite]> => [...(records.writing?.() ?? [])];
  const holdersOf = (
    kind: InlinePolicyPrincipalKind,
    principal: string,
    policyName: string
  ): InlinePolicyHolder[] => {
    const others: Record<string, ResourceState> = Object.fromEntries([
      ...[...records.survivors()].filter(([holder]) => holder.includes('/')),
      ...writing().map(([holder, record]) => [holder, writtenRecord(record)] as const),
    ]);
    return inlinePolicyHolders(others, kind, principal, policyName).holders;
  };
  const isCurrent = (
    kind: InlinePolicyPrincipalKind,
    principal: string,
    policyName: string
  ): boolean => {
    const held = documentOf(resourceType, properties, policyName);
    return holdersOf(kind, principal, policyName).some(({ logicalId: holder, document }) => {
      if (sameDocument(document, held) || records.writtenFreshThisRun?.(holder) === true) {
        return true;
      }
      const found = records.foundBefore?.(holder);
      if (found === undefined) return false;
      const { record } = found;
      const before =
        record && inlinePolicyHolders({ [holder]: record }, kind, principal, policyName);
      return document !== undefined && !sameDocument(before?.holders[0]?.document, document);
    });
  };
  const left = new Map<string, Parameters<typeof holdersOf>>();
  return {
    claimed: (kind, principal, policyName) => {
      if (claimed?.(kind, principal, policyName) === true) return true;
      const holders = holdersOf(kind, principal, policyName);
      if (holders.length === 0) return false;
      left.set(removalKey(kind, principal, policyName), [kind, principal, policyName]);
      return true;
    },
    warnOfOtherDocuments: () => {
      for (const asked of left.values()) {
        // The other stack may have written or dropped it since.
        const holders = holdersOf(...asked);
        if (holders.length === 0 || isCurrent(...asked)) continue;
        const holder = holders[0]!.logicalId;
        getLogger().warn(
          safeMsg`${logicalId}: ${holderShown(holder)} declares the same inline policy, so it was left in place, but it may still hold the document of ${logicalId}. Check that it holds what ${holder} declares.`
        );
      }
    },
  };
}
