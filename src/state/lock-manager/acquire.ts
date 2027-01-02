import { cdkdRemedy } from '../../utils/pasteable-command.js';
import type { LockManager } from '../lock-manager.js';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import type { LockInfo } from '../../types/state.js';
import { holdInterrupts } from '../lock-interrupt-guard.js';
import { lockHolderLiveness } from '../lock-holder-liveness.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { LockError } from '../../utils/error-handler.js';
import {
  UNREPRODUCIBLE_LOCK_CLAUSE,
  buildForceUnlockCommand,
  formatLockExpiry,
  formatLockOperation,
  formatLockOwner,
} from '../lock-contention-message.js';
import {
  abandonedRunHorizon,
  RELEASED_LOCK_REACQUIRE_LIMIT,
  safeSegment,
  stackRef,
} from './shared.js';

export async function acquireLock(
  this: LockManager,
  stackName: string,
  region: string,
  owner?: string,
  operation?: string
): Promise<boolean> {
  const hold = holdInterrupts({
    stackName,
    region,
    recovery: { stateBucket: this.config.bucket, statePrefix: this.config.prefix },
  });
  let acquired = false;
  try {
    acquired = await takeLock.call(this, stackName, region, owner, operation);
    return acquired;
  } finally {
    if (acquired) {
      const key = this.getLockKey(stackName, region);
      const expired = this.interruptHolds.get(key);
      this.interruptHolds.set(key, hold);
      expired?.end();
    } else hold.end();
  }
}

async function takeLock(
  this: LockManager,
  stackName: string,
  region: string,
  owner?: string,
  operation?: string
): Promise<boolean> {
  await this.ensureClientForBucket();

  const key = this.getLockKey(stackName, region);
  const lockOwner = owner || this.getDefaultOwner();
  const now = Date.now();

  const lockInfo: LockInfo = {
    owner: lockOwner,
    timestamp: now,
    expiresAt: now + this.ttlMs,
    ...(operation && { operation }),
  };

  try {
    this.logger.debug(`Attempting to acquire lock for stack: ${stackRef(stackName, region)}`);

    const etag = await this.putLockObject(key, lockInfo);

    this.logger.debug(
      `Lock acquired for stack: ${stackRef(stackName, region)}, owner: ${displaySafe(lockOwner)}`
    );
    this.trackHeldLock({ stackName, region, key, info: lockInfo, etag });
    return true;
  } catch (error) {
    if (this.isForeignLockError(error)) {
      this.logger.debug(`Lock already exists for stack: ${stackRef(stackName, region)}`);

      // The ETag makes the takeover delete conditional: a holder's renewal may race this read.
      const existing = await this.getLockRecord(stackName, region);
      if (existing && this.isLockExpired(existing.info)) {
        if (existing.etag === undefined) {
          this.logger.warn(
            `Cannot take over the expired lock for stack ${stackRef(stackName, region)}: its current ` +
              `version could not be identified, so removing it could delete a lock another process ` +
              `has since taken. Clear it with ${cdkdRemedy('cdkd force-unlock')}.`
          );
          return false;
        }

        try {
          await this.deleteLock(stackName, region, existing.etag);
        } catch (deleteError) {
          if (this.isConditionUnsupportedError(deleteError)) {
            // Never retry this delete unconditionally: two reapers could then both acquire the
            // lock.
            this.logger.warn(
              `Cannot take over the expired lock for stack ${stackRef(stackName, region)}: this endpoint ` +
                `or policy will not evaluate a conditional delete, and removing it unconditionally ` +
                `could delete a lock another process has since taken. Clear it with ${cdkdRemedy('cdkd force-unlock')}.`
            );
            return false;
          } else if (this.isNotOursError(deleteError)) {
            this.logger.debug(
              `Expired lock for stack ${stackRef(stackName, region)} changed before takeover; treating as contended`
            );
            return false;
          } else {
            throw deleteError;
          }
        }

        const why = Number.isFinite(existing.info.expiresAt)
          ? `A live cdkd process renews its lock well inside the TTL, so this normally means the ` +
            `previous owner crashed or was suspended`
          : `Its expiresAt is not a finite number, which cdkd treats as already expired`;
        this.logger.warn(
          `Took over an EXPIRED lock for stack: ${safeSegment(stackName)} (${safeSegment(region)}, owner: ${formatLockOwner(existing.info.owner)}, ` +
            `${formatLockExpiry(existing.info.expiresAt)}). ${why} -- ` +
            `if it is in fact still running, both processes are now writing to the same stack.`
        );

        const abandonedAt = abandonedRunHorizon(existing);
        if (abandonedAt !== undefined) this.abandonedLocks.set(key, abandonedAt);

        try {
          const retryEtag = await this.putLockObject(key, lockInfo);

          this.logger.debug(
            `Lock acquired for stack: ${stackRef(stackName, region)} after expired lock cleanup, owner: ${displaySafe(lockOwner)}`
          );
          this.trackHeldLock({ stackName, region, key, info: lockInfo, etag: retryEtag });
          return true;
        } catch (retryError) {
          if (this.isForeignLockError(retryError)) {
            this.logger.debug(
              `Lock was acquired by another process during expired lock cleanup for stack: ${stackRef(stackName, region)}`
            );
            return false;
          }
          throw retryError;
        } finally {
          // Purge only after the re-acquisition PUT; between delete and retry it would widen the
          // race.
          await this.purgeLockVersions(key, 'reap');
        }
      }

      return false;
    }

    throw this.wrapS3Failure(
      error,
      (text) =>
        new LockError(
          `Failed to acquire lock for stack ` +
            `${safeSegment(stackName)} ` +
            `(${safeSegment(region)}): ` +
            text,
          error instanceof Error ? error : undefined
        )
    );
  }
}

