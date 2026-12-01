import { type Parameter } from '@aws-sdk/client-cloudformation';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { type LockManager } from '../../../state/lock-manager.js';
import {
  forceQuitRecoveryClause,
  type LockRecoveryContext,
} from '../../../state/lock-contention-message.js';
import { type AwsClients } from '../../../utils/aws-clients.js';
import { getLogger } from '../../../utils/logger.js';
import { type TemplateFormat } from '../../yaml-cfn.js';
import {
  executeUpdateChangeSet,
  isPhase2InterruptError,
  type ChangeSetUploadOpts,
} from './changeset.js';
import {
  bucketReleaseFailureError,
  releaseBucketNotificationRules,
  type BucketNotificationRelease,
} from './bucket-notification-release.js';
import { phase2RetryCommand } from './command-helpers.js';
import { type ExportInterruptGuard, untilPhase2Sent } from './interrupt-guard.js';
import { watchPutBackInterrupt, type PutBackInterruptWatch } from './interrupt-put-back.js';
import {
  phase2DoneLine,
  phase2FailureError,
  preDeleteFailureError,
  putBackPreDeleted,
  singleStackForceQuitRecovery,
} from './phase2-recovery.js';
import { type RecreateBeforePhase2Entry } from './plan-types.js';
import { PRE_DELETE_HANDLERS, deletesBeforePhase2, preDeleteStepLine } from './pre-delete.js';
import { type PreDeleteJournal } from './pre-delete-restore.js';
import { plainOrNotShown, preDeletedLine } from './render.js';

/**
 * The single-stack export after its phase-1 IMPORT: the pre-delete of the
 * IMPORT-unsupported resources, then the phase-2 UPDATE. A failure puts back
 * what the pre-delete removed (go-to-k/cdkd#7435), and so does an interrupt
 * (Ctrl-C / SIGTERM) landing in between (go-to-k/cdkd#7451).
 *
 * An interrupt never stops a pre-delete mid-entry (its delete could land after
 * the put-back); it is acted on before the next entry, and before the UPDATE is
 * executed. Once the UPDATE was executed, CloudFormation goes on with it whatever
 * cdkd does: cdkd neither cancels it (that rolls back a phase 2 which may be
 * about to complete) nor puts the policies back at once (the rollback of a phase
 * 2 that fails later deletes the policies under the same names); it waits until
 * the stack settles, and puts them back unless phase 2 completed, as after a
 * failure. An UPDATE that completes before the interrupt takes effect leaves
 * nothing to put back, and the export is finished. A second signal exits at
 * once.
 *
 * go-to-k/cdkd#7486: `interruptGuard`, the command's, stands aside while the
 * put-back watch is armed; with nothing to put back it is the one an interrupt
 * reaches: the UPDATE is not executed, or, once executed, waited for (an
 * interrupt before this point stops the export here).
 */
