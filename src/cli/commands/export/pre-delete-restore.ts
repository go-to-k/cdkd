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

/**
 * One inline policy the export's pre-delete removed from one principal, with
 * the document it held just before (go-to-k/cdkd#7435). A failure after the
 * pre-delete puts each entry back, so the principals do not stay without the
 * permissions CloudFormation was to re-create.
 */
export interface PreDeletedInlinePolicy {
  logicalId: string;
  kind: 'role' | 'user' | 'group';
  principal: string;
  policyName: string;
  /** The policy document as IAM accepts it on a `Put*Policy` (JSON text). */
  document: string;
}

/**
 * The one policy of a queue or topic the pre-delete of an
 * `AWS::SQS::QueuePolicy` / `AWS::SNS::TopicPolicy` cleared, with the document
 * it held just before (go-to-k/cdkd#7437).
 */
export interface PreDeletedResourcePolicy {
  logicalId: string;
  kind: 'queue' | 'topic';
  /** The queue URL / topic ARN. */
  target: string;
  /** The `Policy` attribute as `SetQueueAttributes` / `SetTopicAttributes` take it. */
  document: string;
}

export type PreDeletedPolicy = PreDeletedInlinePolicy | PreDeletedResourcePolicy;

/** A journaled queue / topic policy, as opposed to an inline IAM policy. */
export function isPreDeletedResourcePolicy(
  e: PreDeleteJournalEntry
): e is PreDeletedResourcePolicy {
  return e.kind === 'queue' || e.kind === 'topic';
}

/** A journaled inline IAM policy. */
export function isPreDeletedInlinePolicy(e: PreDeleteJournalEntry): e is PreDeletedInlinePolicy {
  return e.kind === 'role' || e.kind === 'user' || e.kind === 'group';
}

/** One S3 notification rule as `GetBucketNotificationConfiguration` returns it. */
export interface BucketNotificationRule {
  Id?: string | undefined;
  [key: string]: unknown;
}

/** The three rule lists of a bucket's notification configuration. */
export const BUCKET_NOTIFICATION_RULE_LISTS = [
  'TopicConfigurations',
  'QueueConfigurations',
  'LambdaFunctionConfigurations',
] as const;
export type BucketNotificationRuleList = (typeof BUCKET_NOTIFICATION_RULE_LISTS)[number];

/**
 * The notification rules an unmanaged `Custom::S3BucketNotifications` wrote
 * on an imported bucket, taken off it right before phase 2 (go-to-k/cdkd#7491):
 * phase 2 CREATEs the custom resource under the CloudFormation stack's new
 * StackId, and the CDK handler's `Create` keeps every rule already on the
 * bucket, so the old ones would duplicate the new and S3 refuses the pair.
 */
export interface ReleasedBucketNotificationRules {
  logicalId: string;
  kind: 'bucket-notification';
  bucket: string;
  region: string;
  /** `<the StackId the custom resource was created with>-`: every rule it wrote starts with it. */
  idPrefix: string;
  /** The rules taken off, per list, as the bucket held them. */
  rules: Partial<Record<BucketNotificationRuleList, BucketNotificationRule[]>>;
}

export type PreDeleteJournalEntry = PreDeletedPolicy | ReleasedBucketNotificationRules;

/** A journaled bucket's notification rules, as opposed to a policy. */
export function isReleasedBucketNotificationRules(
  e: PreDeleteJournalEntry
): e is ReleasedBucketNotificationRules {
  return e.kind === 'bucket-notification';
}

/** What one export run's pre-delete removed, in removal order. */
export type PreDeleteJournal = PreDeleteJournalEntry[];

