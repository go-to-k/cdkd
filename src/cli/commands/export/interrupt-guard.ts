import { type LockManager } from '../../../state/lock-manager.js';
import {
  forceQuitRecoveryClause,
  type LockRecoveryContext,
} from '../../../state/lock-contention-message.js';
import { isPasteableIdent } from '../../../utils/display-safe.js';
import { withPasteableAwsProfile } from '../../../utils/pasteable-aws-profile.js';
import { pasteableCommand } from '../../../utils/pasteable-command.js';
import { awsStackNameArg } from './command-helpers.js';
import {
  type ImportChangeSetInterrupt,
  type ImportChangeSetInterruptedError,
} from './changeset.js';
import { ExportInterruptedError } from './interrupt-put-back.js';
import { quotedOrNotShown } from './render.js';

/** Where the export is, for what an interrupt prints (go-to-k/cdkd#7486). */
export interface ExportInterruptStage {
  /** What a force-quit here leaves to do; each line ends in a newline. */
  forceQuit: () => string;
  /** The first signal's notice; by default the export stops after the step in progress. */
  notice?: string;
}

/** The handle {@link armExportInterruptGuard} returns. */
export interface ExportInterruptGuard {
  /** True once the first signal arrived. */
  interrupted(): boolean;
  /** Aborted on the first signal. */
  readonly signal: AbortSignal;
  /** Record where the export is now. */
  stage(stage: ExportInterruptStage): void;
  /** Stop here, with `text` as the export's error, when a signal arrived. */
  stopIfInterrupted(text: () => string): void;
  /** A stack lock the export now holds, or no longer holds. */
  lockHeld(stackName: string, region: string): void;
  lockReleased(stackName: string, region: string): void;
  /**
   * Leave the signals to `watchPutBackInterrupt` (go-to-k/cdkd#7451) while it
   * is armed: a signal is still recorded, nothing is printed and nothing exits.
   * Returns the function ending that.
   */
  standAside(): () => void;
  /** Remove the listeners: call after the last lock release. */
  dispose(): void;
}

const DEFAULT_NOTICE =
  '\nInterrupted — cdkd export stops after the step in progress, releases its stack lock(s) ' +
  'and prints what is left to do (press Ctrl-C again to quit at once)...\n';

/**
 * Hold SIGINT and SIGTERM over `cdkd export`'s whole locked run
 * (go-to-k/cdkd#7486), armed BEFORE the first `acquireLock` (#1348) and
 * disposed after the last release, as `cdkd deploy` / `destroy` do. Without it
 * Node exits on the signal at once: every `finally` is skipped, each stack lock
 * stays held for its TTL, and nothing says what CloudFormation was left doing.
 *
 * - First signal: record it, abort `signal` and print the stage's notice. The
 *   export stops at its next `stopIfInterrupted`, never mid-step: a change set
 *   being created is deleted unexecuted, one executed is waited for.
 * - Second: print the stage's `forceQuit()` text and a `cdkd force-unlock` line
 *   per held lock, release them best-effort, exit 130 at once.
 *
 * SIGTERM counts as SIGINT, as in `watchPutBackInterrupt`.
 */
export function armExportInterruptGuard(opts: {
  lockManager: Pick<LockManager, 'releaseLock'>;
  recovery: LockRecoveryContext;
  stage: ExportInterruptStage;
}): ExportInterruptGuard {
  const controller = new AbortController();
  const held: Array<{ stackName: string; region: string }> = [];
  let stage = opts.stage;
  let interrupted = false;
  let asideDepth = 0;
  const handler = (): void => {
    if (asideDepth > 0) {
      interrupted = true;
      controller.abort();
      return;
    }
    if (!interrupted) {
      interrupted = true;
      controller.abort();
      process.stderr.write(stage.notice ?? DEFAULT_NOTICE);
      return;
    }
    let text: string;
    try {
      text = stage.forceQuit();
    } catch {
      // Never silent: the operator is about to lose the process.
      text =
        'cdkd could not build the recovery steps. Check each CloudFormation stack the export ' +
        'names above, and the cdkd state records it read.\n';
    }
    // Each lock line through the lock-recovery builder, which gates the name.
    let lockLines = '';
    for (const lock of held) {
      void opts.lockManager.releaseLock(lock.stackName, lock.region).catch(() => undefined);
      lockLines += `${forceQuitRecoveryClause(lock.stackName, lock.region, opts.recovery).trimStart()}\n`;
    }
    process.stderr.write(
      `\nForce-quit: the export stopped mid-step` +
        (held.length > 0 ? `, and its stack lock(s) may not be released` : '') +
        `.\n${text}${lockLines}`
    );
    process.exit(130);
  };
  process.on('SIGINT', handler);
  process.on('SIGTERM', handler);
  return {
    interrupted: (): boolean => interrupted,
    signal: controller.signal,
    stage: (next: ExportInterruptStage): void => {
      stage = next;
    },
    stopIfInterrupted: (text: () => string): void => {
      if (interrupted) throw new ExportInterruptedError(text());
    },
    lockHeld: (stackName: string, region: string): void => {
      held.push({ stackName, region });
    },
    lockReleased: (stackName: string, region: string): void => {
      const at = held.findIndex((l) => l.stackName === stackName && l.region === region);
      if (at >= 0) held.splice(at, 1);
    },
    standAside: (): (() => void) => {
      asideDepth += 1;
      let ended = false;
      return (): void => {
        if (ended) return;
        ended = true;
        asideDepth -= 1;
      };
    },
    dispose: (): void => {
      process.removeListener('SIGINT', handler);
      process.removeListener('SIGTERM', handler);
    },
  };
}

