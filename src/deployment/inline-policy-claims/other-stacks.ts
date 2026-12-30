import { holderShown } from '../../provisioning/surviving-holders.js';
import {
  holdsUnresolvedValue,
  policyContentKey,
} from '../../provisioning/policy-document-content.js';
import type { InlinePolicyClaimed, InlinePolicyPrincipalKind } from '../../types/resource.js';
import type { ResourceState } from '../../types/state.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { safeMsg } from '../../utils/display-safe.js';
import { getLogger } from '../../utils/logger.js';
import type { StackRecordsView } from '../stack-records-scope.js';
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
  /** Gives each policy that was left, but holds another document, the one its holder records. */
  readonly settle: () => Promise<void>;
}

async function putBack(
  kind: InlinePolicyPrincipalKind,
  { principal: name, policyName: PolicyName, document }: InlinePolicyHolder
): Promise<void> {
  const iam = await import('@aws-sdk/client-iam');
  const client = getAwsClients().iam;
  const PolicyDocument = typeof document === 'string' ? document : JSON.stringify(document);
  const rest = { PolicyName, PolicyDocument };
  if (kind === 'role') await client.send(new iam.PutRolePolicyCommand({ RoleName: name, ...rest }));
  else if (kind === 'user')
    await client.send(new iam.PutUserPolicyCommand({ UserName: name, ...rest }));
  else await client.send(new iam.PutGroupPolicyCommand({ GroupName: name, ...rest }));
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
  const holdersOf = (
    kind: InlinePolicyPrincipalKind,
    principal: string,
    policyName: string
  ): InlinePolicyHolder[] => {
    const others: Record<string, ResourceState> = Object.fromEntries(
      [...records.survivors()].filter(([holder]) => holder.includes('/'))
    );
    return inlinePolicyHolders(others, kind, principal, policyName).holders;
  };
  const stale = new Map<string, readonly [InlinePolicyPrincipalKind, InlinePolicyHolder]>();
  return {
    claimed: (kind, principal, policyName) => {
      const own = claimed?.(kind, principal, policyName) === true;
      const holders = holdersOf(kind, principal, policyName);
      if (own || holders.length === 0) return own;
      const held = documentOf(resourceType, properties, policyName);
      const current = holders.some(
        ({ logicalId: holder, document }) =>
          records.writtenFreshThisRun?.(holder) === true || sameDocument(document, held)
      );
      if (!current) stale.set(removalKey(kind, principal, policyName), [kind, holders[0]!]);
      return true;
    },
    settle: async () => {
      for (const [kind, holder] of stale.values()) {
        const shown = holderShown(holder.logicalId);
        if (holder.document === undefined || holdsUnresolvedValue(holder.document)) {
          getLogger().warn(
            safeMsg`${logicalId}: ${shown} declares the same inline policy, so it was left in place, but its recorded document is absent or redacted. Check that the policy holds what ${holder.logicalId} declares.`
          );
          continue;
        }
        await putBack(kind, holder);
        getLogger().info(
          safeMsg`${logicalId}: ${shown} declares the same inline policy, so it was given that document instead of being deleted`
        );
      }
    },
  };
}
