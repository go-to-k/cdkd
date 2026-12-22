import { Command } from 'commander';
import { commandHole } from '../../utils/pasteable-command.js';
import {
  appOptions,
  commonOptions,
  regionOption,
  stateOptions,
  stackOptions,
  destroyOptions,
  resourceTimeoutOptions,
  skipFinalSnapshotOption,
  noLocalCustomResourcesOption,
  contextOptions,
  exclusivelyOption,
} from '../options.js';
import { withErrorHandling } from '../../utils/error-handler.js';
import { destroyCommand } from './destroy/command.js';

export {
  orderConsumersBeforeProducers,
  plannedDestroyRegion,
  purgeEventsAfterDestroy,
  targetedDestroyRegion,
} from './destroy/helpers.js';

export function createDestroyCommand(): Command {
  const cmd = new Command('destroy')
    .description('Destroy all resources in the stack')
    .argument(
      '[stacks...]',
      "Stack name(s) to destroy. Accepts CDK display paths (e.g. 'MyStage/Api') with wildcards ('MyStage/*', '**'), or exact physical CloudFormation names (e.g. 'MyStage-Api')."
    )
    .option('--all', "Destroy every top-level stack (top-level only; Stage stacks: '**')", false)
    .option(
      '--purge-events',
      "After a clean destroy, also delete the stack's deployment-event history, " +
        "purging every earlier version under the stack's deployments/ " +
        'prefix on a versioned state bucket too unless a warning says otherwise. By default ' +
        'events survive destroy as post-mortem context. ' +
        'Skipped when the destroy fails or is interrupted (those events aid the retry). ' +
        // commandHole quotes the hole: a bare `<stack>` or `[stacks...]` is a shell redirect or
        // glob when pasted.
        `Equivalent for an already-destroyed stack: cdkd events prune ${commandHole('stack')} --all.`,
      false
    )
    .action(withErrorHandling(destroyCommand));

  [
    ...commonOptions,
    ...appOptions,
    ...stateOptions,
    ...stackOptions,
    ...destroyOptions,
    exclusivelyOption('destroy'),
    ...resourceTimeoutOptions,
    skipFinalSnapshotOption,
    noLocalCustomResourcesOption,
    ...contextOptions,
  ].forEach((opt) => cmd.addOption(opt));

  cmd.addOption(regionOption);

  return cmd;
}
