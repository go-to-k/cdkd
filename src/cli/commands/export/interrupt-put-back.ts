import { CdkdError } from '../../../utils/error-handler.js';
import { isReleasedBucketNotificationRules, type PreDeleteJournal } from './pre-delete-restore.js';

/**
 * The export ended on an interrupt (Ctrl-C / SIGTERM) after putting back what
 * it could (go-to-k/cdkd#7451). Exit 130, as every other interrupted cdkd
 * command.
 */
export class ExportInterruptedError extends CdkdError {
  public readonly exitCode = 130;
  constructor(message: string) {
    super(message, 'INTERRUPTED');
    this.name = 'ExportInterruptedError';
    Object.setPrototypeOf(this, ExportInterruptedError.prototype);
  }
}

/** The handle {@link watchPutBackInterrupt} returns. */
export interface PutBackInterruptWatch {
  /** True once the first signal arrived. */
  interrupted(): boolean;
  /** Aborted on the first signal: the phase-2 waits stop on it. */
  readonly signal: AbortSignal;
  /** Remove the listeners; call from a `finally`. */
  dispose(): void;
}

/**
 * Hold SIGINT and SIGTERM over the export's window between the first pre-delete
 * and the end of phase 2 (go-to-k/cdkd#7451). Without a listener Node exits on
 * the signal at once, skipping the put-back of the journaled policies and
 * leaving the stack's principals without them.
 *
 * - First signal: record it, abort `signal`, and say what happens next; the
 *   caller stops after the step in flight and puts the journal back (a stack
 *   whose phase 2 completed first is finished instead). SIGTERM
 *   counts as SIGINT (the `forwardSigtermToSigint` convention).
 * - Second: print `forceQuit()` (the policies may NOT be back, and the exact
 *   recovery), run `releaseLocks` (best-effort), exit 130 at once.
 *
 * Exported for its test.
 */
export function watchPutBackInterrupt(opts: {
  journal: PreDeleteJournal;
  /** The force-quit's recovery text, built when the second signal lands. */
  forceQuit: () => string;
  /** Best-effort release of the locks the export holds; must not throw. */
  releaseLocks: () => void;
}): PutBackInterruptWatch {
  const controller = new AbortController();
  let signals = 0;
  const handler = (): void => {
    signals += 1;
    if (signals === 1) {
      controller.abort();
      process.stderr.write(
        '\nInterrupted — cdkd stops after the step in progress and puts back the policies ' +
          '(and bucket notification rules) the export removed or replaced before it exits; a stack whose phase 2 already ' +
          'completed is finished first (press Ctrl-C again to quit at once, without putting ' +
          'them back)...\n'
      );
      return;
    }
    let text: string;
    try {
      text = opts.forceQuit();
    } catch {
      // Never silent: the operator is about to lose the process.
      text =
        'cdkd could not build the recovery steps. Check the CloudFormation stack, re-attach ' +
        'each inline policy from the PolicyDocument cdkd state records, and release any stack ' +
        'lock the next run reports with the command that run prints.\n';
    }
    try {
      opts.releaseLocks();
    } catch {
      /* best-effort: the recovery line is the real guarantee */
    }
    // go-to-k/cdkd#7491: a bucket's notification rules are counted apart.
    const buckets = opts.journal.filter(isReleasedBucketNotificationRules).length;
    process.stderr.write(
      `\nForce-quit: ` +
        [
          ...(buckets === 0 || opts.journal.length > buckets
            ? [`the ${opts.journal.length - buckets} policy(ies)`]
            : []),
          ...(buckets > 0 ? [`the notification rules of ${buckets} bucket(s)`] : []),
        ].join(' and ') +
        ' the export removed or replaced so far may NOT be put back.\n' +
        text
    );
    process.exit(130);
  };
  process.on('SIGINT', handler);
  process.on('SIGTERM', handler);
  return {
    interrupted: (): boolean => signals > 0,
    signal: controller.signal,
    dispose: (): void => {
      process.removeListener('SIGINT', handler);
      process.removeListener('SIGTERM', handler);
    },
  };
}
