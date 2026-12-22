import { DeleteVolumeCommand, DescribeVolumesCommand, type EC2Client } from '@aws-sdk/client-ec2';
import { ProvisioningError } from '../utils/error-handler.js';
import { markWaitAbandoned } from './wait-abandoned.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';

type DebugLogger = { debug(message: string): void };

/**
 * Bypasses Cloud Control delete, whose handler may snapshot and hang; every abandoned wait must be
 * marked (wait-abandoned.ts) so state is kept.
 */
export async function deleteEc2VolumeDirect(
  client: EC2Client,
  volumeId: string,
  logicalId: string,
  opts: {
    logger: DebugLogger;
    sleep: (ms: number) => Promise<void>;
    maxWaitMs: number;
    transientGraceMs: number;
    isTransientFailure: (error: unknown) => boolean;
    now?: () => number;
  }
): Promise<void> {
  const now = opts.now ?? Date.now;
  try {
    await client.send(new DeleteVolumeCommand({ VolumeId: volumeId }));
    opts.logger.debug(`DeleteVolume accepted for ${logicalId} (${volumeId})`);
  } catch (error) {
    if (errorName(error) !== 'IncorrectState') throw error;
    let state: string | undefined;
    try {
      state = await readVolumeState(client, volumeId);
    } catch (describeError) {
      throw withCause(error, describeError);
    }
    if (!(state === undefined || state === 'deleted' || state === 'deleting')) throw error;
    opts.logger.debug(
      `${logicalId} (${volumeId}) is already ${state ?? 'gone'}; waiting for it to go`
    );
  }

  const abandoned = (reason: string, cause?: unknown) =>
    markWaitAbandoned(
      new ProvisioningError(
        `DELETE of ${logicalId} (${volumeId}) was accepted by EC2, but ${reason}. ` +
          `The state record is kept; re-run the command once the volume is gone.`,
        'AWS::EC2::Volume',
        logicalId,
        volumeId,
        cause instanceof Error ? cause : undefined
      )
    );

  const deadline = now() + opts.maxWaitMs;
  let interval = 2_000;
  let outageStartedAt: number | undefined;
  for (;;) {
    let state: string | undefined;
    let polled = false;
    try {
      state = await readVolumeState(client, volumeId);
      polled = true;
      outageStartedAt = undefined;
    } catch (pollError) {
      if (!opts.isTransientFailure(pollError)) {
        throw abandoned(
          `cdkd could not read the volume's state: ${describeAwsFailure(pollError).summary}`,
          pollError
        );
      }
      outageStartedAt ??= now();
      const outageMs = now() - outageStartedAt;
      if (outageMs >= opts.transientGraceMs) {
        throw abandoned(
          `cdkd could not read the volume's state for ${Math.round(outageMs / 1000)}s: ` +
            describeAwsFailure(pollError).summary,
          pollError
        );
      }
      opts.logger.debug(
        `Could not read ${logicalId} (${volumeId}) while waiting for its delete; ` +
          `re-polling: ${describeAwsFailure(pollError).detail}`
      );
    }
    if (polled && (state === undefined || state === 'deleted')) return;
    if (now() >= deadline) {
      throw abandoned(
        polled
          ? `the volume was still '${state}' after ${Math.round(opts.maxWaitMs / 1000)}s`
          : `cdkd could not read the volume's state before the ${Math.round(opts.maxWaitMs / 1000)}s wait ran out`
      );
    }
    if (polled) {
      opts.logger.debug(`Waiting for ${logicalId} (${volumeId}) to be deleted (state: ${state})`);
    }
    await opts.sleep(interval);
    interval = Math.min(Math.ceil(interval * 1.5), 10_000);
  }
}

/**
 * Rethrow the original error (classifiers must see the DeleteVolume failure); the describe failure
 * only rides as cause.
 */
function withCause(original: unknown, cause: unknown): unknown {
  if (
    typeof original === 'object' &&
    original !== null &&
    Object.isExtensible(original) &&
    (original as { cause?: unknown }).cause === undefined
  ) {
    Object.defineProperty(original, 'cause', {
      value: cause,
      configurable: true,
      writable: true,
      enumerable: false,
    });
  }
  return original;
}

async function readVolumeState(client: EC2Client, volumeId: string): Promise<string | undefined> {
  try {
    const described = await client.send(new DescribeVolumesCommand({ VolumeIds: [volumeId] }));
    const volume = described.Volumes?.[0];
    return volume === undefined ? undefined : (volume.State ?? 'unknown');
  } catch (error) {
    if (errorName(error) === 'InvalidVolume.NotFound') return undefined;
    throw error;
  }
}

function errorName(error: unknown): string {
  if (typeof error !== 'object' || error === null) return '';
  const name = (error as { name?: unknown }).name;
  return typeof name === 'string' ? name : '';
}
