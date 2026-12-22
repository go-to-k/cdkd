import { Command } from 'commander';
import { createStateMigrateCommand } from './state-migrate.js';
import { createStateListCommand } from './state/list.js';
import { createStateResourcesCommand } from './state/resources.js';
import { createStateShowCommand } from './state/show.js';
import { createStateOrphanCommand } from './state/orphan.js';
import { createStateDestroyCommand } from './state/destroy.js';
import { createStateInfoCommand } from './state/info.js';
import { createStateRefreshObservedCommand } from './state/refresh-observed.js';
import { createStateBrowseCommand } from './state/browse.js';

export { stateDestroyTargets, resolveSingleRegion } from './state/refs.js';
export { setupStateBackend } from './state/setup.js';
export type { StateSetup } from './state/setup.js';
export { printStackResources } from './state/resources.js';
export { printStackShow } from './state/show.js';
export { confirmStateOrphanRemoval } from './state/orphan.js';
export { confirmRefresh } from './state/refresh-observed.js';
export { stateBrowseDeps } from './state/browse.js';

export function createStateCommand(): Command {
  const cmd = new Command('state').description('Manage cdkd state stored in S3');
  cmd.addCommand(createStateInfoCommand());
  cmd.addCommand(createStateBrowseCommand());
  cmd.addCommand(createStateListCommand());
  cmd.addCommand(createStateResourcesCommand());
  cmd.addCommand(createStateShowCommand());
  cmd.addCommand(createStateOrphanCommand());
  cmd.addCommand(createStateDestroyCommand());
  cmd.addCommand(createStateMigrateCommand());
  cmd.addCommand(createStateRefreshObservedCommand());
  return cmd;
}
