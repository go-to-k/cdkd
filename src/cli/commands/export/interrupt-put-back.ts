import { CdkdError } from '../../../utils/error-handler.js';
import { isReleasedBucketNotificationRules, type PreDeleteJournal } from './pre-delete-restore.js';
import { writeStderr } from '../../../utils/terminal-write.js';

export class ExportInterruptedError extends CdkdError {
  public readonly exitCode = 130;
  constructor(message: string) {
    super(message, 'INTERRUPTED');
    this.name = 'ExportInterruptedError';
    Object.setPrototypeOf(this, ExportInterruptedError.prototype);
  }
}

export interface PutBackInterruptWatch {
  interrupted(): boolean;
  readonly signal: AbortSignal;
  dispose(): void;
}

export function watchPutBackInterrupt(opts: {
  journal: PreDeleteJournal;
  forceQuit: () => string;
  /** Must not throw. */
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
      text =
        'cdkd could not build the recovery steps. Check the CloudFormation stack, re-attach ' +
        'each inline policy from the PolicyDocument cdkd state records, and release any stack ' +
        'lock the next run reports with the command that run prints.\n';
    }
    try {
      opts.releaseLocks();
    } catch {
      /** best-effort: the recovery line is the real guarantee */
    }
    const buckets = opts.journal.filter(isReleasedBucketNotificationRules).length;
    writeStderr(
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
