import { CdkdError } from '../utils/error-handler.js';
import { noteStackLockTaken } from '../utils/stack-lock-taken.js';
import { forceQuitRecoveryClause, type LockRecoveryContext } from './lock-contention-message.js';

/**
 * Node ends the process on a signal nobody listens to and skips every `finally`, stranding the
 * lock. A command that owns its interrupts must register before it takes a lock.
 */
export interface InterruptHold {
  /** `stranded`: the release failed, and a waiting signal ends the process before the caller says so. */
  end(stranded?: boolean): void;
}

interface HeldLockName {
  stackName: string;
  region: string;
  recovery?: LockRecoveryContext;
}

const SIGNALS = ['SIGINT', 'SIGTERM'] as const;
const EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;
type HeldSignal = (typeof SIGNALS)[number];

const holds = new Set<{ lock?: HeldLockName }>();
let caught: HeldSignal | undefined;
let installed = false;

export const lockInterruptGuardTestSeam: {
  deliver?: (signal: HeldSignal) => void;
  exit?: (code: number) => void;
} = {};

const heldLocks = (): HeldLockName[] =>
  [...holds].flatMap(({ lock }) => (lock === undefined ? [] : [lock]));

function warnStranded({ stackName, region, recovery }: HeldLockName, why: string): void {
  process.stderr.write(
    `\n${why}: stack lock may not be released.` +
      `${forceQuitRecoveryClause(stackName, region, recovery)}\n`
  );
}

const onSigint = (): void => onSignal('SIGINT');
const onSigterm = (): void => onSignal('SIGTERM');

function onSignal(signal: HeldSignal): void {
  if (caught === undefined) {
    caught = signal;
    process.stderr.write(
      '\nInterrupted — finishing what is in progress, then releasing the stack lock ' +
        '(press Ctrl-C again to force-quit)...\n'
    );
    return;
  }
  // No release here: a state write still in flight could land after another run took the lock.
  for (const lock of heldLocks()) warnStranded(lock, 'Force-quit');
  (lockInterruptGuardTestSeam.exit ?? ((code: number) => process.exit(code)))(EXIT_CODES[signal]);
}

function uninstall(): void {
  installed = false;
  process.removeListener('SIGINT', onSigint);
  process.removeListener('SIGTERM', onSigterm);
  const signal = caught;
  caught = undefined;
  if (signal === undefined) return;
  (
    lockInterruptGuardTestSeam.deliver ??
    ((name: HeldSignal) => {
      process.kill(process.pid, name);
    })
  )(signal);
}

/** Take it before the lock is written: a signal during that request would strand the lock too. */
export function holdInterrupts(lock?: HeldLockName): InterruptHold {
  if (lock !== undefined) noteStackLockTaken();
  if (!installed) {
    if (process.listenerCount('SIGINT') > 0) return { end: () => undefined };
    installed = true;
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
  }
  const hold = lock === undefined ? {} : { lock };
  holds.add(hold);
  return {
    end: (stranded = false) => {
      if (!holds.delete(hold)) return;
      if (stranded && caught !== undefined && lock !== undefined) warnStranded(lock, 'Interrupted');
      if (holds.size === 0) uninstall();
    },
  };
}

/** A signal is waiting for the locks to be released: start nothing new. */
export function interruptHeld(): boolean {
  return caught !== undefined;
}

/** For a loop that has written nothing yet: unwinding releases the lock, which ends the process. */
export function throwIfInterruptHeld(nothingDone: string): void {
  if (caught !== undefined) throw new CdkdError(`Interrupted. ${nothingDone}`, 'INTERRUPTED');
}
