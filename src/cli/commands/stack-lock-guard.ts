import type { LockManager } from '../../state/lock-manager.js';
import {
  buildLockContentionMessage,
  forceQuitRecoveryClause,
  type LockRecoveryContext,
} from '../../state/lock-contention-message.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { getLogger } from '../../utils/logger.js';
import { safeMsg } from '../../utils/display-safe.js';
import { prependPostCleanupSigintListener } from '../../utils/interrupt-signals.js';
import {
  FORCE_QUIT_STATE_WAIT_MS,
  forceQuitFlushPending,
  startForceQuitFlushes,
} from '../../deployment/force-quit-journal.js';

/**
 * Register SIGINT before acquire; the first signal only drains (exiting strands a parent's lock);
 * release before unregistering.
 */
export interface StackLockOptions {
  lockManager: Pick<LockManager, 'acquireLock' | 'releaseLock' | 'getLockInfo'>;
  stackName: string;
  region: string;
  operation: string;
  recovery: LockRecoveryContext;
  onFirstSignal: () => void;
  beforeAcquire?: () => void;
  onAcquireFailure?: () => void;
}

export interface ReleaseOptions {
  failureMessage: string;
  beforeRelease?: () => Promise<void> | void;
  /** The caller given the promise through `defer` MUST await it before the command ends. */
  holdUntil?: { work: Promise<unknown>; defer: (released: Promise<void>) => void };
}

export interface HeldStackLock {
  readonly interrupted: boolean;
  release(opts: ReleaseOptions): Promise<void>;
}

const pendingForceQuitReleases: Array<() => Promise<void>> = [];
let forceQuitExiting = false;

/** `false` when the bound ran out first. */
function within(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work.then(
      () => true,
      () => true
    ),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Release only once the flushes landed: a save still in flight could overwrite a record another
 * run wrote under the lock. An unsettled flush keeps the lock for `cdkd force-unlock`.
 */
function exitAfterForceQuitFlush(): void {
  if (forceQuitExiting) return;
  forceQuitExiting = true;
  let flushed: Promise<unknown>;
  try {
    flushed = startForceQuitFlushes().done;
  } catch {
    flushed = Promise.resolve();
  }
  void within(flushed, FORCE_QUIT_STATE_WAIT_MS)
    .then((landed) => {
      const releases = pendingForceQuitReleases.splice(0);
      if (!landed) return false;
      return within(Promise.all(releases.map((release) => release())), FORCE_QUIT_STATE_WAIT_MS);
    })
    .finally(() => {
      forceQuitExiting = false;
      process.exit(130);
    });
}

export async function acquireStackLock(opts: StackLockOptions): Promise<HeldStackLock> {
  const { lockManager, stackName, region, recovery } = opts;
  let interrupted = false;
  let lockHeld = false;
  let released = false;

  const sigintHandler = (): void => {
    if (interrupted) {
      const release = (): Promise<void> =>
        lockManager.releaseLock(stackName, region).catch(() => {
          /** best-effort: the recovery line is the real guarantee */
        });
      const flushing = forceQuitFlushPending();
      if (lockHeld) {
        if (flushing) pendingForceQuitReleases.push(release);
        else void release();
        process.stderr.write(
          // Do not pre-sanitize recovery.profile: the helper compares it with the raw value to
          // decide whether the command can be shown.
          // cdkd-profile-display: the `recovery.profile` inside `recovery` is
          // an ARGUMENT to `forceQuitRecoveryClause`, not a value this line
          // interpolates. What is rendered is that helper's RETURN, and it
          // sanitizes every `LockRecoveryContext` fragment itself --
          // `displaySafe` plus an EXACTNESS test, suppressing the whole command
          // rather than naming a fragment whose rendering changed (issue
          // go-to-k/cdkd#3377; the behavioural proof is in
          // `tests/unit/state/lock-contention-message.test.ts`). Sanitizing here
          // as well would be wrong, not merely redundant: the helper compares
          // the fragment against the RAW value to decide whether the command
          // can be shown at all, so a pre-sanitized argument would make every
          // altered value compare EXACT and re-open the hole.
          `\nForce-quit: stack lock may not be released.` +
            `${forceQuitRecoveryClause(stackName, region, recovery)}\n`
        );
      }
      if (flushing) exitAfterForceQuitFlush();
      else process.exit(130);
      return;
    }
    interrupted = true;
    try {
      opts.onFirstSignal();
    } catch {
      /** The notice is best-effort: a failure here must not stop the drain. */
    }
  };

  process.setMaxListeners(Math.max(process.getMaxListeners(), 100));
  process.on('SIGINT', sigintHandler);

  try {
    opts.beforeAcquire?.();
    const acquired = await lockManager.acquireLock(stackName, region, undefined, opts.operation);
    if (!acquired) {
      throw new Error(
        await buildLockContentionMessage({ lockManager, stackName, region, recovery })
      );
    }
  } catch (error) {
    try {
      opts.onAcquireFailure?.();
    } finally {
      process.removeListener('SIGINT', sigintHandler);
    }
    throw error;
  }
  lockHeld = true;

  return {
    get interrupted() {
      return interrupted;
    },
    async release({ failureMessage, beforeRelease, holdUntil }: ReleaseOptions): Promise<void> {
      if (released) return;
      released = true;
      const releaseNow = async (): Promise<void> => {
        try {
          await lockManager.releaseLock(stackName, region);
          // Stops a later signal deleting a lock another process may now hold: releaseLock is
          // owner-blind.
          lockHeld = false;
        } catch (releaseErr) {
          // Never throw: it would replace the real failure or abort an --all run.
          getLogger().warn(safeMsg`${failureMessage}: ${describeAwsFailure(releaseErr).detail}`);
        }
      };
      let deferred = false;
      try {
        await beforeRelease?.();
        if (holdUntil !== undefined) {
          // Swap handlers: an exit from this finished stack's listener would stop the in-flight
          // stack releasing ITS lock.
          process.removeListener('SIGINT', sigintHandler);
          let forced = false;
          const removeDeferred = prependPostCleanupSigintListener(() => {
            if (!interrupted) {
              interrupted = true;
              return;
            }
            if (forced || !lockHeld) return;
            forced = true;
            void lockManager.releaseLock(stackName, region).catch(() => {
              /** best-effort: the recovery line is the real guarantee */
            });
            process.stderr.write(
              `\nForce-quit (post-destroy cleanup): stack lock may not be released.` +
                `${forceQuitRecoveryClause(stackName, region, recovery)}\n`
            );
          });
          holdUntil.defer(
            holdUntil.work
              .then(
                () => undefined,
                () => undefined
              )
              .then(releaseNow)
              .finally(removeDeferred)
          );
          deferred = true;
          return;
        }
        await releaseNow();
      } finally {
        // No `await` between this removal and the caller's return: a second Ctrl-C would get only
        // the generic recovery hint.
        if (!deferred) process.removeListener('SIGINT', sigintHandler);
      }
    },
  };
}
