import { cdkdRemedy } from '../../utils/pasteable-command.js';
import type { LockManager } from '../lock-manager.js';
import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import type { LockInfo } from '../../types/state.js';
import { displayIdent, STACK_REF_MAX_CODE_POINTS } from '../../utils/display-safe.js';
import { LockError } from '../../utils/error-handler.js';
import { purgeNoncurrentKeyVersions } from '../s3-noncurrent-version-purge.js';
import { formatLockOperation, formatLockOwner } from '../lock-contention-message.js';
import {
  abandonedRunHorizon,
  LOCK_OBJECT_DESCRIPTION,
  stackRef,
  errorDetail,
  type LockPurgePath,
  type HeldLock,
} from './shared.js';

export async function doReleaseLock(
  this: LockManager,
  stackName: string,
  region: string,
  held: HeldLock | undefined
): Promise<void> {
  await this.ensureClientForBucket();

  if (held) {
    // Await any in-flight renewal first: it decides both etag and lost.
    await held.renewing?.catch(() => undefined);
  }

  if (held?.lost) {
    this.logger.warn(
      `Not releasing the lock for stack ${stackRef(stackName, region)}: this process lost it while the ` +
        `operation was still running, so the lock present now belongs to someone else.`
    );
    return;
  }

  if (held && held.etag === undefined && !(await this.stillOursByBody(held))) {
    // Without an ETag the delete is unconditional, so confirm ownership by body first.
    this.logger.warn(
      `Not releasing the lock for stack ${stackRef(stackName, region)}: this process never learned which ` +
        `version of the lock it wrote, and could not confirm the one present is its own. It expires ` +
        `on its own, or clear it with ${cdkdRemedy('cdkd force-unlock')}.`
    );
    return;
  }

  try {
    this.logger.debug(`Releasing lock for stack: ${stackRef(stackName, region)}`);

    await this.deleteLock(stackName, region, held?.etag);

    this.logger.debug(`Lock released for stack: ${stackRef(stackName, region)}`);
  } catch (error) {
    if (this.isForeignLockError(error)) {
      this.logger.warn(
        held?.etagUncertain
          ? `Not releasing the lock for stack ${stackRef(stackName, region)}: this process could not ` +
              `confirm which version of the lock it last wrote, so it will not delete one it may not ` +
              `own. The lock clears on its own at ${new Date(held.info.expiresAt).toISOString()}, or ` +
              `immediately with ${cdkdRemedy('cdkd force-unlock')}.`
          : `Not releasing the lock for stack ${stackRef(stackName, region)}: it has been replaced since ` +
              `this process acquired it, so another cdkd process now holds it. Leaving it in place.`
      );
      return;
    }

    if (this.isGoneError(error)) {
      this.logger.debug(`Lock for stack ${stackRef(stackName, region)} was already gone`);
      return;
    }

    if (held?.etag !== undefined && this.isConditionUnsupportedError(error)) {
      // S3 authorizes before checking preconditions, so this 403 can hide a 412: confirm ownership
      // before an unconditional delete.
      if (!(await this.stillOursByBody(held))) {
        this.logger.warn(
          `Not releasing the lock for stack ${stackRef(stackName, region)}: the conditional delete could ` +
            `not be evaluated here, and this process could not confirm the lock is still its own. ` +
            `Leaving it in place rather than risk deleting another process's lock. It expires on its ` +
            `own, or clear it with ${cdkdRemedy('cdkd force-unlock')}. If this repeats, grant s3:GetObject on the lock ` +
            `key -- a delete conditioned on an ETag requires it.`
        );
        return;
      }
      this.logger.debug(
        `Conditional lock release for stack ${stackRef(stackName, region)} is not supported here ` +
          `(${errorDetail(error)}); retrying unconditionally`
      );
      try {
        await this.deleteLock(stackName, region);
        this.logger.debug(`Lock released for stack: ${stackRef(stackName, region)}`);
        return;
      } catch (fallbackError) {
        throw this.wrapS3Failure(
          fallbackError,
          (text) =>
            new LockError(
              `Failed to release lock for stack ${stackRef(stackName, region)}: ${text}`,
              fallbackError instanceof Error ? fallbackError : undefined
            )
        );
      }
    }

    throw this.wrapS3Failure(
      error,
      (text) =>
        new LockError(
          `Failed to release lock for stack ${stackRef(stackName, region)}: ${text}`,
          error instanceof Error ? error : undefined
        )
    );
  } finally {
    const purge = this.purgeLockVersions(this.getLockKey(stackName, region), 'release');
    if (this.deferReleasePurge) {
      this.deferredPurges.add(purge);
      void purge.finally(() => this.deferredPurges.delete(purge));
    } else {
      await purge;
    }
  }
}

