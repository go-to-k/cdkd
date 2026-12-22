/**
 * CloudFormation revokes AWS's default allow-all egress when it creates a separate egress rule; the
 * Cloud Control handler only authorizes, so cdkd revokes it here.
 */
import type { SecurityGroup, SecurityGroupRule } from '@aws-sdk/client-ec2';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { getStackRecords, type StackRecordsView } from '../../deployment/stack-records-scope.js';
import type { DeleteContext, ResourceCreateResult } from '../../types/resource.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { markCreatedBeforeFailure } from '../auxiliary-failure.js';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import { pasteableAwsCommand } from '../replacement-protection-advice.js';
import { stateOrphanRecordRemedy } from '../state-orphan-remedy.js';
import {
  DEFAULT_EGRESS_FAMILIES,
  SG_EGRESS_TYPE,
  SG_TYPE,
  defaultEgressFamilyOf,
  defaultEgressRule,
  egressHolderCandidates,
  egressRuleKey,
  inlineEgressWriteMatch,
  isAllTrafficRange,
  isAwsDefaultEgress,
  redactedInlineEgressMatch,
  stackEgressRuleHolder,
  unreadableDefaultHolder,
  type DefaultEgressFamily,
} from '../sg-egress-holders.js';
import { declaresEgressRules } from '../sg-rule-identity.js';

type LiveDefault = 'aws-default' | 'described' | 'absent' | 'unknown';

/** Per run: concurrent rules of one group share one read and one revoke per family. */
const runs = new WeakMap<object, Map<string, Promise<unknown>>>();

function oncePerRun<T>(view: StackRecordsView, key: string, run: () => Promise<T>): Promise<T> {
  const owner = view.runKey ?? view;
  let calls = runs.get(owner);
  if (calls === undefined) runs.set(owner, (calls = new Map()));
  const running = calls.get(key);
  if (running !== undefined) return running as Promise<T>;
  const started = run();
  calls.set(key, started);
  started.catch(() => calls.delete(key));
  return started;
}

function liveDefault(group: SecurityGroup | undefined, family: DefaultEgressFamily): LiveDefault {
  if (!Array.isArray(group?.IpPermissionsEgress)) return 'unknown';
  for (const permission of group.IpPermissionsEgress) {
    const ranges =
      family === 'ipv4'
        ? (permission.IpRanges ?? []).filter((r) =>
            isAllTrafficRange(permission.IpProtocol, r.CidrIp, '0.0.0.0/0')
          )
        : (permission.Ipv6Ranges ?? []).filter((r) =>
            isAllTrafficRange(permission.IpProtocol, r.CidrIpv6, '::/0')
          );
    if (ranges.length > 0) {
      return (ranges[0]!.Description ?? '') === '' ? 'aws-default' : 'described';
    }
  }
  return 'absent';
}

function revokeCommand(groupId: string, family: DefaultEgressFamily): string {
  return family === 'ipv4'
    ? pasteableAwsCommand()`aws ec2 revoke-security-group-egress --group-id ${groupId} --ip-permissions 'IpProtocol=-1,IpRanges=[{CidrIp=0.0.0.0/0}]'`.render()
    : pasteableAwsCommand()`aws ec2 revoke-security-group-egress --group-id ${groupId} --ip-permissions 'IpProtocol=-1,Ipv6Ranges=[{CidrIpv6=::/0}]'`.render();
}

