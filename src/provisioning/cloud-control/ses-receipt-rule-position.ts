import { markNonRetryable } from '../../deployment/retryable-errors.js';
import type { ResourceUpdateResult, UpdateContext } from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { displaySafe } from '../../utils/display-safe.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import { mayBeHeld } from '../cc-unread-previous.js';
import { maskCallerIdentity } from './caller-identity.js';

export const RECEIPT_RULE_TYPE = 'AWS::SES::ReceiptRule';

function declared(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/** A drift revert's sides come from AWS, which never returns `After`: its absence removes nothing. */
export function removesReceiptRuleAfter(
  resourceType: string,
  previous: Readonly<Record<string, unknown>>,
  desired: Readonly<Record<string, unknown>>,
  context: UpdateContext | undefined
): boolean {
  if (resourceType !== RECEIPT_RULE_TYPE || declared(desired['After'])) return false;
  if (context?.desiredFromAwsReadback === true) return false;
  return mayBeHeld('After', previous, context);
}

/**
 * Cloud Control moves a rule that lost `After` to the head only when the same patch changes `Rule`,
 * so set the position itself.
 */
export async function moveReceiptRuleToHead(input: {
  logicalId: string;
  physicalId: string;
  context: UpdateContext | undefined;
  result: ResourceUpdateResult;
  region: () => Promise<string | undefined>;
  debug: (message: string) => void;
}): Promise<ResourceUpdateResult> {
  const { logicalId, physicalId, context, result } = input;
  // The Cloud Control part already applied, so a failure here leaves its keys changed too.
  for (const key of new Set([...(result.sentTopLevelKeys ?? []), 'After'])) {
    context?.markUnsettled?.(key);
  }
  const [RuleName, RuleSetName, ...rest] = physicalId.split('|');
  const region = canonicalizeRegion((await input.region())?.trim());
  if (!RuleName || !RuleSetName || rest.length > 0 || !region) {
    throw new ProvisioningError(
      `${logicalId}: After was removed, but cdkd could not identify the receipt rule or its region to move it to the head of its rule set. Check the rule's Cloud Control identifier and the stack region, then retry.`,
      RECEIPT_RULE_TYPE,
      logicalId,
      physicalId
    );
  }
  const { SESClient, SetReceiptRulePositionCommand } = await import('@aws-sdk/client-ses');
  const client = new SESClient({ ...ambientClientDefaults(), region });
  try {
    await client.send(new SetReceiptRulePositionCommand({ RuleSetName, RuleName }));
  } catch (error) {
    const detail = maskerOrIdentity(context?.maskSecrets)(
      maskCallerIdentity(displaySafe(describeAwsFailure(error).detail))
    );
    const failure = new ProvisioningError(
      `${logicalId}: After was removed, but moving the receipt rule to the head of its rule set failed, so it may keep its old position: ${detail}. Allow ses:SetReceiptRulePosition if it was denied, then retry.`,
      RECEIPT_RULE_TYPE,
      logicalId,
      physicalId,
      error instanceof Error ? error : undefined
    );
    // The caller's own permission: its wording would otherwise retry as IAM propagation.
    throw /^AccessDenied/.test((error as { name?: string } | undefined)?.name ?? '')
      ? markNonRetryable(failure)
      : failure;
  } finally {
    client.destroy();
  }
  input.debug(`${logicalId}: moved the receipt rule to the head of its rule set`);
  const { sentNothing: _sent, ...moved } = result;
  return moved;
}