export async function runSingleStackPreDeleteAndPhase2(args: {
  cfnClient: AwsClients['cloudFormation'];
  cfnStackName: string;
  recreate: readonly RecreateBeforePhase2Entry[];
  /** go-to-k/cdkd#7491: the bucket rules taken off right before the UPDATE. */
  releases?: readonly BucketNotificationRelease[];
  phase2Creates: number;
  runsPhase2: boolean;
  phase2Template: () => Record<string, unknown>;
  cfnParameters: Parameter[];
  templateFormat: TemplateFormat;
  uploadOpts: ChangeSetUploadOpts;
  orphan: { note: string; command: string };
  interruptGuard?: ExportInterruptGuard | undefined;
  lock: {
    manager: Pick<LockManager, 'releaseLock'>;
    stackName: string;
    region: string;
    recovery: LockRecoveryContext;
  };
}): Promise<void> {
  const logger = getLogger();
  const { recreate, cfnStackName, orphan } = args;
  const releases = args.releases ?? [];
  const preDeleted: PreDeleteJournal = [];
  // `executeUpdateChangeSet` sets it once its ExecuteChangeSet may have run.
  const progress = { phase2Sent: false };
  const forceQuit = (): string =>
    singleStackForceQuitRecovery({
      cfnStackName,
      phase2Sent: progress.phase2Sent,
      recreate,
      journal: preDeleted,
      orphan,
      releases,
    });
  const guard = args.interruptGuard;
  // Armed only when something is removed or replaced; otherwise the command's
  // guard answers an interrupt.
  const watch: PutBackInterruptWatch | undefined =
    recreate.length > 0 || releases.length > 0
      ? watchPutBackInterrupt({
          journal: preDeleted,
          forceQuit: () =>
            forceQuit() +
            `${forceQuitRecoveryClause(args.lock.stackName, args.lock.region, args.lock.recovery).trimStart()}\n`,
          releaseLocks: () => {
            void args.lock.manager
              .releaseLock(args.lock.stackName, args.lock.region)
              .catch(() => undefined);
          },
        })
      : undefined;
  const endAside = watch ? guard?.standAside() : undefined;
  guard?.stage({ forceQuit });
  const source = watch ?? guard;
  const phase2Signal = watch ? watch.signal : guard && untilPhase2Sent(guard.signal, progress);
  // `err`: what the step in flight threw, kept when it is a failure of its own.
  const interruptedError = async (err?: unknown): Promise<Error> => {
    const putBack = await putBackPreDeleted({
      journal: preDeleted,
      recreate,
      ...(progress.phase2Sent && { stack: { cfnClient: args.cfnClient, cfnStackName } }),
    });
    return phase2FailureError({
      err: new Error('interrupted'),
      cfnStackName,
      phase2Creates: args.phase2Creates,
      recreate,
      putBack,
      orphan,
      releases,
      interrupted: {
        phase2Sent: progress.phase2Sent,
        ...(err !== undefined && !isPhase2InterruptError(err) && { failure: err }),
      },
    });
  };
  try {
    // go-to-k/cdkd#7486: interrupted during phase 1, stop before the pre-delete.
    if (guard?.interrupted()) {
      if (recreate.length > 0 || args.runsPhase2) throw await interruptedError();
      logger.info('Interrupted after phase 1 completed, with no phase 2: finishing the export.');
    }
    // Pre-delete IMPORT-unsupported resources: phase 1 left them out because
    // AWS rejects them in IMPORT changesets, and phase 2's CREATE of each
    // would collide with the still-existing AWS-side one. A failure here is
    // fatal; cdkd state is intact (the lock is released in the caller).
    for (const entry of recreate) {
      if (source?.interrupted()) throw await interruptedError();
      const handler = PRE_DELETE_HANDLERS[entry.resourceType];
      if (!handler) {
        throw new Error(
          `No pre-delete handler registered for ${plainOrNotShown(entry.resourceType)} ` +
            `(${plainOrNotShown(entry.logicalId)}). This is a cdkd bug — the resource is in ` +
            `IMPORT_UNSUPPORTED_RECREATABLE_TYPES but lacks a PRE_DELETE_HANDLERS entry. ` +
            `Phase 1 IMPORT already succeeded; cdkd state is intact. To recover, ` +
            `delete the AWS resource manually and run the phase 2 UPDATE.`
        );
      }
      logger.info(preDeleteStepLine(entry));
      try {
        await handler(entry, preDeleted);
        logger.info(
          `  ${preDeletedLine(displayPhysicalId(entry.resourceType, entry.physicalId), !deletesBeforePhase2(entry.resourceType))}`
        );
      } catch (err) {
        // go-to-k/cdkd#7435: what an earlier entry removed goes back first.
        const putBack = await putBackPreDeleted({ journal: preDeleted, recreate });
        throw preDeleteFailureError({
          entry,
          err,
          cfnStackName,
          recreate,
          putBack,
          orphan,
          releases,
        });
      }
    }
    // An interrupt during the last pre-delete is acted on by the UPDATE's
    // own first check (phase 2 always runs when something was pre-deleted).

    // Phase 2: UPDATE changeset with the full template: the non-importable
    // resources, and what phase 1 left out (`Outputs`, go-to-k/cdkd#7436).
    if (!args.runsPhase2) return;
    // go-to-k/cdkd#7491: the rules an unmanaged bucket notification wrote come
    // off last, so the window without them is as short as it can be.
    if (releases.length > 0) {
      // An interrupt before or between buckets stops it; the UPDATE's first
      // check then acts on it.
      const at = { release: releases[0]! };
      try {
        await releaseBucketNotificationRules({
          releases,
          journal: preDeleted,
          stop: () => source?.interrupted() ?? false,
          onBucket: (r) => (at.release = r),
        });
      } catch (err) {
        const putBack = await putBackPreDeleted({ journal: preDeleted, recreate });
        throw bucketReleaseFailureError({
          release: at.release,
          err,
          stackLabel: '',
          releases,
          putBackText: putBack.text,
          recreate,
          policiesPutBack: putBack.restored,
          phase2Step:
            `Run the phase-2 UPDATE manually with the full synth template:\n` +
            `       ${phase2RetryCommand(cfnStackName)}\n`,
          finish:
            `Once phase 2 succeeds, clean up cdkd's stale state record.${orphan.note}\n` +
            `     Run: ${orphan.command}`,
        });
      }
    }
    try {
      await executeUpdateChangeSet(
        args.cfnClient,
        cfnStackName,
        args.phase2Template(),
        args.cfnParameters,
        args.templateFormat,
        args.uploadOpts,
        { ...(phase2Signal && { abortSignal: phase2Signal }), progress }
      );
      logger.info(phase2DoneLine(args.phase2Creates, recreate.length));
      // Phase 2 completed before the interrupt took effect: the policies are
      // CloudFormation's now, and what is left (stack tags, the record's
      // removal) finishes the export rather than leaving it half done.
      if (source?.interrupted()) {
        logger.info('Interrupted after phase 2 completed: finishing the export.');
      }
    } catch (err) {
      if (source?.interrupted()) throw await interruptedError(err);
      // go-to-k/cdkd#7435: the inline policies removed above go back once
      // CloudFormation's rollback of the UPDATE has ended. A failure before the
      // UPDATE was executed changed nothing on the stack, so nothing to wait for.
      const putBack = await putBackPreDeleted({
        journal: preDeleted,
        recreate,
        ...(progress.phase2Sent && { stack: { cfnClient: args.cfnClient, cfnStackName } }),
      });
      throw phase2FailureError({
        err,
        cfnStackName,
        phase2Creates: args.phase2Creates,
        recreate,
        putBack,
        orphan,
        releases,
      });
    }
  } finally {
    watch?.dispose();
    endAside?.();
  }
}
