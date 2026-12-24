// Leaf module: tests of destroy.ts and state.ts mock destroy-runner.js whole.
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../../utils/pasteable-command.js';

export function skippedDestroyMessage(
  totalSkipped: number,
  totalOrphanSkips: number,
  rerunCommand: 'cdkd destroy' | 'cdkd state destroy'
): string {
  const recordSkips = totalSkipped - totalOrphanSkips;
  const orphanSentence =
    `${totalOrphanSkips} resource(s) a failed deploy created were left in AWS, and no state ` +
    `records them any more. The warning naming each says what to do with it.`;
  if (recordSkips <= 0) {
    return `Destroy finished, but ${orphanSentence}`;
  }
  return (
    `Destroy skipped ${recordSkips} entr${recordSkips === 1 ? 'y' : 'ies'} whose delete cdkd ` +
    `did not confirm, so the underlying resources may still exist in AWS. A skipped nested stack ` +
    `counts as ONE entry and may cover several of its own resources — the per-stack ` +
    `summaries above give the exact breakdown. State preserved (the records are kept). ` +
    `The per-resource 'skipped (...)' lines and their warnings name each cause and whether ` +
    `repairing the record in state.json helps: where it does, repair it and re-run '${
      rerunCommand === 'cdkd destroy'
        ? cdkdRemedy('cdkd destroy')
        : cdkdRemedy('cdkd state destroy')
    }'; ` +
    `a custom resource whose Delete handler reported FAILED, or whose request did not complete, ` +
    `kept what it depends on for a retry: fix what made it fail and re-run; one skipped over a ` +
    `masked NoEcho value is retried the same way by 'cdkd destroy' from the app once the value ` +
    `resolves. To give up on one, or for any other skip, delete the ` +
    `resources by hand and drop each record with ${pasteableCommand('cdkd state orphan', [{ hole: 'stack' }, { flag: '--stack-region', hole: 'region' }, { flag: '--resource', hole: 'logicalId' }]).command} ` +
    `(without --resource it also drops the records a destroy kept for a retry, leaving those resources in AWS untracked).` +
    (totalOrphanSkips > 0 ? ` Separately, ${orphanSentence}` : '')
  );
}

// `refusedStacks` counts stacks refused before any delete; each refusal already printed its remedy.
export function failedDestroyMessage(
  totalErrors: number,
  totalBlocked: number,
  rerunCommand: 'cdkd destroy' | 'cdkd state destroy',
  refusedStacks = 0
): string {
  const refused =
    `${refusedStacks} stack(s) refused before any delete keep their state; the error above ` +
    `each names what to do.`;
  if (totalErrors === 0) return `Destroy did not complete: ${refused}`;
  return (
    failedResourcesMessage(totalErrors, totalBlocked, rerunCommand) +
    (refusedStacks > 0 ? ` Separately, ${refused}` : '')
  );
}

function failedResourcesMessage(
  totalErrors: number,
  totalBlocked: number,
  rerunCommand: 'cdkd destroy' | 'cdkd state destroy'
): string {
  const head =
    `Destroy completed with ${totalErrors} resource error(s). State preserved — ` +
    `inspect ${pasteableCommand('cdkd state show', [{ hole: 'stack' }]).command} and re-run ` +
    `${proseQuoted(cdkdRemedy(rerunCommand))} to retry. `;
  const target = [{ hole: 'stack' }, { flag: '--stack-region', hole: 'region' }] as const;
  if (totalBlocked > 0) {
    return (
      head +
      `This run kept resources because a resource that depends on them was not deleted: do not ` +
      `drop the whole state record of a stack that keeps them, which would leave ` +
      `them in AWS untracked. If the same resource keeps failing, ` +
      `${pasteableCommand('cdkd state orphan', [...target, { flag: '--resource', hole: 'logicalId' }]).command} ` +
      `drops only its record without deleting AWS resources; then re-run to delete what was kept.`
    );
  }
  return (
    head +
    `If the same resource keeps failing, ${pasteableCommand('cdkd state orphan', [...target]).command} ` +
    `removes the stack's state in that region (every resource's record) without deleting AWS resources.`
  );
}
