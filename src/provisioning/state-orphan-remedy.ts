import { commandHole, pasteableCommand, proseQuoted } from '../utils/pasteable-command.js';
import type { DeleteContext } from './region-check.js';

export function stateOrphanRecordRemedy(
  context: DeleteContext | undefined,
  logicalId: string
): string {
  const resource = {
    flag: '--resource',
    value: logicalId,
    hole: 'logicalId',
    opts: { plainIdent: true },
  } as const;
  const target = [{ hole: 'stack' }, { flag: '--stack-region', hole: 'region' }] as const;
  if (context?.stackDestroy === true) {
    const built = pasteableCommand('cdkd state orphan', [resource]).withheld.length === 0;
    const resourceArg = `--resource ${built ? logicalId : commandHole('logicalId')}`;
    return (
      `${pasteableCommand('cdkd state orphan', [...target]).command}, which drops every record ` +
      `the stack still has in that region, not just this one (add ${proseQuoted(resourceArg)} to ` +
      `drop only this one), and never without --resource while this destroy keeps a resource it ` +
      `printed as 'not deleted': that drops the kept record too and leaves it in AWS untracked`
    );
  }
  // Keep to ONE sentence: several callers place it inside a parenthesis.
  return (
    `${pasteableCommand('cdkd state orphan', [...target, resource]).command}, which drops only this ` +
    `record — never run it without --resource on a stack that is still deployed, where that drops ` +
    `every resource's record and the next deploy re-creates or collides with all of them`
  );
}
