import { cdkdRemedy, pasteableCommand, withheldTargetClause } from '../utils/pasteable-command.js';
import { displayStackName, safeMsg } from '../utils/display-safe.js';
import type { LockRecoveryContext } from './lock-contention-message.js';
import { accountArgs, withheldAccountClause } from './malformed-resources-bag.js';
import type { S3StateBackend } from './s3-state-backend.js';

export interface ExportsRemovalOptions {
  /**
   * What became of the stack's record. The pass then reads the file anew, and warns when it fails.
   * Absent for the pass before the record's delete, which a later one repeats.
   */
  recordIs?: 'deleted' | 'cleared';
  /**
   * Index files to write even with nothing to drop: the new ETag refuses the write-back of an
   * import that read the record before.
   */
  rewriteIn?: readonly string[] | 'every';
  /** Also drops the entries of the nested children this accepts. */
  childWithoutRecord?: (producerStack: string, producerRegion: string) => boolean;
}

export interface ExportsRemoval {
  ok: boolean;
  heldIn: readonly string[];
}

export interface StackExportsRemover {
  removeStack(
    stackName: string,
    region: string | undefined,
    opts?: ExportsRemovalOptions
  ): Promise<ExportsRemoval>;
}

interface RemovedStack {
  stackName: string;
  /** undefined is the region-less legacy record. */
  region: string | undefined;
  /** false only when the record is known to hold no value another stack can import. */
  mayPublish: boolean;
}

function rewriteAfter(
  { region, mayPublish }: RemovedStack,
  first: ExportsRemoval | undefined
): readonly string[] | 'every' {
  if (!mayPublish) return [];
  return region === undefined || first?.ok === false ? 'every' : [region, ...(first?.heldIn ?? [])];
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
  exportIndex: StackExportsRemover,
  stack: RemovedStack & {
    /** The first pass, when the caller already ran it beside other work. */
    exportsDropped?: Promise<ExportsRemoval> | undefined;
    childWithoutRecord?: NonNullable<ExportsRemovalOptions['childWithoutRecord']>;
  },
  options?: Parameters<S3StateBackend['deleteState']>[2]
): Promise<{
  /** Await before the stack's lock is released. */
  indexSettled: Promise<void>;
}> {
  const { stackName, region, mayPublish, childWithoutRecord } = stack;
  const children = childWithoutRecord === undefined ? {} : { childWithoutRecord };
  const first = await (stack.exportsDropped ??
    exportIndex.removeStack(stackName, region, children));
  if (region === undefined) {
    await stateBackend.deleteLegacyState!(stackName);
  } else {
    await stateBackend.deleteState(stackName, region, ...(options ? [options] : []));
  }
  const settle = async (): Promise<void> => {
    if (!mayPublish && first.ok) return;
    await exportIndex.removeStack(stackName, region, {
      recordIs: 'deleted',
      rewriteIn: rewriteAfter(stack, first),
      ...children,
    });
  };
  return { indexSettled: settle() };
}

/** A destroy that keeps its record empties the outputs in it, so the entries go as well. */
export async function dropExportsOfClearedRecord(
  exportIndex: StackExportsRemover,
  stack: RemovedStack,
  exportsDropped: Promise<ExportsRemoval> | undefined
): Promise<void> {
  const first = await exportsDropped;
  await exportIndex.removeStack(stack.stackName, stack.region, {
    recordIs: 'cleared',
    rewriteIn: rewriteAfter(stack, first),
  });
}

export function indexRemovalFailedWarning(
  stackName: string,
  region: string | undefined,
  recordIs: 'deleted' | 'cleared',
  cause: string,
  account: LockRecoveryContext
): string {
  const failed = safeMsg`Could not remove the exports of ${displayStackName(stackName)} from the exports index (${cause}): `;
  if (recordIs === 'cleared') {
    return (
      failed +
      `its destroy did not finish, and an Fn::ImportValue in another stack may still read the ` +
      `value of a deleted resource. Re-run the destroy to remove them.`
    );
  }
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
    failed +
    `an Fn::ImportValue in another stack may still read their old values. Once the index can be ` +
    `written, run ${cdkdRemedy('cdkd state orphan')} for this stack again, unless cdkd has deployed it ` +
    `since: with no state record left, it removes only these entries.` +
    withheldTargetClause(command, 'stack', 'cdkd state orphan') +
    (accountClause === '' ? '' : ` ${accountClause}`) +
    `\nRemove them with: ${command.command}`
  );
}
