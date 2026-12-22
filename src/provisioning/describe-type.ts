import {
  DescribeTypeCommand,
  type DescribeTypeCommandOutput,
} from '@aws-sdk/client-cloudformation';
import { withRetry } from '../deployment/retry.js';
import { isThrottlingError } from '../deployment/retryable-errors.js';
import { getAwsClients, type AwsClients } from '../utils/aws-clients.js';
import {
  createConcurrencyLimiter,
  type ScheduledTask,
  type TaskUrgency,
} from '../utils/concurrency-limiter.js';
import { getLogger } from '../utils/logger.js';
import { awsEndpointOverrideActive } from '../utils/aws-client-defaults.js';
import { displaySafe, safeMsg } from '../utils/display-safe.js';
import { verboseAwareText } from '../utils/aws-failure-text.js';

export const describeTypeRetryDelays: { sleep?: (ms: number) => Promise<void> } = {};

const MAX_THROTTLE_RETRIES = 4;

/**
 * DescribeType is rate-limited, so no cap prevents throttling; the cap lets awaited lookups go
 * ahead of queued prefetches.
 */
export const DESCRIBE_TYPE_MAX_IN_FLIGHT = 20;

/**
 * One shared limiter (throttle is per account); a slot stays held across throttle retries on
 * purpose.
 */
const describeTypeLimiter = createConcurrencyLimiter(DESCRIBE_TYPE_MAX_IN_FLIGHT);

export function describeTypeQueueDepth(): { active: number; pending: number } {
  return { active: describeTypeLimiter.activeCount, pending: describeTypeLimiter.pendingCount };
}

export function describeTypeWithThrottleRetry(
  resourceType: string,
  client?: AwsClients['cloudFormation']
): Promise<DescribeTypeCommandOutput> {
  return scheduleDescribeType(resourceType, { ...(client && { client }) }).promise;
}

/**
 * A call a command awaits must sleep on a REF'd timer (else Node exits 0 mid-command); unawaited
 * background calls must not hold the process open.
 */
export function scheduleDescribeType(
  resourceType: string,
  options: { client?: AwsClients['cloudFormation']; background?: boolean } = {}
): ScheduledTask<DescribeTypeCommandOutput> {
  const { client, background } = options;
  // Resolve the client in the caller's scope: a queued task runs in another task's
  // AsyncLocalStorage. A build failure rejects the task, never throws here.
  let cfn: AwsClients['cloudFormation'] | undefined;
  let clientError: unknown;
  const emulator = awsEndpointOverrideActive();
  try {
    cfn = client ?? getAwsClients().cloudFormation;
  } catch (error) {
    clientError = error;
  }
  return describeTypeLimiter.schedule(
    (signal, urgency) =>
      withRetry(
        () => {
          if (cfn === undefined) throw clientError;
          const command = new DescribeTypeCommand({ Type: 'RESOURCE', TypeName: resourceType });
          return urgency.urgent ? cfn.send(command) : cfn.send(command, { abortSignal: signal });
        },
        resourceType,
        {
          maxRetries: MAX_THROTTLE_RETRIES,
          isRetryable: (_message, error) => !signal.aborted && isThrottlingError(error),
          logger: getLogger().child('DescribeType'),
          sleep:
            describeTypeRetryDelays.sleep ?? ((ms: number) => backoffSleep(ms, signal, urgency)),
        }
      ).then((response) => {
        if (isAwsEmulatorStubSchema(response.Schema, emulator)) {
          throw new AwsEmulatorStubSchemaError(resourceType);
        }
        return response;
      }),
    { background: background === true }
  );
}

function backoffSleep(ms: number, signal: AbortSignal, urgency: TaskUrgency): Promise<void> {
  if (urgency.urgent) return new Promise((resolve) => setTimeout(resolve, ms));
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('DescribeType prefetch cancelled'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      stopFollowingPromotion();
      resolve();
    }, ms);
    timer.unref?.();
    const stopFollowingPromotion = urgency.onAwaited(() => timer.ref?.());
    const onAbort = (): void => {
      clearTimeout(timer);
      stopFollowingPromotion();
      reject(new Error('DescribeType prefetch cancelled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function hasNoRegistrySchema(resourceType: string): boolean {
  return (
    resourceType === 'AWS::CDK::Metadata' ||
    resourceType === 'AWS::CloudFormation::CustomResource' ||
    resourceType === 'AWS::Route53::RecordSetGroup' ||
    resourceType.startsWith('Custom::')
  );
}

let emulatorRegistryMissReported = false;

export function isAwsEmulatorRegistryMiss(error: unknown): boolean {
  return (
    error instanceof AwsEmulatorStubSchemaError ||
    (awsEndpointOverrideActive() &&
      (error as { name?: unknown } | null | undefined)?.name === 'TypeNotFoundException')
  );
}

/**
 * AWS Emulator returns stub schemas lacking createOnly etc.; absent additionalProperties marks a
 * stub, as published schemas always carry it.
 */
export function isAwsEmulatorStubSchema(
  schema: string | undefined,
  emulator: boolean = awsEndpointOverrideActive()
): boolean {
  if (schema === undefined || !emulator) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(schema);
  } catch {
    return false;
  }
  return (
    typeof parsed === 'object' &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    !Object.hasOwn(parsed, 'additionalProperties')
  );
}

export class AwsEmulatorStubSchemaError extends Error {
  constructor(resourceType: string) {
    super(
      `AWS Emulator's CloudFormation registry answered a stub schema for ${displaySafe(resourceType, { asciiOnly: true })}`
    );
    this.name = 'AwsEmulatorStubSchemaError';
    Object.setPrototypeOf(this, AwsEmulatorStubSchemaError.prototype);
  }
}

export function reportAwsEmulatorRegistryMiss(resourceType: string, fallback: string): void {
  const logger = getLogger().child('DescribeType');
  logger.debug(
    safeMsg`--aws-emulator: the emulator's CloudFormation registry has no full schema for ${resourceType}; ${fallback}.`
  );
  if (emulatorRegistryMissReported) return;
  emulatorRegistryMissReported = true;
  const where = verboseAwareText(
    '(--verbose names each type).',
    '(each type is logged at debug level).'
  );
  logger.info(
    safeMsg`--aws-emulator: the emulator's CloudFormation registry lacks the schema of some resource types, so cdkd uses its offline fallbacks for them instead of the live schema ${where}`
  );
}

export function resetAwsEmulatorRegistryMissReportForTests(): void {
  emulatorRegistryMissReported = false;
}
