import type { Command } from 'commander';
import { createDeployCommand } from '../../../src/cli/commands/deploy.js';
import { createDestroyCommand } from '../../../src/cli/commands/destroy.js';
import { createDiffCommand } from '../../../src/cli/commands/diff.js';
import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { createEventsCommand } from '../../../src/cli/commands/events.js';
import { createRollbackCommand } from '../../../src/cli/commands/rollback.js';
import { createStateCommand } from '../../../src/cli/commands/state.js';

const COMMANDS = {
  deploy: createDeployCommand,
  diff: createDiffCommand,
  drift: createDriftCommand,
  rollback: createRollbackCommand,
  destroy: createDestroyCommand,
  events: createEventsCommand,
  state: createStateCommand,
};

export type CommandName = keyof typeof COMMANDS;

/** Its own module, so that importing it after `vi.resetModules()` loads a fresh CLI. */
export const buildCommand = (name: CommandName): Command => COMMANDS[name]();
