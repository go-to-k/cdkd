import { DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import type { IAMClient } from '@aws-sdk/client-iam';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { type AwsClients } from '../../../utils/aws-clients.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { getLogger } from '../../../utils/logger.js';

export interface PreDeletedInlinePolicy {
  logicalId: string;
  kind: 'role' | 'user' | 'group';
  principal: string;
  policyName: string;
  document: string;
}

export interface PreDeletedResourcePolicy {
  logicalId: string;
  kind: 'queue' | 'topic';
  target: string;
  document: string;
}

export type PreDeletedPolicy = PreDeletedInlinePolicy | PreDeletedResourcePolicy;

export function isPreDeletedResourcePolicy(
  e: PreDeleteJournalEntry
): e is PreDeletedResourcePolicy {
  return e.kind === 'queue' || e.kind === 'topic';
}

export function isPreDeletedInlinePolicy(e: PreDeleteJournalEntry): e is PreDeletedInlinePolicy {
  return e.kind === 'role' || e.kind === 'user' || e.kind === 'group';
}

export interface BucketNotificationRule {
  Id?: string | undefined;
  [key: string]: unknown;
}

export const BUCKET_NOTIFICATION_RULE_LISTS = [
  'TopicConfigurations',
  'QueueConfigurations',
  'LambdaFunctionConfigurations',
] as const;
export type BucketNotificationRuleList = (typeof BUCKET_NOTIFICATION_RULE_LISTS)[number];

/**
 * The CDK handler's Create keeps existing bucket rules, so old ones must come off before phase 2
 * or S3 rejects the duplicates.
 */
export interface ReleasedBucketNotificationRules {
  logicalId: string;
  kind: 'bucket-notification';
  bucket: string;
  region: string;
  /** `<StackId the custom resource was created with>-`, the prefix of every rule it wrote. */
  idPrefix: string;
  rules: Partial<Record<BucketNotificationRuleList, BucketNotificationRule[]>>;
}

export type PreDeleteJournalEntry = PreDeletedPolicy | ReleasedBucketNotificationRules;

export function isReleasedBucketNotificationRules(
  e: PreDeleteJournalEntry
): e is ReleasedBucketNotificationRules {
  return e.kind === 'bucket-notification';
}

export type PreDeleteJournal = PreDeleteJournalEntry[];

/**
 * Falls back to the recorded document only on a denied read; with neither, THROWS so nothing is
 * deleted that cannot be put back.
 */
export async function captureInlinePolicyDocument(
  client: IAMClient,
  kind: 'role' | 'user' | 'group',
  principal: string,
  policyName: string,
  recordedDocument: unknown
): Promise<string | undefined> {
  const iam = await import('@aws-sdk/client-iam');
  try {
    const out =
      kind === 'role'
        ? await client.send(
            new iam.GetRolePolicyCommand({ RoleName: principal, PolicyName: policyName })
          )
        : kind === 'user'
          ? await client.send(
              new iam.GetUserPolicyCommand({ UserName: principal, PolicyName: policyName })
            )
          : await client.send(
              new iam.GetGroupPolicyCommand({ GroupName: principal, PolicyName: policyName })
            );
    if (typeof out.PolicyDocument === 'string' && out.PolicyDocument.length > 0) {
      return decodeURIComponent(out.PolicyDocument);
    }
  } catch (err) {
    if (err instanceof iam.NoSuchEntityException) return undefined;
    const denied = err instanceof Error && /AccessDenied/.test(err.name);
    const recorded = denied ? usableRecordedDocument(recordedDocument) : undefined;
    if (recorded !== undefined) return recorded;
    throw new Error(
      `${describeAwsFailure(err).summary} (reading the inline policy's document, so cdkd can ` +
        'put it back if the export fails, and could not use the copy cdkd state records, so it ' +
        'was not removed)',
      { cause: err instanceof Error ? err : undefined }
    );
  }
  const recorded = usableRecordedDocument(recordedDocument);
  if (recorded !== undefined) return recorded;
  throw new Error(
    "IAM answered the inline policy's read without a document, so cdkd could not put it back " +
      'if the export fails, and cdkd state holds no usable copy'
  );
}

export function usableRecordedDocument(recorded: unknown): string | undefined {
  if (recorded === undefined || recorded === null) return undefined;
  if (typeof recorded !== 'string' && (typeof recorded !== 'object' || Array.isArray(recorded))) {
    return undefined;
  }
  if (mentionsMask(recorded) || valueMentionsDynamicReference(recorded)) return undefined;
  return typeof recorded === 'string' ? recorded : JSON.stringify(recorded);
}

export function resourcePolicyTargetRegion(
  kind: 'queue' | 'topic',
  target: string
): string | undefined {
  if (kind === 'topic') {
    const region = target.split(':')[3];
    return region !== undefined && region.length > 0 ? region : undefined;
  }
  return /^https?:\/\/(?:sqs\.)?([a-z]+(?:-[a-z]+)+-\d+)\./.exec(target)?.[1];
}

function isGoneError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /QueueDoesNotExist|NonExistentQueue|NotFound/.test(err.name);
}