/** The `cdkd export` command re-running the export of `cdkdStackName`. */
export function rerunLine(cdkdStackName: string): string {
  return `Re-run with: ${pasteableCommand('cdkd export', [{ value: cdkdStackName, hole: 'stack' }]).command}\n`;
}

/** Nothing reached CloudFormation: what to say before the first IMPORT change set. */
export function nothingSubmittedText(cdkdStackName: string): string {
  return (
    `No IMPORT change set was created; CloudFormation and cdkd state are unchanged.\n` +
    rerunLine(cdkdStackName)
  );
}

/**
 * A force-quit while an IMPORT change set creating `cfnStackName` was being
 * created: it was never executed. A change set for a NEW stack leaves that stack
 * in REVIEW_IN_PROGRESS even once the change set is deleted (measured), and the
 * re-run's existing-stack check refuses it.
 */
export function unexecutedImportLines(cfnStackName: string): string {
  return (
    `The IMPORT change set of ${quotedOrNotShown(cfnStackName)} was not executed; cdkd ` +
    `state is unchanged. ` +
    `If CloudFormation stack ${quotedOrNotShown(cfnStackName)} exists in REVIEW_IN_PROGRESS, ` +
    `the unexecuted IMPORT change set left it: it holds no resources, and a re-run of ` +
    `cdkd export is refused while it exists. Delete it:\n  ${
      pasteableCommand(withPasteableAwsProfile('aws cloudformation delete-stack'), [
        awsStackNameArg(cfnStackName),
      ]).command
    }\n`
  );
}

/** The command reading `cfnStackName`'s status. */
export function stackStatusCommand(cfnStackName: string): string {
  return pasteableCommand(withPasteableAwsProfile('aws cloudformation describe-stacks'), [
    awsStackNameArg(cfnStackName),
    { literal: "--query 'Stacks[0].StackStatus'" },
  ]).command;
}

/**
 * The hooks of one IMPORT change set (go-to-k/cdkd#7486): the stage while it is
 * created, and once executed. `newStack`: it creates its stack (Phase 1A, the
 * single-stack phase 1), rather than adopting into one (Phase 1B).
 */
export function importChangeSetInterrupt(
  guard: ExportInterruptGuard,
  args: {
    what: string;
    cfnStackName: string;
    newStack: boolean;
    /** What is left once it was not executed. */
    unexecuted: () => string;
    /** What is left once the IMPORT completes, or fails. */
    done: () => string;
    failed: () => string;
  }
): ImportChangeSetInterrupt {
  guard.stage({
    forceQuit: () =>
      (args.newStack
        ? unexecutedImportLines(args.cfnStackName)
        : `${args.what} was not executed; an unexecuted change set changes nothing.\n`) +
      args.unexecuted(),
  });
  return {
    interrupted: () => guard.interrupted(),
    executing: () =>
      guard.stage({
        forceQuit: () =>
          importExecutingLines({
            what: args.what,
            cfnStackName: args.cfnStackName,
            done: args.done(),
            failed: args.failed(),
          }),
      }),
  };
}

/**
 * The export's error once an interrupt stopped an IMPORT change set before its
 * execution. `newStack`: it creates its stack, which a failed clean-up leaves
 * in REVIEW_IN_PROGRESS.
 */