export async function createSeparateEgressRule(
  provider: CloudControlProvider,
  logicalId: string,
  properties: Record<string, unknown>,
  create: () => Promise<ResourceCreateResult>,
  resumed = false
): Promise<ResourceCreateResult> {
  const view = getStackRecords();
  const groupId = properties['GroupId'];
  if (view === undefined || typeof groupId !== 'string' || groupId === '') return create();
  const group = [...(view.recorded?.() ?? view.live())].find(
    ([, record]) => record.resourceType === SG_TYPE && record.physicalId === groupId
  );
  if (declaresEgressRules(group?.[1].properties?.['SecurityGroupEgress'])) return create();

  const ec2 = () => provider.ec2ClientInCcRegion(SG_EGRESS_TYPE, logicalId, groupId);
  const readGroup = () =>
    oncePerRun(view, JSON.stringify([groupId, 'read']), async () => {
      const { DescribeSecurityGroupsCommand } = await import('@aws-sdk/client-ec2');
      try {
        const answer = await (
          await ec2()
        ).send(new DescribeSecurityGroupsCommand({ GroupIds: [groupId] }));
        return answer.SecurityGroups?.[0];
      } catch (error) {
        provider.logger.debug(
          safeMsg`${logicalId}: could not read its security group's egress rules (${error instanceof Error ? error.name : typeof error})`
        );
        return undefined;
      }
    });
  const heldInStack = (family: DefaultEgressFamily): boolean =>
    stackEgressRuleHolder(
      egressHolderCandidates(view),
      logicalId,
      groupId,
      defaultEgressRule(family)
    ) !== undefined;
  const own = defaultEgressFamilyOf(properties);

  const revoke = async (groupLogicalId: string, family: DefaultEgressFamily): Promise<void> => {
    const live = liveDefault(await readGroup(), family);
    const dropFromBaseline = (): void => {
      view.recordObservedEntriesDropped?.(groupLogicalId, 'SecurityGroupEgress', (rule) =>
        isAwsDefaultEgress(rule, family)
      );
    };
    if (live === 'absent') return dropFromBaseline();
    if (live === 'described') {
      if (family !== own) {
        provider.logger.warn(
          safeMsg`SecurityGroup ${groupLogicalId}: holds an allow-all egress rule with a description that this stack does not declare, so cdkd left it and the group's separate egress rules do not restrict its outbound traffic. If nothing needs the rule, revoke it with ${revokeCommand(groupId, family)}.`
        );
      }
      return;
    }
    const unreadable = unreadableDefaultHolder(
      egressHolderCandidates(view),
      logicalId,
      groupId,
      family
    );
    if (unreadable !== undefined) {
      if (family === own) return;
      provider.logger.warn(
        safeMsg`SecurityGroup ${groupLogicalId}: may hold AWS's default allow-all egress rule. cdkd left it, because ${unreadable} declares its address through a secret or a NoEcho value and may be that rule. If it is not, revoke the rule with ${revokeCommand(groupId, family)}.`
      );
      return;
    }
    const { RevokeSecurityGroupEgressCommand } = await import('@aws-sdk/client-ec2');
    try {
      await (
        await ec2()
      ).send(
        new RevokeSecurityGroupEgressCommand({
          GroupId: groupId,
          IpPermissions: [
            family === 'ipv4'
              ? { IpProtocol: '-1', IpRanges: [{ CidrIp: '0.0.0.0/0' }] }
              : { IpProtocol: '-1', Ipv6Ranges: [{ CidrIpv6: '::/0' }] },
          ],
        })
      );
    } catch (error) {
      if (!(error instanceof Error && error.name === 'InvalidPermission.NotFound')) throw error;
    }
    dropFromBaseline();
    const line = safeMsg`SecurityGroup ${groupLogicalId}: revoked AWS's default allow-all ${family === 'ipv4' ? 'IPv4' : 'IPv6'} egress rule, which its separate egress rules replace`;
    if (view.writtenFreshThisRun?.(groupLogicalId) === true) provider.logger.debug(line);
    else provider.logger.info(line);
  };
  const settle = async (family: DefaultEgressFamily): Promise<void> => {
    if (group === undefined || heldInStack(family)) return;
    await oncePerRun(view, JSON.stringify([groupId, family]), () => revoke(group[0], family));
  };

  // AWS answers Duplicate for a rule equal to its default, so that default goes first; the others go
  // last, to keep the group's traffic flowing until its new rule exists.
  // A resumed rule may already be the one found, so only a sibling's running revoke is awaited.
  if (own !== undefined) {
    try {
      if (resumed) await runs.get(view.runKey ?? view)?.get(JSON.stringify([groupId, own]));
      else await settle(own);
    } catch (error) {
      throw revokeFailure(error, logicalId);
    }
  }
  const result = await create();
  try {
    const rest = DEFAULT_EGRESS_FAMILIES.filter((family) => family !== own);
    if (group !== undefined) for (const family of rest) await settle(family);
    else {
      await oncePerRun(view, JSON.stringify([groupId, 'outside']), async () => {
        const live = await readGroup();
        for (const family of rest) {
          const state = liveDefault(live, family);
          if (heldInStack(family) || (state !== 'aws-default' && state !== 'unknown')) continue;
          const found =
            state === 'unknown'
              ? "cdkd could not read whether it still holds an allow-all egress rule (AWS's default); if it does, this"
              : "still holds an allow-all egress rule (AWS's default), so this";
          provider.logger.warn(
            safeMsg`${logicalId}: its security group is not in this stack, and ${found} rule does not restrict the group's outbound traffic. CloudFormation revokes that rule here; cdkd leaves it, because another stack may declare it, and does not repeat this warning on later deploys. If none does, revoke it with ${revokeCommand(groupId, family)}.`
          );
        }
      });
    }
  } catch (error) {
    throw markCreatedBeforeFailure(
      revokeFailure(error, logicalId),
      logicalId,
      SG_EGRESS_TYPE,
      result.physicalId
    );
  }
  return result;
}

function revokeFailure(error: unknown, logicalId: string): ProvisioningError {
  const failure = new ProvisioningError(
    safeMsg`Failed to revoke the security group's default allow-all egress rule for ${logicalId}: ${describeAwsFailure(error).summary}`,
    SG_EGRESS_TYPE,
    logicalId,
    undefined,
    error instanceof Error ? error : undefined
  );
  // The caller's own permission: its wording would otherwise retry as IAM propagation.
  return /^(AccessDenied|UnauthorizedOperation)/.test((error as { name?: string })?.name ?? '')
    ? markNonRetryable(failure)
    : failure;
}

