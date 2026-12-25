import type { LockManager } from '../lock-manager.js';
import type { LockInfo } from '../../types/state.js';
import { LockError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import { stackRef, errorDetail, type HeldLock } from './shared.js';
import { noteStackLockAcquired } from '../stack-lock-epochs.js';

export function trackHeldLock(
  this: LockManager,
  args: {
    stackName: string;
    region: string;
    key: string;
    info: LockInfo;
    etag: string | undefined;
  }
): void {
  const previous = this.heldLocks.get(args.key);
  if (previous) this.stopRenewal(previous);
  noteStackLockAcquired(this.config.bucket, args.key);

  const held: HeldLock = {
    stackName: args.stackName,
    region: args.region,
    key: args.key,
    info: args.info,
    etag: args.etag,
    timer: undefined,
    renewing: undefined,
    lost: false,
    releasing: undefined,
    etagUncertain: false,
    warnedPastExpiry: false,
  };
  this.heldLocks.set(args.key, held);

  if (this.renewalDisabled) {
    this.logger.debug(
      `Lock renewal is disabled; the lock for ${stackRef(args.stackName, args.region)} will lapse at its TTL`
    );
    return;
  }

  if (args.etag === undefined) {
    // Renewing without an ETag would be an unconditional overwrite of a possibly new owner's lock.
    this.logger.debug(
      `No ETag returned when acquiring the lock for ${stackRef(args.stackName, args.region)}; ` +
        `renewal disabled for this lock`
    );
    return;
  }

  this.startRenewal(held);
}

export async function doRenewLock(
  this: LockManager,
  held: HeldLock,
  body?: Pick<LockInfo, 'retiringExports'>
): Promise<void> {
  const currentEtag = held.etag;
  if (currentEtag === undefined) return;
  // Spread held.info: a renewal that drops `retiringExports` lets a consumer import an export this
  // deploy is removing (go-to-k/cdkd#9308).
  const renewed: LockInfo = { ...held.info, ...body, expiresAt: Date.now() + this.ttlMs };
  try {
    const etag = await this.putLockObject(held.key, renewed, { IfMatch: currentEtag });
    if (etag === undefined) {
      if (await this.adoptOwnWrite(held, renewed)) return;
      // Keep the old ETag: clearing it would make releaseLock's delete unconditional.
      held.info = renewed;
      held.etagUncertain = true;
      this.stopRenewal(held);
      this.logger.debug(
        `Lock renewal for ${stackRef(held.stackName, held.region)} returned no ETag and the object could ` +
          `not be re-read; stopping renewal and keeping the previous ETag`
      );
      return;
    }
    held.info = renewed;
    held.etag = etag;
    held.warnedPastExpiry = false;
    this.logger.debug(
      `Renewed lock for stack: ${stackRef(held.stackName, held.region)} until ` +
        `${new Date(renewed.expiresAt).toISOString()}`
    );
  } catch (error) {
    if (this.isForeignLockError(error) && (await this.adoptOwnWrite(held, renewed))) {
      return;
    }
    if (this.isNotOursError(error)) {
      held.lost = true;
      this.stopRenewal(held);
      this.logger.warn(
        `Lost the lock for stack ${stackRef(held.stackName, held.region)} while the operation was still ` +
          `running: the lock object has been replaced or removed. Another cdkd process may now be ` +
          `writing to this stack concurrently. This process will not delete the current lock when it ` +
          `finishes.`
      );
      return;
    }
    this.logger.debug(
      `Lock renewal for stack ${stackRef(held.stackName, held.region)} failed, will retry: ` +
        `${errorDetail(error)}`
    );
    if (!held.warnedPastExpiry && Date.now() >= held.info.expiresAt) {
      held.warnedPastExpiry = true;
      this.logger.warn(
        `Lock renewal for stack ${stackRef(held.stackName, held.region)} has been failing long enough ` +
          `that the lock expired at ${new Date(held.info.expiresAt).toISOString()}. Another cdkd ` +
          `process can now take it while this operation is still running. Renewal keeps retrying.`
      );
    }
  }
}

/**
 * A 412 can come from our own applied PUT whose response was lost, so read back before declaring
 * the lock lost.
 */
export async function adoptOwnWrite(
  this: LockManager,
  held: HeldLock,
  renewed: LockInfo
): Promise<boolean> {
  const record = await this.getLockRecord(held.stackName, held.region).catch(() => null);
  if (
    !record ||
    record.etag === undefined ||
    record.info.expiresAt !== renewed.expiresAt ||
    !this.sameLockIdentity(record.info, renewed)
  ) {
    return false;
  }
  held.info = renewed;
  held.etag = record.etag;
  held.warnedPastExpiry = false;
  this.logger.debug(
    `Lock renewal for stack ${stackRef(held.stackName, held.region)} reported a conflict, but the object ` +
      `holds this process's own renewal -- adopting it and continuing`
  );
  return true;
}

/**
 * Names in the held lock the exports this run removes or changes, before it scans for their
 * importers; a consumer deploy refuses an import the unexpired lock lists (go-to-k/cdkd#9308). The
 * write is a renewal carrying the names, so it makes no call when every name is already listed.
 */
export async function listRetiringExports(
  this: LockManager,
  stackName: string,
  region: string,
  exportNames: readonly string[]
): Promise<void> {
  const held = this.heldLocks.get(this.getLockKey(stackName, region));
  const refuse = (why: string, next = 'Re-run the deploy.'): LockError =>
    new LockError(
      `Cannot record in the lock of stack ${stackRef(stackName, region)} the exports this deploy removes or changes: ` +
        `${why}. A consumer deploy could import one of them before this deploy drops it, so the ` +
        `deploy stops here. ${next}`
    );
  if (held === undefined) throw refuse('this process does not hold that lock');
  while (held.renewing !== undefined) await held.renewing.catch(() => undefined);
  // Checked after the wait too: a write landing once the release has read the ETag would leave
  // the lock in place.
  if (held.releasing !== undefined) throw refuse('this process is releasing that lock');
  if (held.lost) throw refuse('this process lost the lock');
  const listed = new Set(held.info.retiringExports ?? []);
  if (exportNames.every((name) => listed.has(name))) return;
  if (held.etag === undefined) {
    throw refuse(
      'the state bucket returned no ETag for the lock this process wrote, so cdkd cannot update ' +
        'it conditionally',
      'Remove or change the export against a state bucket that returns ETags (Amazon S3 does).'
    );
  }
  const names = [...listed, ...exportNames.filter((name) => !listed.has(name))];
  // One retry, as the next timer renewal would: doRenewLock swallows a transient failure.
  for (let attempt = 0; attempt < 2 && !held.lost; attempt++) {
    if (held.releasing !== undefined) throw refuse('this process is releasing that lock');
    const writing = this.doRenewLock(held, { retiringExports: names }).finally(() => {
      held.renewing = undefined;
    });
    held.renewing = writing;
    await writing;
    const written = new Set(held.info.retiringExports ?? []);
    if (!held.lost && names.every((name) => written.has(name))) {
      this.logger.debug(
        safeMsg`Listed ${names.length} export(s) this deploy removes or changes in the lock of stack ${stackRef(stackName, region)}`
      );
      return;
    }
  }
  throw refuse(held.lost ? 'this process lost the lock' : 'the lock write failed');
}
