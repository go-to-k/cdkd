import type { RollbackJournal } from '../../../types/rollback-journal.js';
import type { NestedStackProviderContext } from '../../nested-stack-context.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { StackState } from '../../../types/state.js';
import { recordHoldsNothing } from '../../../state/record-holds-nothing.js';
import {
  hasFailedCreateInJournal,
  markRefusedBeforeApplying,
} from '../../../deployment/prior-attempt-scope.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { displayIdent, displayStackName, safeMsg } from '../../../utils/display-safe.js';
import { pasteableCommand } from '../../../utils/pasteable-command.js';
import { refuseDetachingSource } from '../../../deployment/retained-nested-child.js';

/**
 * The child engine's own load is checked, so a nested CREATE pays no extra read. Every other
 * backend member stays bound to the real backend.
 */
export function withKeptChildGuard(
  ctx: NestedStackProviderContext,
  logicalId: string,
  childStackName: string,
  replayingState: boolean,
  op: 'create' | 'update' = 'create',
  onCreateStarted?: () => Promise<void>
): NestedStackProviderContext {
  if (replayingState) return ctx;
  const backend = ctx.stateBackend;
  let checked = false;
  let started: Promise<void> | undefined;
  const getState: S3StateBackend['getState'] = async (stackName, region, options) => {
    const read = await backend.getState(stackName, region, options);
    if (!checked && stackName === childStackName && region === ctx.parentRegion) {
      checked = true;
      // A child deploy's save rebuilds the record without the move's mark: only the move writes it.
      refuseDetachingSource(childStackName, read?.state);
      if (op === 'create') await refuseKeptChildRecord(ctx, logicalId, childStackName, read?.state);
      // After the refusals: a refused create leaves no row.
      started = onCreateStarted?.();
    }
    return read;
  };
  const stateBackend = new Proxy(backend, {
    get(target, key) {
      if (key === 'getState') return getState;
      const value: unknown = Reflect.get(target, key, target);
      if (key === 'saveState' && onCreateStarted !== undefined) {
        // No child record may exist that its parent does not name. The child's save is unchanged.
        return async (...a: unknown[]) => {
          await started;
          return (value as (...a: unknown[]) => unknown).apply(target, a);
        };
      }
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
  return { ...ctx, stateBackend };
}

/**
 * A nested CREATE over a child record that holds resources takes them over, and its rollback
 * deletes them: only a failed create of this row in the parent's journal makes them this row's.
 */
export async function refuseKeptChildRecord(
  ctx: Pick<NestedStackProviderContext, 'stateBackend' | 'parentStackName' | 'parentRegion'>,
  logicalId: string,
  childStackName: string,
  child: StackState | undefined
): Promise<void> {
  if (!child || recordHoldsNothing(child)) return;
  const region = ctx.parentRegion;
  let journal: RollbackJournal | null = null;
  let journalUnread = false;
  try {
    journal = await ctx.stateBackend.loadRollbackJournal(ctx.parentStackName, region);
  } catch {
    journalUnread = true;
  }
  if (hasFailedCreateInJournal(journal, logicalId, 'AWS::CloudFormation::Stack')) return;
  const target = { value: childStackName, hole: 'stack', opts: { plainIdent: true } } as const;
  const regionArg = { flag: '--stack-region', value: region, hole: 'region' } as const;
  const orphan = pasteableCommand('cdkd state orphan', [target, regionArg]).command;
  const destroy = pasteableCommand('cdkd state destroy', [target, regionArg]).command;
  throw markRefusedBeforeApplying(
    markNonRetryable(
      new CdkdError(
        safeMsg`Cannot create nested stack ${displayIdent(logicalId)}: the state record of ` +
          safeMsg`${displayStackName(childStackName)} already holds resources, and no failed ` +
          `create of this row ${journalUnread ? '(its rollback journal could not be read) ' : ''}` +
          `made them. A DeletionPolicy: Retain row, or an earlier cdkd (one killed while it ` +
          `created this nested stack, for example), left them there; this ` +
          `create would take them over and a rollback would delete them. Nothing was created. ` +
          `Choose one, then re-run:\n` +
          `  keep them in AWS and forget the record: ${orphan}\n` +
          `  delete them: ${destroy}`,
        'NESTED_CREATE_OVER_KEPT_CHILD'
      )
    )
  );
}
