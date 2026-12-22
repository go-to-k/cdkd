import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import type { LogsLogGroupProvider } from '../logs-loggroup-provider.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import {
  AmbiguousCreateLatch,
  CREATION_DATE_SKEW_MARGIN_MS,
  isInsideWindow,
  type AmbiguousCreateWindow,
  withoutServerErrorRetries,
} from '../ambiguous-create.js';
import { hasReplayMayCollide } from '../../../deployment/retryable-errors.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';

export const createLogGroupLatch = new AmbiguousCreateLatch('CreateLogGroup');

export function resetCreateLogGroupLatchForTests(): void {
  createLogGroupLatch.resetForTests();
}

const createClients = new WeakMap<object, Promise<CloudWatchLogsClient>>();

/**
 * SDK retries stay on except for a 5xx, so a 5xx whose create completed reaches the engine's retry
 * and createLogGroupLatch, not a replay inside one send.
 */
export function logGroupCreateClient(shared: CloudWatchLogsClient): Promise<CloudWatchLogsClient> {
  if (!(shared instanceof CloudWatchLogsClient)) return Promise.resolve(shared);
  let client = createClients.get(shared);
  if (client === undefined) {
    client = shared.config.region().then(
      (region) =>
        withoutServerErrorRetries(new CloudWatchLogsClient({ ...ambientClientDefaults(), region })),
      (error: unknown) => {
        createClients.delete(shared);
        throw error;
      }
    );
    createClients.set(shared, client);
  }
  return client;
}

export async function ownReplayedGroup(
  this: LogsLogGroupProvider,
  logGroupName: string,
  createError: unknown,
  carried: AmbiguousCreateWindow | undefined,
  attemptStartMs: number,
  shownName: string
): Promise<boolean> {
  const replayedInSend = hasReplayMayCollide(createError);
  if (carried === undefined && !replayedInSend) return false;
  const window: AmbiguousCreateWindow = {
    floorMs: Math.min(
      carried?.floorMs ?? Number.POSITIVE_INFINITY,
      replayedInSend ? attemptStartMs - CREATION_DATE_SKEW_MARGIN_MS : Number.POSITIVE_INFINITY
    ),
    ceilingMs:
      replayedInSend || carried === undefined
        ? Date.now() + CREATION_DATE_SKEW_MARGIN_MS
        : carried.ceilingMs,
  };
  let createdAt: number | undefined;
  try {
    createdAt = await this.holderCreatedAt('AWS::Logs::LogGroup', logGroupName);
  } catch (readError) {
    this.logger.debug(
      safeMsg`Could not read when log group ${shownName} was created (${describeAwsFailure(readError).summary}); refusing it`
    );
    return false;
  }
  return isInsideWindow(createdAt === undefined ? undefined : new Date(createdAt), window);
}
