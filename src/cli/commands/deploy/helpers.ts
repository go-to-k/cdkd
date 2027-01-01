import { getLogger } from '../../../utils/logger.js';
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../../../utils/pasteable-command.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { awsEndpointOverrideActive } from '../../../utils/aws-client-defaults.js';
import type { DeployResult } from '../../../deployment/deploy-engine.js';
import { promptYesNo } from '../confirm-prompt.js';
import {
  abortInFlightMultipartUploads,
  type InFlightAbort,
} from '../../../assets/file-asset-publisher.js';
import {
  type StartedForceQuitFlush,
  startForceQuitFlushes,
} from '../../../deployment/force-quit-journal.js';
import { writeStderr } from '../../../utils/terminal-write.js';

export function forceQuitReleaseCommand(): string {
  return pasteableCommand('cdkd force-unlock', [
    { hole: 'stackName' },
    { flag: '--stack-region', hole: 'region' },
  ]).command;
}

export function splitUpdatePartial(
  result: Pick<DeployResult, 'updatePartial' | 'nestedUpdatePartial'>
): { ownUpdatePartial: number; nestedUpdatePartial: number } {
  const reported = result.nestedUpdatePartial ?? 0;
  const nestedUpdatePartial = Math.min(Math.max(reported, 0), result.updatePartial);
  if (nestedUpdatePartial !== reported) {
    getLogger().debug(
      safeMsg`nestedUpdatePartial ${reported} is outside [0, updatePartial ${result.updatePartial}]; clamped to ${nestedUpdatePartial}`
    );
  }
  return { ownUpdatePartial: result.updatePartial - nestedUpdatePartial, nestedUpdatePartial };
}

export async function confirmAutoAssetStorageCreate(args: {
  assetRegion: string;
  accountId: string;
  yes: boolean;
}): Promise<boolean> {
  const { assetRegion, accountId } = args;
  const logger = getLogger();
  if (awsEndpointOverrideActive()) {
    logger.info(
      safeMsg`Creating cdkd asset storage for region '${assetRegion}' in AWS Emulator ` +
        `(no prompt under --aws-emulator; opt out with --no-auto-asset-storage).`
    );
    return true;
  }
  if (args.yes || !process.stdin.isTTY) {
    logger.info(
      safeMsg`Creating cdkd asset storage for region '${assetRegion}' (first deploy into this ` +
        `region; opt out with --no-auto-asset-storage).`
    );
    return true;
  }
  return promptYesNo(
    safeMsg`Region '${assetRegion}' has no cdkd asset storage yet. Create it now ` +
      safeMsg`(S3 bucket cdkd-assets-${accountId}-${assetRegion} + container-asset ECR repo, ` +
      `out of 'cdk gc' reach)?`
  );
}

export const FORCE_QUIT_ABORT_BUDGET_MS = 5000;

export function forceQuitRollbackLine(stackName: string): string {
  const command = pasteableCommand('cdkd rollback', [{ value: stackName, hole: 'stack' }]).command;
  return `What the deploy changed so far was recorded; revert it with: ${command} (add --revert-failed to revert what was still in progress too)\n`;
}

/**
 * Abort uploads and write rollback journals BEFORE exit, else parts stay billed and changes
 * unrecorded; bounded by budgetMs.
 */
export function exitAfterAbortingUploads(
  exit: (code: number) => void,
  write: (text: string) => void,
  abort: () => InFlightAbort = abortInFlightMultipartUploads,
  budgetMs: number = FORCE_QUIT_ABORT_BUDGET_MS,
  flush: () => StartedForceQuitFlush = startForceQuitFlushes,
  code = 130
): Promise<void> {
  let started: InFlightAbort;
  try {
    started = abort();
  } catch {
    started = { destinations: [], done: Promise.resolve() };
  }
  let flushing: StartedForceQuitFlush;
  try {
    flushing = flush();
  } catch {
    flushing = { pending: 0, done: Promise.resolve([]) };
  }
  const { destinations } = started;
  let exited = false;
  const finish = (recorded: string[] | undefined): void => {
    if (exited) return;
    exited = true;
    const confirmed = recorded !== undefined;
    if (destinations.length > 0) {
      const list = destinations.map((d) => displaySafe(d)).join(', ');
      write(
        confirmed
          ? `Interrupted: aborted the in-flight asset upload(s) ${list}.\n`
          : `Interrupted: exiting before the abort of the in-flight asset upload(s) ${list} ` +
              `was confirmed; the asset bucket's lifecycle rule removes what is left.\n`
      );
    }
    if (recorded === undefined && flushing.pending > 0) {
      write(
        'Force-quit: exiting before the rollback journal was written; ' +
          `${proseQuoted(cdkdRemedy('cdkd rollback'))} may not be able to revert what this deploy changed.\n`
      );
    }
    for (const stackName of recorded ?? []) write(forceQuitRollbackLine(stackName));
    exit(code);
  };
  const timer = setTimeout(() => finish(undefined), budgetMs);
  return Promise.all([
    started.done.catch(() => undefined),
    flushing.done.catch(() => [] as string[]),
  ]).then(([, recorded]) => {
    clearTimeout(timer);
    finish(recorded);
  });
}

export interface DeploySigintHandlerOptions {
  onFirst: () => void;
  write?: (text: string) => void;
  exit?: (code: number) => void;
  abort?: () => InFlightAbort;
  flush?: () => StartedForceQuitFlush;
  budgetMs?: number;
}

export interface DeploySignalHandler {
  (): void;
  hangup(): void;
}

export const SIGHUP_EXIT_CODE = 129;

export function createDeploySigintHandler(
  options: DeploySigintHandlerOptions
): DeploySignalHandler {
  const write = options.write ?? ((text: string) => writeStderr(text));
  const exit = options.exit ?? ((code: number) => process.exit(code));
  let signals = 0;
  let forceQuitting: number | undefined;
  const forceQuit = (code: number): void => {
    forceQuitting = code;
    write(
      '\nForce-quit: stack locks may not be released. ' +
        'If the next run reports a lock, run this for EACH stack it names, ' +
        'in the region-qualified form — see the message that run prints.' +
        `\nRelease with: ${forceQuitReleaseCommand()}\n`
    );
    void exitAfterAbortingUploads(
      exit,
      write,
      options.abort,
      options.budgetMs,
      options.flush,
      code
    );
  };
  const handler = (): void => {
    signals++;
    if (forceQuitting === SIGHUP_EXIT_CODE) return;
    if (forceQuitting !== undefined) {
      exit(130);
      return;
    }
    if (signals === 1) {
      write('\nInterrupted — waiting for in-progress operations to complete...\n');
      options.onFirst();
      return;
    }
    forceQuit(130);
  };
  return Object.assign(handler, {
    hangup: (): void => {
      if (forceQuitting !== undefined) return;
      options.onFirst();
      forceQuit(SIGHUP_EXIT_CODE);
    },
  });
}