export async function captureResourcePolicyDocument(
  kind: 'queue' | 'topic',
  target: string,
  recordedDocument: unknown
): Promise<string | undefined> {
  const region = resourcePolicyTargetRegion(kind, target);
  let live: string | undefined;
  try {
    if (kind === 'queue') {
      const sqs = await import('@aws-sdk/client-sqs');
      const client = new sqs.SQSClient({ ...ambientClientDefaults(), ...(region && { region }) });
      const out = await client.send(
        new sqs.GetQueueAttributesCommand({ QueueUrl: target, AttributeNames: ['Policy'] })
      );
      live = out.Attributes?.['Policy'];
    } else {
      const sns = await import('@aws-sdk/client-sns');
      const client = new sns.SNSClient({ ...ambientClientDefaults(), ...(region && { region }) });
      const out = await client.send(new sns.GetTopicAttributesCommand({ TopicArn: target }));
      live = out.Attributes?.['Policy'];
    }
  } catch (err) {
    if (isGoneError(err)) return undefined;
    const denied = err instanceof Error && /AccessDenied|AuthorizationError/.test(err.name);
    const recorded = denied ? usableRecordedDocument(recordedDocument) : undefined;
    if (recorded !== undefined) return recorded;
    throw new Error(
      `${describeAwsFailure(err).summary} (reading the policy of the ${kind}, so cdkd can put it ` +
        'back if the export fails, and could not use the copy cdkd state records)',
      { cause: err instanceof Error ? err : undefined }
    );
  }
  return typeof live === 'string' && live.length > 0 ? live : undefined;
}

async function putBackResourcePolicy(entry: PreDeletedResourcePolicy): Promise<void> {
  const region = resourcePolicyTargetRegion(entry.kind, entry.target);
  if (entry.kind === 'queue') {
    const sqs = await import('@aws-sdk/client-sqs');
    const client = new sqs.SQSClient({ ...ambientClientDefaults(), ...(region && { region }) });
    await client.send(
      new sqs.SetQueueAttributesCommand({
        QueueUrl: entry.target,
        Attributes: { Policy: entry.document },
      })
    );
    return;
  }
  const sns = await import('@aws-sdk/client-sns');
  const client = new sns.SNSClient({ ...ambientClientDefaults(), ...(region && { region }) });
  await client.send(
    new sns.SetTopicAttributesCommand({
      TopicArn: entry.target,
      AttributeName: 'Policy',
      AttributeValue: entry.document,
    })
  );
}

export interface RestoreOutcome {
  restored: PreDeletedPolicy[];
  failed: Array<{ entry: PreDeletedPolicy; reason: string }>;
}

export async function restorePreDeletedPolicies(
  entries: readonly PreDeleteJournalEntry[],
  injectedClient?: IAMClient
): Promise<RestoreOutcome> {
  const outcome: RestoreOutcome = { restored: [], failed: [] };
  const journal = entries.filter(
    (e): e is PreDeletedPolicy => !isReleasedBucketNotificationRules(e)
  );
  if (journal.length === 0) return outcome;
  const iam = await import('@aws-sdk/client-iam');
  let client: IAMClient | undefined = injectedClient;
  for (const entry of journal) {
    try {
      if (isPreDeletedResourcePolicy(entry)) {
        await putBackResourcePolicy(entry);
        outcome.restored.push(entry);
        continue;
      }
      client ??= new iam.IAMClient({ ...ambientClientDefaults() });
      const input = { PolicyName: entry.policyName, PolicyDocument: entry.document };
      if (entry.kind === 'role') {
        await client.send(new iam.PutRolePolicyCommand({ ...input, RoleName: entry.principal }));
      } else if (entry.kind === 'user') {
        await client.send(new iam.PutUserPolicyCommand({ ...input, UserName: entry.principal }));
      } else {
        await client.send(new iam.PutGroupPolicyCommand({ ...input, GroupName: entry.principal }));
      }
      outcome.restored.push(entry);
    } catch (err) {
      const failure = describeAwsFailure(err);
      if (failure.redacted)
        getLogger().debug(safeMsg`Put-back of a pre-deleted policy failed: ${failure.detail}`);
      outcome.failed.push({ entry, reason: failure.summary });
    }
  }
  return outcome;
}

export const STACK_SETTLE_MAX_WAIT_MS = 30 * 60 * 1000;
const STACK_SETTLE_POLL_MS = 10 * 1000;

/**
 * A failed UPDATE's rollback DELETES same-named policies, so restore only after settling;
 * `undefined` means do not restore.
 */
export async function waitForStackToSettle(
  cfnClient: AwsClients['cloudFormation'],
  stackName: string,
  opts: {
    maxWaitMs?: number;
    pollMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {}
): Promise<string | undefined> {
  const maxWaitMs = opts.maxWaitMs ?? STACK_SETTLE_MAX_WAIT_MS;
  const pollMs = opts.pollMs ?? STACK_SETTLE_POLL_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const deadline = now() + maxWaitMs;
  for (;;) {
    let status: string | undefined;
    try {
      const out = await cfnClient.send(new DescribeStacksCommand({ StackName: stackName }));
      status = out.Stacks?.[0]?.StackStatus;
    } catch {
      status = undefined;
    }
    // UPDATE_FAILED is not settled: CloudFormation has yet to start the rollback.
    if (status !== undefined && !status.endsWith('_IN_PROGRESS') && status !== 'UPDATE_FAILED') {
      return status;
    }
    if (now() >= deadline) return undefined;
    await sleep(pollMs);
  }
}
