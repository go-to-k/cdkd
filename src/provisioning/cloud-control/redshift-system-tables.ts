/**
 * Cloud Control refuses to remove a namespace's `SystemTableIntegration`, which holds the read-only
 * S3 Tables namespace, so Redshift Serverless is told to stop publishing, as CloudFormation does.
 */
import { deadlineSleep, throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import type { ResourceUpdateResult, UpdateContext } from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { displaySafe } from '../../utils/display-safe.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { InterruptedWaitError } from '../interrupt-watch.js';
import { isPlainObject } from '../cc-patch-model.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import { maskCallerIdentity } from './caller-identity.js';
import { waitUnlessInterrupted } from './handler-settle.js';

const NAMESPACE_TYPE = 'AWS::RedshiftServerless::Namespace';
const PROPERTY = 'SystemTableIntegration';
const POLL_MS = 2000;
const POLLS = 90;
const WAITING = 'the wait for the namespace to stop publishing its system tables';

function declared(value: unknown): boolean {
  return value !== undefined && value !== null;
}

export function removesSystemTableIntegration(
  resourceType: string,
  previous: Readonly<Record<string, unknown>>,
  desired: Readonly<Record<string, unknown>>,
  context: UpdateContext | undefined
): boolean {
  if (resourceType !== NAMESPACE_TYPE || declared(desired[PROPERTY])) return false;
  return declared(previous[PROPERTY]) || context?.unsettledProperties?.has(PROPERTY) === true;
}

/**
 * Cloud Control never reads `KmsKeyId` back, so Redshift takes an unchanged one for a new key and
 * refuses the update once the tables exist. A changed one is still sent, for that refusal; a removed
 * one would be lost without a word, so it is refused here.
 */
export function dropUnchangedSystemTableKey(
  target: { logicalId: string; physicalId: string; resourceType: string },
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  context: Pick<UpdateContext, 'unsettledRecordedValues' | 'previousIsAttempted'> | undefined
): void {
  if (target.resourceType !== NAMESPACE_TYPE) return;
  const [next, before] = [desired[PROPERTY], previous[PROPERTY]];
  if (!isPlainObject(next) || !isPlainObject(before)) return;
  // Only a live read holds the read-only member, and a live read never holds the key.
  const recorded = Object.hasOwn(before, 'S3TableNamespace')
    ? context?.unsettledRecordedValues?.[PROPERTY]
    : before;
  // AWS refused a key a failed update tried to change, so it still holds the one restored here.
  if (isPlainObject(recorded) && context?.previousIsAttempted === undefined) {
    if (declared(recorded['KmsKeyId']) && !declared(next['KmsKeyId'])) {
      throw markNonRetryable(
        new ProvisioningError(
          `${target.logicalId}: ${PROPERTY} KmsKeyId cannot be removed after the S3 tables exist. ` +
            `Put it back. To stop using the key, remove ${PROPERTY}, delete the tables in S3 Tables, ` +
            `then add ${PROPERTY} without it.`,
          NAMESPACE_TYPE,
          target.logicalId,
          target.physicalId
        )
      );
    }
    if (recorded['KmsKeyId'] !== next['KmsKeyId']) return;
  }
  const { KmsKeyId: _next, ...nextRest } = next;
  const { KmsKeyId: _before, ...beforeRest } = before;
  desired[PROPERTY] = nextRest;
  previous[PROPERTY] = beforeRest;
}

export async function stopSystemTablePublishing(input: {
  logicalId: string;
  physicalId: string;
  context: UpdateContext | undefined;
  result: ResourceUpdateResult;
  region: () => Promise<string | undefined>;
  debug: (message: string) => void;
}): Promise<ResourceUpdateResult> {
  const { logicalId, physicalId, context, result } = input;
  // The Cloud Control part already applied, so a failure here leaves its keys changed too.
  for (const key of new Set([...(result.sentTopLevelKeys ?? []), PROPERTY])) {
    context?.markUnsettled?.(key);
  }
  const failure = (message: string, cause?: unknown): ProvisioningError =>
    new ProvisioningError(
      `${logicalId}: ${PROPERTY} was removed, but ${message}`,
      NAMESPACE_TYPE,
      logicalId,
      physicalId,
      cause instanceof Error ? cause : undefined
    );
  const region = canonicalizeRegion((await input.region())?.trim());
  if (!region) {
    throw failure(
      'cdkd found no region for the Redshift Serverless call. Set the stack region and retry.'
    );
  }
  const { RedshiftServerlessClient, GetNamespaceCommand, UpdateNamespaceCommand } =
    await import('@aws-sdk/client-redshift-serverless');
  const client = new RedshiftServerlessClient({ ...ambientClientDefaults(), region });
  let step = 'stopping the publishing';
  try {
    throwIfDeadlineExpired();
    // Naming no table stops them all; Redshift accepts it on a namespace that publishes none.
    await client.send(
      new UpdateNamespaceCommand({
        namespaceName: physicalId,
        logDestinationType: 's3table',
        s3TableAction: 'Disable',
      })
    );
    step = 'reading whether the publishing stopped';
    for (let poll = 0; ; poll++) {
      const { namespace } = await client.send(
        new GetNamespaceCommand({ namespaceName: physicalId })
      );
      const publishing = namespace?.s3TablePublishStatus;
      if (
        namespace?.status === 'AVAILABLE' &&
        !publishing?.s3Tables?.length &&
        publishing?.enabledAll !== true
      ) {
        break;
      }
      if (poll === POLLS) {
        throw markNonRetryable(
          failure(
            'Redshift Serverless did not confirm it. Check the namespace and retry the deploy.'
          )
        );
      }
      if (!(await waitUnlessInterrupted(deadlineSleep, POLL_MS, WAITING))) {
        throw new InterruptedWaitError(WAITING);
      }
      throwIfDeadlineExpired();
    }
  } catch (error) {
    // Only what AWS answered: cdkd's own errors keep their class.
    if ((error as { $metadata?: unknown } | undefined)?.$metadata === undefined) throw error;
    const detail = maskerOrIdentity(context?.maskSecrets)(
      maskCallerIdentity(displaySafe(describeAwsFailure(error).detail))
    );
    const wrapped = failure(
      `${step} failed: ${detail}. Allow redshift-serverless:UpdateNamespace and redshift-serverless:GetNamespace if it was denied, then retry.`,
      error
    );
    // The caller's own permission: its wording would otherwise retry as IAM propagation.
    throw /^AccessDenied/.test((error as { name?: string }).name ?? '')
      ? markNonRetryable(wrapped)
      : wrapped;
  } finally {
    client.destroy();
  }
  input.debug(`${logicalId}: stopped publishing the system tables`);
  const { sentNothing: _sent, ...applied } = result;
  return applied;
}
