import { cdkdRemedy, pasteableCommand, withheldTargetClause } from '../utils/pasteable-command.js';
import { displayStackName, safeMsg } from '../utils/display-safe.js';
import type { LockRecoveryContext } from './lock-contention-message.js';
import { accountArgs, withheldAccountClause } from './malformed-resources-bag.js';
import type { S3StateBackend } from './s3-state-backend.js';

export interface StackExportsRemover {
  removeStack(
    stackName: string,
    region: string | undefined,
    opts?: { recordDeleted?: boolean; rewrite?: boolean }
  ): Promise<{ ok: boolean }>;
}

/**
 * The only way to delete a stack's state record. `Fn::ImportValue` trusts an exports-index entry
 * without reading its producer, so an entry that outlives the record is read as current for good.
 * The entries go before the record, so a kill in between leaves only a slower import, and again
 * after it, for an import that read the record meanwhile.
 */
export async function removeStackRecord(
  stateBackend: Pick<S3StateBackend, 'deleteState'> &
    Partial<Pick<S3StateBackend, 'deleteLegacyState'>>,
  exportIndex: StackExportsRemover | undefined,
  stack: {
    stackName: string;
    /** undefined is the region-less legacy record. */
    region: string | undefined;
    /** false only when the record is known to hold no value another stack can import. */
    mayPublish: boolean;
  },
  options?: Parameters<S3StateBackend['deleteState']>[2]
): Promise<{
  /** Await before the stack's lock is released. */
  indexSettled: Promise<void>;
}> {
  const { stackName, region, mayPublish } = stack;
  const first = await exportIndex?.removeStack(stackName, region);
  if (region === undefined) {
    await stateBackend.deleteLegacyState!(stackName);
  } else {
    await stateBackend.deleteState(stackName, region, ...(options ? [options] : []));
  }
  const settle = async (): Promise<void> => {
    if (!mayPublish && first?.ok !== false) return;
    await exportIndex?.removeStack(stackName, region, { recordDeleted: true, rewrite: mayPublish });
  };
  return { indexSettled: settle() };
}

export function indexRemovalFailedWarning(
  stackName: string,
  region: string | undefined,
  account: LockRecoveryContext
): string {
  const command = pasteableCommand('cdkd state orphan', [
    { value: stackName, hole: 'stack', opts: { plainIdent: true } },
    ...(region === undefined
      ? []
      : [
          {
            flag: '--stack-region',
            value: region,
            hole: 'region',
            opts: { plainIdent: true },
          },
        ]),
    ...accountArgs(account),
  ]);
  const accountClause = withheldAccountClause(account, 'the command below prints').trimEnd();
  return (
    safeMsg`Could not remove the exports of ${displayStackName(stackName)} from the exports index: ` +
    `an Fn::ImportValue in another stack may still read their old values. Once the index can be ` +
    `written, run ${cdkdRemedy('cdkd state orphan')} for this stack again, unless cdkd has deployed it ` +
    `since: with no state record left, it removes only these entries.` +
    withheldTargetClause(command, 'stack', 'cdkd state orphan') +
    (accountClause === '' ? '' : ` ${accountClause}`) +
    `\nRemove them with: ${command.command}`
  );
}