export function importInterruptedError(
  err: ImportChangeSetInterruptedError,
  args: { head: string; cfnStackName: string; newStack: boolean; tail: string }
): ExportInterruptedError {
  const { retire } = err;
  const deleteStack = (): string =>
    `Delete it before a re-run:\n  ${
      pasteableCommand(withPasteableAwsProfile('aws cloudformation delete-stack'), [
        awsStackNameArg(args.cfnStackName),
      ]).command
    }\n`;
  const text =
    retire.outcome === 'not-created'
      ? `No change set was created.\n`
      : // An adoption into an existing stack (Phase 1B) makes no stack: a
        // failed read of that stack after the delete leaves nothing behind,
        // and its stack holds imported resources, never to be deleted.
        retire.outcome === 'deleted' || (retire.outcome === 'stack-left' && !args.newStack)
        ? `cdkd deleted the unexecuted change set` +
          (args.newStack ? `, and the empty stack it created` : '') +
          `.\n`
        : retire.outcome === 'stack-left'
          ? `cdkd deleted the unexecuted change set, but not the empty REVIEW_IN_PROGRESS ` +
            `stack ${quotedOrNotShown(args.cfnStackName)} it created: ${retire.detail}. It holds ` +
            `no resources. ` +
            deleteStack()
          : `cdkd could not delete the unexecuted change set: ${retire.detail}. An unexecuted ` +
            `change set changes nothing` +
            (args.newStack
              ? `, but its stack ${quotedOrNotShown(args.cfnStackName)} stays in ` +
                `REVIEW_IN_PROGRESS, holding no resources. ` +
                deleteStack()
              : `.\n`);
  return new ExportInterruptedError(`${args.head}\n${text}${args.tail}`);
}

/**
 * A force-quit once an IMPORT was executed: CloudFormation goes on with it,
 * and the outcome decides what is left. `done` / `failed`: the steps for each.
 */
export function importExecutingLines(args: {
  what: string;
  cfnStackName: string;
  done: string;
  failed: string;
}): string {
  return (
    `${args.what} was executed, and CloudFormation goes on with it; cdkd state is unchanged. ` +
    `Wait until the stack is no longer *_IN_PROGRESS:\n  ${stackStatusCommand(args.cfnStackName)}\n` +
    `If the IMPORT completed (IMPORT_COMPLETE):\n${args.done.trimEnd()}\n` +
    `If it failed:\n${args.failed.trimEnd()}\n`
  );
}

/** The single-stack failed-IMPORT steps: check, delete, re-run. */
export function failedImportLines(cfnStackName: string, cdkdStackName: string): string {
  return (
    `Check that ${quotedOrNotShown(cfnStackName)} holds no resources:\n  ${
      pasteableCommand(withPasteableAwsProfile('aws cloudformation list-stack-resources'), [
        awsStackNameArg(cfnStackName),
      ]).command
    }\nthen delete it before the re-run.\n` + rerunLine(cdkdStackName)
  );
}

/** The notice once only the export's own bookkeeping is left. */
export const FINISHING_NOTICE =
  "\nInterrupted — the export's last change set is complete; cdkd finishes the stack tags and " +
  'the removal of its state record(s), and releases its lock(s) (press Ctrl-C again to quit at ' +
  'once)...\n';

/** A force-quit once every stack is CloudFormation's: only the records are left. */
export function finishingLines(
  records: ReadonlyArray<{ cfnStackName: string; orphan: { note: string; command: string } }>
): string {
  return (
    `Every exported stack is CloudFormation-managed (any stack tag cdkd has not set yet is ` +
    `set by the next cdk deploy). Clean up each cdkd state record ` +
    `still listed by cdkd state list, so a later cdkd destroy does not delete ` +
    `CloudFormation-managed resources:\n` +
    records
      .map((r) => {
        // As the nested resume tail lists them: a withheld record's note on the
        // line ABOVE its command, naming its CloudFormation stack only when
        // that name is a plain identifier (go-to-k/cdkd#3436).
        const target = isPasteableIdent(r.cfnStackName)
          ? `CloudFormation stack ${r.cfnStackName}`
          : 'a CloudFormation stack whose name is not a plain identifier';
        return (
          (r.orphan.note ? `  For the record targeting ${target}:${r.orphan.note}\n` : '') +
          `  ${r.orphan.command}\n`
        );
      })
      .join('')
  );
}

/**
 * The guard's signal for a phase-2 UPDATE with nothing to put back
 * (go-to-k/cdkd#7486): it stops the UPDATE before its ExecuteChangeSet, and
 * not after: once executed, the UPDATE is waited for (as the put-back watch
 * waits for the stack to settle), so the export reports its outcome.
 */
export function untilPhase2Sent(
  signal: AbortSignal,
  progress: { phase2Sent: boolean }
): AbortSignal {
  const controller = new AbortController();
  const onAbort = (): void => {
    if (!progress.phase2Sent) controller.abort();
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  return controller.signal;
}