/**
 * A failed read must refuse, and an unexpired deadline proves nothing: force-unlock can hand the
 * lock to another process.
 */
export async function stillOursByBody(this: LockManager, held: HeldLock): Promise<boolean> {
  let record: { info: LockInfo; etag: string | undefined } | null;
  try {
    record = await this.getLockRecord(held.stackName, held.region);
  } catch {
    return false;
  }
  if (!record) return false;
  return this.sameLockIdentity(record.info, held.info);
}

export async function forceReleaseLock(
  this: LockManager,
  stackName: string,
  region: string | undefined,
  /**
   * beforeDelete runs while the lock still fences the stack; the delete must follow even if it
   * rejects.
   */
  beforeDelete?: (horizon: number) => Promise<void>
): Promise<number | undefined> {
  // The delete is unconditional: an unreadable lock.json reads as absent yet still blocks every
  // acquire.
  const where = stackRef(stackName, region);
  const record = await this.getLockRecord(stackName, region).catch(() => null);
  const lockInfo = record?.info ?? null;

  this.logger.warn(
    lockInfo
      ? `Force releasing lock for stack: ${where}, ` +
          `owner: ${formatLockOwner(lockInfo.owner)}` +
          `${lockInfo.operation ? `, operation: ${formatLockOperation(lockInfo.operation)}` : ''}` +
          `, expired: ${this.isLockExpired(lockInfo)}`
      : `Force releasing lock for stack: ${where} (no lock body read — ` +
          `absent or unparseable; deleting the object either way, since a ` +
          `lock cdkd cannot read is a lock nothing else can clear)`
  );

  // Stop renewal before the delete, or the next tick re-creates the lock.
  const key = this.getLockKey(stackName, region);
  const held = this.heldLocks.get(key);
  const hold = this.interruptHolds.get(key);
  if (held) {
    this.stopRenewal(held);
    // Marks it released so a later releaseLock cannot delete a newer lock.
    held.releasing = Promise.resolve();
  }

  const horizon = record ? abandonedRunHorizon(record) : undefined;
  if (horizon !== undefined && beforeDelete !== undefined) {
    await beforeDelete(horizon).catch(() => undefined);
  }

  try {
    await this.deleteLock(stackName, region);
  } finally {
    await this.purgeLockVersions(key, 'reap');
    if (this.interruptHolds.get(key) === hold) this.interruptHolds.delete(key);
    hold?.end();
  }
  return horizon;
}

/**
 * Every caller must also call purgeLockVersions: on the versioned bucket, delete leaves old bodies
 * behind.
 */
export async function deleteLock(
  this: LockManager,
  stackName: string,
  region: string | undefined,
  etag?: string
): Promise<void> {
  await this.ensureClientForBucket();

  const key = this.getLockKey(stackName, region);

  await this.s3Client.send(
    new DeleteObjectCommand({
      Bucket: this.config.bucket,
      ...(await this.ownerParam()),
      Key: key,
      ...(etag !== undefined && { IfMatch: etag }),
    })
  );
}

/** Must never throw: it runs in finally blocks, where a throw would replace the LockError. */
export async function purgeLockVersions(
  this: LockManager,
  key: string,
  path: LockPurgePath
): Promise<void> {
  // Must not throw: the purge helper calls this sink outside any try, and logging can throw EPIPE.
  const report = (message: string): void => {
    try {
      if (path === 'reap') this.logger.warn(message);
      else this.logger.debug(message);
    } catch {
      // A failed log line must not throw out of the purge.
    }
  };
  try {
    await this.ensureClientForBucket();
    await purgeNoncurrentKeyVersions(this.s3Client, this.config.bucket, [key], {
      requestFields: await this.ownerParam(),
      logger: { warn: report },
      objectDescription: LOCK_OBJECT_DESCRIPTION,
    });
  } catch (error) {
    report(
      `Could not purge noncurrent versions of the lock key ${displayIdent(key, { maxCodePoints: STACK_REF_MAX_CODE_POINTS })} in bucket ` +
        `'${this.config.bucket}': the purge could not be started. Their previous versions ` +
        `survive and remain readable via GetObject with a VersionId (${LOCK_OBJECT_DESCRIPTION}). ` +
        `Grant s3:ListBucketVersions and s3:DeleteObjectVersion on the state bucket, or purge ` +
        `the key by hand. Underlying error: ${errorDetail(error)}`
    );
  }
}
