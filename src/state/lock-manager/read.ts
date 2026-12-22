import type { LockManager } from '../lock-manager.js';
import { GetObjectCommand, NoSuchKey } from '@aws-sdk/client-s3';
import type { LockInfo } from '../../types/state.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { LockError } from '../../utils/error-handler.js';
import {
  describeJsonParseFailure,
  parseFailureDebugDetail,
  utf8ByteLength,
} from '../../utils/json-parse-failure.js';
import { safeSegment } from './shared.js';

export async function getLockRecord(
  this: LockManager,
  stackName: string,
  region: string | undefined
): Promise<{ info: LockInfo; etag: string | undefined; lastModified?: number } | null> {
  await this.ensureClientForBucket();

  const key = this.getLockKey(stackName, region);

  const shownStack = safeSegment(stackName);

  try {
    this.logger.debug(`Getting lock info for stack: ${shownStack}`);

    const response = await this.s3Client.send(
      new GetObjectCommand({
        Bucket: this.config.bucket,
        ...(await this.ownerParam()),
        Key: key,
      })
    );

    if (!response.Body) {
      throw new LockError(`Lock file for stack ${shownStack} has no body`);
    }

    const bodyString = await response.Body.transformToString();
    // A non-object body returns null, not an empty LockInfo, which would read as locked.
    let raw: unknown;
    try {
      raw = JSON.parse(bodyString);
    } catch (parseError) {
      // V8's SyntaxError quotes lock.json: keep it out of the message and cause; debug only.
      this.logger.debug(
        safeMsg`Lock file for stack ${shownStack} failed to parse: ${parseFailureDebugDetail(parseError)}`
      );
      throw new LockError(
        `Failed to get lock info for stack ${shownStack}: ` +
          `${describeJsonParseFailure(parseError, utf8ByteLength(bodyString))}`
      );
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      this.logger.debug(`Lock file for stack ${shownStack} is not an object; treating as absent`);
      return null;
    }
    const parsed = raw as LockInfo;
    // owner and operation are attacker-influenced: sanitize here, the one point every reader goes
    // through.
    const lockInfo: LockInfo = {
      ...parsed,
      owner: displaySafe(parsed.owner),
      ...(parsed.operation !== undefined && { operation: displaySafe(parsed.operation) }),
      // Replace only values whose coercion throws: converting a string deadline would turn an
      // expired lock live.
      expiresAt: nanIfUncoercible(parsed.expiresAt),
    };

    this.logger.debug(`Lock info for stack: ${shownStack}:`, lockInfo);

    return {
      info: lockInfo,
      etag: response.ETag,
      ...(response.LastModified instanceof Date && {
        lastModified: response.LastModified.getTime(),
      }),
    };
  } catch (error) {
    if (error instanceof NoSuchKey) {
      this.logger.debug(`No lock exists for stack: ${shownStack}`);
      return null;
    }

    if (error instanceof LockError) {
      throw error;
    }

    throw this.wrapS3Failure(
      error,
      (text) =>
        new LockError(
          `Failed to get lock info for stack ${shownStack}: ${text}`,
          error instanceof Error ? error : undefined
        )
    );
  }
}

function nanIfUncoercible(value: unknown): number {
  try {
    Number(value);
    return value as number;
  } catch {
    return Number.NaN;
  }
}
