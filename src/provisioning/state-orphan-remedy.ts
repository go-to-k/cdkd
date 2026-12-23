import { commandHole, pasteableCommand, proseQuoted } from '../utils/pasteable-command.js';
import type { DeleteContext } from './region-check.js';

/** Whole-stack `state orphan` drops every record, so each text naming it carries this. */
export const ONLY_ENTRY_LEFT =
  `'cdkd destroy' has deleted everything else, so that 'cdkd state show --json' holds no resource ` +
  `and no other supersededResources entry (a nested stack goes by its own 'Parent~Child' name)`;

/** For a skipped delete: the caller drops an old copy's entry, so no record is kept to repair. */
export const SKIPPED_OLD_COPY_REMEDY =
  `This is the old copy of a replaced resource: remove it by hand, because a re-run sends no ` +
  `delete for it either.`;

const STACK_TARGET = [{ hole: 'stack' }, { flag: '--stack-region', hole: 'region' }] as const;

export function wholeStackOrphanCommand(): string {
  return pasteableCommand('cdkd state orphan', [...STACK_TARGET]).command;
}

/** True while the record under the logical id names another resource than the one deleted. */
export function recordNamesAnother(context: DeleteContext | undefined): boolean {
  return context?.supersededCopy === true || context?.recordNamesAnother === true;
}

/** Fits after "drop the record with". */
export function stateOrphanRecordRemedy(
  context: DeleteContext | undefined,
  logicalId: string
): string {
  // `--resource` would drop the live resource's record, so only the whole stack can be named.
  if (recordNamesAnother(context)) {
    return (
      `${wholeStackOrphanCommand()}, and only if cdkd says it keeps this old copy in state and ` +
      `${ONLY_ENTRY_LEFT}`
    );
  }
  const resource = {
    flag: '--resource',
    value: logicalId,
    hole: 'logicalId',
    opts: { plainIdent: true },
  } as const;
  if (context?.stackDestroy === true) {
    const built = pasteableCommand('cdkd state orphan', [resource]).withheld.length === 0;
    const resourceArg = `--resource ${built ? logicalId : commandHole('logicalId')}`;
    return (
      `${pasteableCommand('cdkd state orphan', [...STACK_TARGET]).command}, which drops every record ` +
      `the stack still has in that region, not just this one (add ${proseQuoted(resourceArg)} to ` +
      `drop only this one), and never without --resource while this destroy keeps a resource it ` +
      `printed as 'not deleted': that drops the kept record too and leaves it in AWS untracked`
    );
  }
  // Keep to ONE sentence: several callers place it inside a parenthesis.
  return (
    `${pasteableCommand('cdkd state orphan', [...STACK_TARGET, resource]).command}, which drops only this ` +
    `record — never run it without --resource on a stack that is still deployed, where that drops ` +
    `every resource's record and the next deploy re-creates or collides with all of them`
  );
}

/** The app-side command first, for a record its construct path still names. */
export function orphanRecordRemedy(context: DeleteContext | undefined, logicalId: string): string {
  const recordRemedy = stateOrphanRecordRemedy(context, logicalId);
  if (recordNamesAnother(context)) return recordRemedy;
  const byPath = pasteableCommand('cdkd orphan', [{ hole: 'constructPath' }]).command;
  return `${byPath}, or, with no CDK app, ${recordRemedy}`;
}
