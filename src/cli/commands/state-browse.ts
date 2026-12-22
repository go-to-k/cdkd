import type { StackStateRef } from '../../state/s3-state-backend.js';
import { CdkdError } from '../../utils/error-handler.js';
import { cdkdRemedy, pasteableCommand } from '../../utils/pasteable-command.js';
import {
  isInteractiveTerminal,
  selectFromList,
  type SelectItem,
  type SelectStreams,
} from '../interactive-select.js';

export type BrowseView = 'resources' | 'resources-long' | 'show';

const VIEW_ITEMS: SelectItem<BrowseView | 'back'>[] = [
  { label: 'Resources (logical id, type, physical id)', value: 'resources' },
  { label: 'Resources with dependencies and attributes', value: 'resources-long' },
  { label: 'Full state record (cdkd state show)', value: 'show' },
  { label: 'Back to the stack list', value: 'back' },
];

export interface BrowseDeps {
  streams: SelectStreams;
  listStacks: () => Promise<StackStateRef[]>;
  label: (ref: StackStateRef) => string;
  printView: (view: BrowseView, ref: StackStateRef) => Promise<void>;
  reportError: (error: unknown) => void;
}

export function nonInteractiveBrowseRefusal(): CdkdError {
  return new CdkdError(
    'cdkd state browse needs an interactive terminal. Without one, use ' +
      `${cdkdRemedy('cdkd state list')}, ${pasteableCommand('cdkd state resources', [{ hole: 'stack' }]).command} and ${pasteableCommand('cdkd state show', [{ hole: 'stack' }]).command}.`,
    'NON_INTERACTIVE'
  );
}

export async function runStateBrowse(deps: BrowseDeps): Promise<void> {
  if (!isInteractiveTerminal(deps.streams)) throw nonInteractiveBrowseRefusal();
  const refs = await deps.listStacks();
  if (refs.length === 0) {
    deps.streams.output.write('No stacks in the state bucket.\n');
    return;
  }
  const stackItems = refs.map((ref) => ({ label: deps.label(ref), value: ref }));
  for (;;) {
    const stack = await selectFromList('Select a stack:', stackItems, deps.streams);
    if (stack.kind !== 'picked') return;
    for (;;) {
      const title = `${deps.label(stack.value)}:`;
      const view = await selectFromList(title, VIEW_ITEMS, deps.streams);
      if (view.kind === 'quit') return;
      if (view.kind === 'back' || view.value === 'back') break;
      deps.streams.output.write(`\n${title}\n`);
      try {
        await deps.printView(view.value, stack.value);
      } catch (error) {
        deps.reportError(error);
      }
      deps.streams.output.write('\n');
    }
  }
}
