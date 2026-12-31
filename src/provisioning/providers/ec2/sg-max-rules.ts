import {
  DescribeSecurityGroupsCommand,
  ModifySecurityGroupAttributeCommand,
  ResetSecurityGroupAttributeCommand,
  type SecurityGroup,
} from '@aws-sdk/client-ec2';
import {
  enclosingDeadlineExpired,
  enclosingDeadlineRemainingMs,
  sleepWithinDeadline,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import type { UpdateContext } from '../../../types/resource.js';
import type { EC2Provider } from '../ec2-provider.js';
import { waitReads } from '../../status-read-again.js';

const POLL_ATTEMPTS = 120;
const POLL_INTERVAL_MS = 2000;
/** AWS raises the rules-per-group quota on request, never below this. */
const DEFAULT_QUOTA = 60;
/** An earlier update's `modify-failed` stays readable for a moment after a new one is accepted. */
const EARLIER_FAILURE_READS = 5;

type Properties = Record<string, unknown>;

/** Undefined when the group uses the account quota. */
export function declaredMaxRules(properties: Properties): number | undefined {
  const value = properties['MaxRules'];
  return value === undefined || value === null ? undefined : Number(value);
}

function inlineRuleCount(properties: Properties): number {
  // EC2 counts each family alone, and a rule naming a group or a prefix list in both.
  const count = (key: string): number => {
    const rules: unknown[] = Array.isArray(properties[key]) ? properties[key] : [];
    const holding = (cidr: string): number =>
      rules.filter((rule) => (rule as Properties | null)?.[cidr] != null).length;
    return rules.length - Math.min(holding('CidrIp'), holding('CidrIpv6'));
  };
  return Math.max(count('SecurityGroupIngress'), count('SecurityGroupEgress'));
}

export function maxRulesInProgress(group: SecurityGroup): boolean {
  return group.MaxRulesUpdate?.Status === 'modify-in-progress';
}

/**
 * EC2 refuses a limit below the rules the group holds, and a rule above its limit, so a raise goes
 * before the rule changes and a lowering after them. Rule counts are only a fallback: EC2 counts
 * IPv4 and IPv6 apart, a prefix list by its size, and rules declared outside the group.
 */
export function maxRulesChangeOrder(
  live: number | undefined,
  next: number | undefined,
  properties: Properties,
  previousProperties: Properties
): 'before-rules' | 'after-rules' {
  const from = live ?? DEFAULT_QUOTA;
  const to = next ?? DEFAULT_QUOTA;
  // Against a raised quota, the default says nothing about which side is higher.
  if (live === undefined) {
    return to <= DEFAULT_QUOTA || inlineRuleCount(previousProperties) > to
      ? 'after-rules'
      : 'before-rules';
  }
  if (next === undefined && from > DEFAULT_QUOTA && inlineRuleCount(properties) > from) {
    return 'before-rules';
  }
  return to >= from ? 'before-rules' : 'after-rules';
}

/**
 * Applies a raise now and returns the lowering to run after the rule changes. Reads nothing when
 * the declared value is unchanged, unless an earlier update may still be landing.
 */
export async function startSecurityGroupMaxRulesChange(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Properties,
  previousProperties: Properties,
  context: UpdateContext | undefined
): Promise<(() => Promise<void>) | undefined> {
  const next = declaredMaxRules(properties);
  if (
    next === declaredMaxRules(previousProperties) &&
    context?.unsettledProperties?.has('MaxRules') !== true
  ) {
    return undefined;
  }
  const current = await this.waitForSecurityGroupMaxRules(
    logicalId,
    physicalId,
    resourceType,
    (group) => !maxRulesInProgress(group)
  );
  // EC2 refuses a modify to the value the group already has.
  if (current.MaxRules === next) return undefined;
  const apply = (): Promise<void> =>
    this.applySecurityGroupMaxRules(
      logicalId,
      physicalId,
      resourceType,
      next,
      current.MaxRulesUpdate?.Status === 'modify-failed',
      context
    );
  if (maxRulesChangeOrder(current.MaxRules, next, properties, previousProperties) === 'after-rules')
    return apply;
  await apply();
  return undefined;
}

export async function applySecurityGroupMaxRules(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  next: number | undefined,
  failedBefore: boolean,
  context: UpdateContext | undefined
): Promise<void> {
  throwIfDeadlineExpired();
  context?.markUnsettled?.('MaxRules');
  if (next === undefined) {
    await this.ec2Client.send(
      new ResetSecurityGroupAttributeCommand({ GroupId: physicalId, Attribute: 'maxRules' })
    );
  } else {
    await this.ec2Client.send(
      new ModifySecurityGroupAttributeCommand({ GroupId: physicalId, MaxRules: next })
    );
  }
  let earlierFailureReads = failedBefore ? EARLIER_FAILURE_READS : 0;
  await this.waitForSecurityGroupMaxRules(logicalId, physicalId, resourceType, (group) => {
    const update = group.MaxRulesUpdate;
    if (update?.Status === 'modify-failed') {
      if (earlierFailureReads-- > 0) return false;
      const reason = maskerOrIdentity(context?.maskSecrets)(update.Message ?? 'no reason given');
      throw new ProvisioningError(
        `EC2 could not ${next === undefined ? 'remove' : 'change'} MaxRules on SecurityGroup ${logicalId}: ${reason}`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    if (maxRulesInProgress(group)) earlierFailureReads = 0;
    return !maxRulesInProgress(group) && group.MaxRules === next;
  });
}

export async function waitForSecurityGroupMaxRules(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  settled: (group: SecurityGroup) => boolean
): Promise<SecurityGroup> {
  const watch = startInterruptWatch(`SecurityGroup ${logicalId} MaxRules wait`);
  const reads = waitReads(this.logger, `SecurityGroup ${logicalId} MaxRules`, 'ends-on-interrupt');
  try {
    for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      if (enclosingDeadlineExpired()) break;
      const response = await reads.next(() =>
        this.ec2Client.send(new DescribeSecurityGroupsCommand({ GroupIds: [physicalId] }))
      );
      const group = response?.SecurityGroups?.[0];
      if (group && settled(group)) return group;
      if (attempt < POLL_ATTEMPTS - 1) {
        await sleepWithinDeadline(
          Math.max(0, Math.min(POLL_INTERVAL_MS, enclosingDeadlineRemainingMs())),
          (ms) => this.sleep(ms)
        );
      }
    }
    throw markNonRetryable(
      new ProvisioningError(
        `Timed out waiting for the MaxRules update of SecurityGroup ${logicalId}${reads.note()}; read MaxRulesUpdate with DescribeSecurityGroups before retrying`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  } finally {
    watch.dispose();
  }
}

export const securityGroupMaxRulesMethods = {
  startSecurityGroupMaxRulesChange,
  applySecurityGroupMaxRules,
  waitForSecurityGroupMaxRules,
};
