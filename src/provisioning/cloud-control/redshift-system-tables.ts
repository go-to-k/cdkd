import { deadlineSleep, throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import type { Namespace, UpdateNamespaceRequest } from '@aws-sdk/client-redshift-serverless';
import type { ResourceUpdateResult, UpdateContext } from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { displaySafe } from '../../utils/display-safe.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { getLogger } from '../../utils/logger.js';
import { InterruptedWaitError } from '../interrupt-watch.js';
import { isDeepStrictEqual } from 'node:util';
import { isPlainObject } from '../cc-patch-model.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import { onlySecretReferencesDiffer } from '../secret-reference-immutable.js';
import { mayBeHeld } from '../cc-unread-previous.js';
import { maskCallerIdentity } from './caller-identity.js';
import { waitUnlessInterrupted } from './handler-settle.js';
import { waitReads } from '../status-read-again.js';

const NAMESPACE_TYPE = 'AWS::RedshiftServerless::Namespace';
const PROPERTY = 'SystemTableIntegration';
const POLL_MS = 2000;
const POLLS = 90;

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
  return mayBeHeld(PROPERTY, previous, context);
}

interface Target {
  logicalId: string;
  physicalId: string;
}

interface PublishingCall extends Target {
  context: UpdateContext | undefined;
  region: () => Promise<string | undefined>;
  request: Omit<UpdateNamespaceRequest, 'namespaceName' | 'logDestinationType'>;
  settled: (namespace: Namespace) => boolean;
  /** What the call does, for the messages: "stopping the publishing". */
  doing: string;
}

