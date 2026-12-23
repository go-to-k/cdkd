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
import type { EC2Provider } from '../ec2-provider.js';

const POLL_ATTEMPTS = 120;
const POLL_INTERVAL_MS = 2000;

/** Undefined when the group uses the account quota. */
export function declaredMaxRules(properties: Record<string, unknown>): number | undefined {
  const value = properties['MaxRules'];
  return value === undefined || value === null ? undefined : Number(value);
}

function inlineRuleCount(properties: Record<string, unknown>): number {
  const count = (key: string): number => {
    const rules = properties[key];
    return Array.isArray(rules) ? rules.length : 0;
  };
  return Math.max(count('SecurityGroupIngress'), count('SecurityGroupEgress'));
}

/**
 * EC2 refuses a limit below the rules the group holds, and a rule above its limit. So a limit that
 * must admit the new rules changes before them, and one the old rules exceed changes after them.
 */
export function maxRulesChangeOrder(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): 'none' | 'before-rules' | 'after-rules' {
  const next = declaredMaxRules(properties);
  const previous = declaredMaxRules(previousProperties);
  if (next === previous) return 'none';
  if (previous !== undefined) {
    return inlineRuleCount(properties) > previous || (next !== undefined && next > previous)
      ? 'before-rules'
      : 'after-rules';
  }
  return next !== undefined && inlineRuleCount(previousProperties) > next
    ? 'after-rules'
    : 'before-rules';
}

/** The change is asynchronous, and EC2 refuses a second one while the first is in progress. */
export async function applySecurityGroupMaxRules(
  this: EC2Provider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  next: number | undefined
): Promise<void> {
  const current = await this.waitForSecurityGroupMaxRules(
    logicalId,
    physicalId,
    resourceType,
    (group) => group.MaxRulesUpdate?.Status !== 'modify-in-progress'
  );
  // EC2 refuses a modify to the value the group already has.
  if (current.MaxRules === next) return;
  throwIfDeadlineExpired();
  if (next === undefined) {
    await this.ec2Client.send(
      new ResetSecurityGroupAttributeCommand({ GroupId: physicalId, Attribute: 'maxRules' })
    );
  } else {
    await this.ec2Client.send(
      new ModifySecurityGroupAttributeCommand({ GroupId: physicalId, MaxRules: next })
    );
  }
  await this.waitForSecurityGroupMaxRules(logicalId, physicalId, resourceType, (group) => {
    const update = group.MaxRulesUpdate;
    if (update?.Status === 'modify-failed' && update.Value === next) {
      throw new ProvisioningError(
        `EC2 could not ${next === undefined ? 'remove MaxRules from' : `set MaxRules to ${next} on`} SecurityGroup ${logicalId}: ${update.Message ?? 'no reason given'}`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    return update?.Status !== 'modify-in-progress' && group.MaxRules === next;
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
  try {
    for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt++) {
      if (watch.isInterrupted()) throw watch.onInterrupted();
      if (enclosingDeadlineExpired()) break;
      const response = await this.ec2Client.send(
        new DescribeSecurityGroupsCommand({ GroupIds: [physicalId] })
      );
      const group = response.SecurityGroups?.[0];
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
        `Timed out waiting for the MaxRules update of SecurityGroup ${logicalId}; read MaxRulesUpdate with DescribeSecurityGroups before retrying`,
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
  applySecurityGroupMaxRules,
  waitForSecurityGroupMaxRules,
};