function liveRuleProperties(rule: SecurityGroupRule): Record<string, unknown> {
  const all = rule.IpProtocol === '-1';
  return {
    IpProtocol: rule.IpProtocol,
    ...(!all && { FromPort: rule.FromPort, ToPort: rule.ToPort }),
    ...(rule.CidrIpv4 !== undefined && { CidrIp: rule.CidrIpv4 }),
    ...(rule.CidrIpv6 !== undefined && { CidrIpv6: rule.CidrIpv6 }),
    ...(rule.PrefixListId !== undefined && { DestinationPrefixListId: rule.PrefixListId }),
    ...(rule.ReferencedGroupInfo?.GroupId !== undefined && {
      DestinationSecurityGroupId: rule.ReferencedGroupInfo.GroupId,
    }),
  };
}

/**
 * Whether a separate rule's delete would revoke a rule a surviving record declares. `unknown`: that
 * record's address is redacted, so cdkd cannot tell.
 */
export async function survivingEgressRuleHolder(
  provider: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  properties: Record<string, unknown> | undefined
): Promise<{ holder: string; verdict: 'held' | 'unknown' } | undefined> {
  const view = getStackRecords();
  const groupId = properties?.['GroupId'];
  if (view === undefined || properties === undefined || typeof groupId !== 'string') {
    return undefined;
  }
  const byId = physicalId.startsWith('sgr-');
  const others = [...view.survivors()].filter(([id]) => id !== logicalId);
  // Cloud Control records a duplicate create under the existing rule's id.
  const twin = others.find(
    ([, record]) => record.resourceType === SG_EGRESS_TYPE && record.physicalId === physicalId
  );
  if (byId && twin !== undefined) return { holder: twin[0], verdict: 'held' };
  const candidates = byId ? others.filter(([, record]) => record.resourceType === SG_TYPE) : others;
  const holderOf = (rule: unknown): { holder: string; verdict: 'held' } | undefined => {
    const holder = stackEgressRuleHolder(candidates, logicalId, groupId, rule);
    return holder === undefined ? undefined : { holder, verdict: 'held' };
  };
  const readable = egressRuleKey(properties) !== undefined;
  const recorded = holderOf(properties);
  if (!byId) return recorded;
  const group = candidates.find(([, record]) => record.physicalId === groupId);
  const inline = group?.[1].properties?.['SecurityGroupEgress'];
  if (group === undefined || !declaresEgressRules(inline)) return undefined;

  // A rule edited outside cdkd keeps its id, so what it holds now decides.
  const { DescribeSecurityGroupRulesCommand } = await import('@aws-sdk/client-ec2');
  let rule: SecurityGroupRule | undefined;
  let written: 'same' | 'other' | undefined;
  let match = redactedInlineEgressMatch(inline, properties);
  try {
    const ec2 = await provider.ec2ClientInCcRegion(SG_EGRESS_TYPE, logicalId, physicalId);
    const response = await ec2.send(
      new DescribeSecurityGroupRulesCommand({ SecurityGroupRuleIds: [physicalId] })
    );
    rule = response.SecurityGroupRules?.[0];
  } catch (error) {
    if ((error as { name?: string })?.name === 'InvalidSecurityGroupRuleId.NotFound') {
      return undefined;
    }
  }
  if (rule !== undefined) {
    const live = liveRuleProperties(rule);
    const held = holderOf(live);
    if (held !== undefined) return held;
    written = inlineEgressWriteMatch(view, groupId, live);
    if (written === 'same') return { holder: group[0], verdict: 'held' };
    match = redactedInlineEgressMatch(inline, live) && (match ?? 'maybe');
  } else if (recorded !== undefined) {
    return recorded;
  }
  // A reference can resolve to another value now than when the rule was created.
  if (match === 'same' && written === undefined) return { holder: group[0], verdict: 'held' };
  return match !== undefined || (rule === undefined && !readable)
    ? { holder: group[0], verdict: 'unknown' }
    : undefined;
}

export const UNKNOWN_EGRESS_HOLDER_SKIP_REASON =
  'its security group may declare the same egress rule behind a redacted address';

export function unknownEgressHolderWarning(
  logicalId: string,
  physicalId: string,
  holder: string,
  properties: Record<string, unknown> | undefined,
  context: DeleteContext | undefined
): string {
  const command =
    pasteableAwsCommand()`aws ec2 revoke-security-group-egress --group-id ${String(properties?.['GroupId'])} --security-group-rule-ids ${physicalId}`.render();
  return safeMsg`${logicalId}: left its egress rule in place, because ${holder} may declare the same rule and a secret or NoEcho address keeps cdkd from comparing them. If ${holder} does not declare it, revoke it with ${command} and run the command again. If it does, run ${stateOrphanRecordRemedy(context, logicalId)}.`;
}
