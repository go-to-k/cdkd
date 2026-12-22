import { ProvisioningError } from '../utils/error-handler.js';
import { SNS_DEFAULT_POLICY_ID } from './settle-after-own-write.js';

export function isSnsDefaultPolicy(document: unknown): boolean {
  return (
    typeof document === 'object' &&
    document !== null &&
    (document as Record<string, unknown>)['Id'] === SNS_DEFAULT_POLICY_ID
  );
}

export function isSnsTopicArn(value: string): boolean {
  return /^arn:[a-z0-9-]+:sns:[a-z0-9-]+:\d{12}:[\w.-]+$/.test(value);
}

/**
 * SNS rejects an empty topic policy, so removing one means writing this default, as CloudFormation
 * does.
 */
export function defaultTopicPolicy(topicArn: string): string | undefined {
  if (!isSnsTopicArn(topicArn)) return undefined;
  const account = topicArn.split(':')[4]!;
  return JSON.stringify({
    Version: '2008-10-17',
    Id: '__default_policy_ID',
    Statement: [
      {
        Sid: '__default_statement_ID',
        Effect: 'Allow',
        Principal: { AWS: '*' },
        Action: [
          'SNS:GetTopicAttributes',
          'SNS:SetTopicAttributes',
          'SNS:AddPermission',
          'SNS:RemovePermission',
          'SNS:DeleteTopic',
          'SNS:Subscribe',
          'SNS:ListSubscriptionsByTopic',
          'SNS:Publish',
        ],
        Resource: topicArn,
        Condition: { StringEquals: { 'AWS:SourceOwner': account } },
      },
    ],
  });
}

export function defaultTopicPolicyOrThrow(
  topicArn: string,
  resourceType: string,
  logicalId: string
): string {
  const defaultPolicy = defaultTopicPolicy(topicArn);
  if (defaultPolicy === undefined) {
    throw new ProvisioningError(
      `Cannot set SNS topic policy ${logicalId} on ${topicArn}: not an SNS topic ARN`,
      resourceType,
      logicalId,
      topicArn
    );
  }
  return defaultPolicy;
}