export async function putLockObject(
  this: LockManager,
  key: string,
  lockInfo: LockInfo,
  condition: { IfNoneMatch: string } | { IfMatch: string } = { IfNoneMatch: '*' }
): Promise<string | undefined> {
  const body = JSON.stringify(lockInfo, null, 2);
  const response = await this.s3Client.send(
    new PutObjectCommand({
      Bucket: this.config.bucket,
      ...(await this.ownerParam()),
      Key: key,
      Body: body,
      ContentLength: Buffer.byteLength(body),
      ContentType: 'application/json',
      ...condition,
    })
  );
  return response.ETag;
}

export async function acquireLockWithRetry(
  this: LockManager,
  stackName: string,
  region: string,
  owner?: string,
  operation?: string,
  maxRetries = 3,
  retryDelay = 2000
): Promise<void> {
  let attempts = 0;
  let releasedReacquires = 0;
  // The final refusal renders this read; re-reading would let a released lock be reported as held.
  let lockInfo: LockInfo | null = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    attempts++;
    const acquired = await this.acquireLock(stackName, region, owner, operation);

    if (acquired) {
      return;
    }

    lockInfo = await this.getLockInfo(stackName, region);

    if (!lockInfo && releasedReacquires < RELEASED_LOCK_REACQUIRE_LIMIT) {
      releasedReacquires++;
      this.logger.debug(
        safeMsg`Lock for stack ${stackRef(stackName, region)} could not be acquired, yet no readable lock was found -- most likely released in between; re-attempting (${releasedReacquires}/${RELEASED_LOCK_REACQUIRE_LIMIT})`
      );
      attempt--;
      continue;
    }

    if (attempt < maxRetries) {
      const holder = lockInfo
        ? `is locked by ${formatLockOwner(lockInfo.owner)}` +
          `${lockInfo.operation ? ` (operation: ${formatLockOperation(lockInfo.operation)})` : ''}` +
          `. Lock ${formatLockExpiry(lockInfo.expiresAt)}.`
        : `could not be locked, and no readable lock was found.`;
      this.logger.info(
        `Stack ${safeSegment(stackName)} ` +
          `(${safeSegment(region)}) ${holder}` +
          ` Retrying in ${this.formatDuration(retryDelay)}... (attempt ${attempt + 1}/${maxRetries})`
      );
      await new Promise((resolve) => setTimeout(resolve, retryDelay));
    }
  }

  const expiry = lockInfo ? formatLockExpiry(lockInfo.expiresAt) : undefined;

  const forceUnlockCommand = buildForceUnlockCommand(stackName, region);
  const recovery = forceUnlockCommand
    ? `If you are certain no other process is active, run: ${forceUnlockCommand}`
    : `If you are certain no other process is active, ` +
      `${UNREPRODUCIBLE_LOCK_CLAUSE.charAt(0).toLowerCase()}${UNREPRODUCIBLE_LOCK_CLAUSE.slice(1)}`;
  const safeStack = safeSegment(stackName);
  const safeRegion = safeSegment(region);
  // No apostrophe before the command: it flips the quote parity of a pasted sentence.
  throw new LockError(
    `Failed to acquire lock for stack ${safeStack} (${safeRegion}) after ${attempts} attempt${attempts === 1 ? '' : 's'}. ` +
      (lockInfo
        ? `Locked by: ${formatLockOwner(lockInfo.owner)}` +
          `${lockInfo.operation ? `, operation: ${formatLockOperation(lockInfo.operation)}` : ''}` +
          `, ${expiry}. ` +
          goneHolderClause(lockInfo.owner) +
          recovery
        : `No lock could be read after the last failed attempt, so it was most likely released ` +
          `just now: re-run the command. If this repeats, lock.json may hold a body that is not ` +
          `a readable lock. ${recovery}`)
  );
}

function goneHolderClause(owner: unknown): string {
  const liveness = lockHolderLiveness(owner);
  return liveness.state === 'gone'
    ? `No process ${liveness.pid} is running on this machine, so that run was probably killed or crashed. `
    : '';
}
