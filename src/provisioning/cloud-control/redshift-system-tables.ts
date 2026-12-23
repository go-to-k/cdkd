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
    for (let poll = 0; ; poll++) {
      const { namespace } = await client.send(
        new GetNamespaceCommand({ namespaceName: physicalId })
      );
      if (namespace?.status === 'AVAILABLE' && !namespace.s3TablePublishStatus?.s3Tables?.length) {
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
      `stopping the publishing failed: ${detail}. Allow redshift-serverless:UpdateNamespace and redshift-serverless:GetNamespace if it was denied, then retry.`,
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