async function updatePublishing(call: PublishingCall): Promise<void> {
  const { logicalId, physicalId, context, doing } = call;
  const failure = (message: string, cause?: unknown): ProvisioningError =>
    new ProvisioningError(
      `${logicalId}: ${doing} (${PROPERTY}) ${message}`,
      NAMESPACE_TYPE,
      logicalId,
      physicalId,
      cause instanceof Error ? cause : undefined
    );
  const region = canonicalizeRegion((await call.region())?.trim());
  if (!region) {
    throw failure(
      'failed: cdkd found no region for the Redshift Serverless call. Set the stack region and retry.'
    );
  }
  const { RedshiftServerlessClient, GetNamespaceCommand, UpdateNamespaceCommand } =
    await import('@aws-sdk/client-redshift-serverless');
  const client = new RedshiftServerlessClient({ ...ambientClientDefaults(), region });
  let step = 'failed';
  try {
    throwIfDeadlineExpired();
    context?.markUnsettled?.(PROPERTY);
    await client.send(
      new UpdateNamespaceCommand({
        namespaceName: physicalId,
        logDestinationType: 's3table',
        ...call.request,
      })
    );
    step = 'was accepted, but reading the result failed';
    const waiting = `the wait for ${doing} of ${logicalId}`;
    const reads = waitReads(getLogger(), `Namespace ${logicalId}`, 'ends-on-interrupt');
    for (let poll = 0; ; poll++) {
      const namespace = (
        await reads.next(() => client.send(new GetNamespaceCommand({ namespaceName: physicalId })))
      )?.namespace;
      if (namespace?.status === 'AVAILABLE' && call.settled(namespace)) return;
      if (poll === POLLS) {
        throw markNonRetryable(
          failure(
            `was not confirmed by AWS${reads.note()}. Check the namespace and retry the deploy.`
          )
        );
      }
      if (!(await waitUnlessInterrupted(deadlineSleep, POLL_MS, waiting))) {
        throw new InterruptedWaitError(waiting);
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
      `${step}: ${detail}. Allow redshift-serverless:UpdateNamespace and redshift-serverless:GetNamespace if it was denied, then retry.`,
      error
    );
    // The caller's own permission: its wording would otherwise retry as IAM propagation.
    throw /^AccessDenied/.test((error as { name?: string }).name ?? '')
      ? markNonRetryable(wrapped)
      : wrapped;
  } finally {
    client.destroy();
  }
}

/**
 * Cloud Control never reads `KmsKeyId` back, so its handler takes an unchanged one for a new key,
 * which AWS refuses once the tables exist, and without it creates an added table under SSE-S3. So
 * the key leaves both sides, and Redshift Serverless creates the added tables with it first.
 */
export async function settleSystemTableKey(
  target: Target & { resourceType: string },
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  context: UpdateContext | undefined,
  region: () => Promise<string | undefined>,
  warn: (message: string) => void
): Promise<void> {
  if (target.resourceType !== NAMESPACE_TYPE) return;
  const [next, before] = [desired[PROPERTY], previous[PROPERTY]];
  if (!isPlainObject(next) || !isPlainObject(before)) return;
  const key = next['KmsKeyId'];
  // Only a live read holds the read-only member, and a live read never holds the key.
  const recorded =
    declared(before['KmsKeyId']) || !Object.hasOwn(before, 'S3TableNamespace')
      ? before
      : context?.unsettledRecordedValues?.[PROPERTY];
  const known = isPlainObject(recorded) && context?.previousIsAttempted === undefined;
  const held = isPlainObject(recorded) ? recorded['KmsKeyId'] : undefined;
  const reference = known && onlySecretReferencesDiffer(key, held, context?.maskSecrets);
  // A reference proves only that the key comes from a secret, not that its value stayed.
  const same =
    known && (held === key || (reference && context?.changedProperties?.has(PROPERTY) === false));

  const unconfirmed =
    `${target.logicalId}: cdkd could not confirm the key of the system tables already published. ` +
    `They keep the encryption they were created with, whatever ${PROPERTY} KmsKeyId the template ` +
    `declares. Check them with "aws s3tables get-table-encryption".`;

  if (!declared(key)) {
    if (!declared(held)) {
      // A failed update may have turned the publishing on with a key no record holds.
      if (recorded === undefined && context?.unsettledProperties?.has(PROPERTY) === true) {
        warn(unconfirmed);
      }
      return;
    }
    const message =
      `${target.logicalId}: ${PROPERTY} KmsKeyId cannot be removed after the S3 tables exist. ` +
      `Put it back. To stop using the key, remove ${PROPERTY}, delete the tables in S3 Tables, ` +
      `then add ${PROPERTY} without it.`;
    if (known && context?.replayingState !== true) {
      throw markNonRetryable(
        new ProvisioningError(message, NAMESPACE_TYPE, target.logicalId, target.physicalId)
      );
    }
    warn(message);
  } else if (!same && known && !reference) {
    // AWS refuses the changed key and says how to change it.
    return;
  } else if (!same && held !== key) {
    warn(unconfirmed);
  }
  const { KmsKeyId: _next, ...nextRest } = next;
  const { KmsKeyId: _before, ...beforeRest } = before;
  desired[PROPERTY] = nextRest;
  previous[PROPERTY] = beforeRest;

  const scope = (block: Record<string, unknown>): unknown => block['Granularity'] ?? 'namespace';
  const tables = next['SystemTables'];
  // AWS takes an empty list for every table; Cloud Control refuses it.
  if (
    !declared(key) ||
    !Array.isArray(tables) ||
    tables.length === 0 ||
    (isDeepStrictEqual(tables, before['SystemTables']) && scope(next) === scope(before))
  ) {
    return;
  }
  const names = tables.map((table) => String(table).toLowerCase());
  await updatePublishing({
    ...target,
    context,
    region,
    request: {
      s3TableAction: 'Enable',
      s3TableNames: tables as string[],
      s3TableGranularity: scope(next) as 'namespace' | 'account',
      s3TableKmsKeyId: key as string,
    },
    // Cloud Control creates a table not yet published here without the key.
    settled: ({ s3TablePublishStatus: status }) =>
      status !== undefined &&
      status.s3TableGranularity === scope(next) &&
      (status.enabledAll === true ||
        (!names.includes('all') && names.every((name) => status.s3Tables?.includes(name)))),
    doing: 'publishing the system tables with KmsKeyId',
  });
}

/**
 * Cloud Control refuses to remove `SystemTableIntegration`, which holds the read-only S3 Tables
 * namespace, so Redshift Serverless is told to stop publishing, as CloudFormation does.
 */
export async function stopSystemTablePublishing(
  input: Omit<PublishingCall, 'request' | 'settled' | 'doing'> & {
    result: ResourceUpdateResult;
    debug: (message: string) => void;
  }
): Promise<ResourceUpdateResult> {
  // The Cloud Control part already applied, so a failure here leaves its keys changed too.
  for (const key of new Set([...(input.result.sentTopLevelKeys ?? []), PROPERTY])) {
    input.context?.markUnsettled?.(key);
  }
  await updatePublishing({
    ...input,
    // Naming no table stops them all; Redshift accepts it on a namespace that publishes none.
    request: { s3TableAction: 'Disable' },
    settled: ({ s3TablePublishStatus: status }) =>
      !status?.s3Tables?.length && status?.enabledAll !== true,
    doing: 'stopping the publishing',
  });
  input.debug(`${input.logicalId}: stopped publishing the system tables`);
  const { sentNothing: _sent, ...applied } = input.result;
  return applied;
}
