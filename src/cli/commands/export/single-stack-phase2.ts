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
 * Never stop mid-delete or cancel an executed phase-2 UPDATE; restore only after the stack settles
 * without completing it.
 */
export async function runSingleStackPreDeleteAndPhase2(args: {
  cfnClient: AwsClients['cloudFormation'];
  cfnStackName: string;
  recreate: readonly RecreateBeforePhase2Entry[];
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
    if (guard?.interrupted()) {
      if (recreate.length > 0 || args.runsPhase2) throw await interruptedError();
      logger.info('Interrupted after phase 1 completed, with no phase 2: finishing the export.');
    }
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

    if (!args.runsPhase2) return;
    // Release bucket notification rules last, to keep the window without them short.
    if (releases.length > 0) {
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
      if (source?.interrupted()) {
        logger.info('Interrupted after phase 2 completed: finishing the export.');
      }
    } catch (err) {
      if (source?.interrupted()) throw await interruptedError(err);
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
