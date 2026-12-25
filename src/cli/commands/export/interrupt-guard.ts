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
import { writeStderr } from '../../../utils/terminal-write.js';

export interface ExportInterruptStage {
  forceQuit: () => string;
  notice?: string;
}

export interface ExportInterruptGuard {
  interrupted(): boolean;
  readonly signal: AbortSignal;
  stage(stage: ExportInterruptStage): void;
  stopIfInterrupted(text: () => string): void;
  lockHeld(stackName: string, region: string): void;
  lockReleased(stackName: string, region: string): void;
  standAside(): () => void;
  dispose(): void;
}

const DEFAULT_NOTICE =
  '\nInterrupted — cdkd export stops after the step in progress, releases its stack lock(s) ' +
  'and prints what is left to do (press Ctrl-C again to quit at once)...\n';

/**
 * Arm before the first acquireLock and dispose after the last release; the first signal never
 * stops mid-step.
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
      writeStderr(stage.notice ?? DEFAULT_NOTICE);
      return;
    }
    let text: string;
    try {
      text = stage.forceQuit();
    } catch {
      text =
        'cdkd could not build the recovery steps. Check each CloudFormation stack the export ' +
        'names above, and the cdkd state records it read.\n';
    }
    let lockLines = '';
    for (const lock of held) {
      void opts.lockManager.releaseLock(lock.stackName, lock.region).catch(() => undefined);
      lockLines += `${forceQuitRecoveryClause(lock.stackName, lock.region, opts.recovery).trimStart()}\n`;
    }
    writeStderr(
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

export function rerunLine(cdkdStackName: string): string {
  return `Re-run with: ${pasteableCommand('cdkd export', [{ value: cdkdStackName, hole: 'stack' }]).command}\n`;
}

export function nothingSubmittedText(cdkdStackName: string): string {
  return (
    `No IMPORT change set was created; CloudFormation and cdkd state are unchanged.\n` +
    rerunLine(cdkdStackName)
  );
}

/**
 * A new stack stays REVIEW_IN_PROGRESS even after its change set is deleted, and a re-run refuses
 * it.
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

export function stackStatusCommand(cfnStackName: string): string {
  return pasteableCommand(withPasteableAwsProfile('aws cloudformation describe-stacks'), [
    awsStackNameArg(cfnStackName),
    { literal: "--query 'Stacks[0].StackStatus'" },
  ]).command;
}

export function importChangeSetInterrupt(
  guard: ExportInterruptGuard,
  args: {
    what: string;
    cfnStackName: string;
    newStack: boolean;
    unexecuted: () => string;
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
      : // failed read of that stack after the delete leaves nothing behind, and its stack holds
        // imported resources, never to be deleted.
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

export function failedImportLines(cfnStackName: string, cdkdStackName: string): string {
  return (
    `Check that ${quotedOrNotShown(cfnStackName)} holds no resources:\n  ${
      pasteableCommand(withPasteableAwsProfile('aws cloudformation list-stack-resources'), [
        awsStackNameArg(cfnStackName),
      ]).command
    }\nthen delete it before the re-run.\n` + rerunLine(cdkdStackName)
  );
}

export const FINISHING_NOTICE =
  "\nInterrupted — the export's last change set is complete; cdkd finishes the stack tags and " +
  'the removal of its state record(s), and releases its lock(s) (press Ctrl-C again to quit at ' +
  'once)...\n';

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