/**
 * The document `kind` `principal` holds as inline policy `policyName`, read
 * live just before the pre-delete removes it: what was there is what goes
 * back. `undefined` when the principal does not hold the policy (nothing is
 * removed, so nothing is put back).
 *
 * A DENIED read (a caller allowed to delete but not to read) falls back to the document cdkd state records, which is what cdkd
 * deployed, unless the record holds cdkd's redaction mask or a dynamic
 * reference: IAM would store either verbatim. With neither, it THROWS, before
 * the delete: the export must not remove what it could not put back.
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
    // IAM returns the document URL-encoded (RFC 3986).
    if (typeof out.PolicyDocument === 'string' && out.PolicyDocument.length > 0) {
      return decodeURIComponent(out.PolicyDocument);
    }
  } catch (err) {
    if (err instanceof iam.NoSuchEntityException) return undefined;
    // Only a DENIED read falls back: any other failure (a throttle past the
    // SDK's retries) may hide a live document narrower than the record.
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

/** The recorded document as `Put*Policy` text, or `undefined` when it cannot be sent as is. */
export function usableRecordedDocument(recorded: unknown): string | undefined {
  if (recorded === undefined || recorded === null) return undefined;
  if (typeof recorded !== 'string' && (typeof recorded !== 'object' || Array.isArray(recorded))) {
    return undefined;
  }
  // The mask anywhere (an embedded one included), or a `{{resolve:...}}`
  // reference only CloudFormation expands: IAM would store either as written.
  if (mentionsMask(recorded) || valueMentionsDynamicReference(recorded)) return undefined;
  return typeof recorded === 'string' ? recorded : JSON.stringify(recorded);
}

/** The region a queue URL (`sqs.<region>.amazonaws.com`, `<region>.queue.amazonaws.com`) or topic ARN names. */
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

/**
 * The `Policy` attribute `kind` `target` holds, read live before phase 2
 * overwrites it (go-to-k/cdkd#7437): what was there is what goes back after a
 * failed phase 2's rollback, which leaves the queue with no policy. `undefined`
 * when the queue or topic is gone, or a queue holds no policy.
 *
 * A DENIED read falls back to the document cdkd state records, unless it
 * holds cdkd's redaction mask or a dynamic reference; with neither it THROWS,
 * before phase 2, as {@link captureInlinePolicyDocument} does.
 */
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

/** Write `entry.document` back as the one policy of its queue or topic. */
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

/** The outcome of {@link restorePreDeletedPolicies}. */
export interface RestoreOutcome {
  restored: PreDeletedPolicy[];
  failed: Array<{ entry: PreDeletedPolicy; reason: string }>;
}

/**
 * Put every journaled policy back on its principal, queue or topic. Each `Put*Policy`
 * is independent: one failing does not stop the rest, and each failure is
 * returned by its error class (AWS's text can quote the caller's identity).
 */
export async function restorePreDeletedPolicies(
  entries: readonly PreDeleteJournalEntry[],
  injectedClient?: IAMClient
): Promise<RestoreOutcome> {
  const outcome: RestoreOutcome = { restored: [], failed: [] };
  // go-to-k/cdkd#7491: a bucket's notification rules go back through their own path.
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
      // AWS's own text can name the caller's identity: debug only.
      if (failure.redacted)
        getLogger().debug(safeMsg`Put-back of a pre-deleted policy failed: ${failure.detail}`);
      outcome.failed.push({ entry, reason: failure.summary });
    }
  }
  return outcome;
}

/** How long {@link waitForStackToSettle} waits by default: a rollback deleting a custom resource can take minutes. */
export const STACK_SETTLE_MAX_WAIT_MS = 30 * 60 * 1000;
const STACK_SETTLE_POLL_MS = 10 * 1000;

/**
 * Wait until CloudFormation is no longer working on the stack, and return its
 * status. A failed phase-2 UPDATE returns from its waiter at `UPDATE_FAILED`
 * or mid-rollback, and the rollback DELETES the policies CloudFormation had
 * created under the very names the restore writes, so putting them back
 * before the rollback ends would be undone by it. `undefined` when the stack
 * did not settle within `maxWaitMs`, or could not be read: the caller must
 * then not restore.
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
    // `UPDATE_FAILED` is where the waiter stops before CloudFormation starts
    // the rollback, so it is not settled either.
    if (status !== undefined && !status.endsWith('_IN_PROGRESS') && status !== 'UPDATE_FAILED') {
      return status;
    }
    if (now() >= deadline) return undefined;
    await sleep(pollMs);
  }
}
