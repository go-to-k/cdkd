import type { Command } from 'commander';
import { createDeployCommand } from '../../../src/cli/commands/deploy.js';
import { createDestroyCommand } from '../../../src/cli/commands/destroy.js';
import { createDiffCommand } from '../../../src/cli/commands/diff.js';
import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { createRollbackCommand } from '../../../src/cli/commands/rollback.js';

const COMMANDS = {
  deploy: createDeployCommand,
  diff: createDiffCommand,
  drift: createDriftCommand,
  rollback: createRollbackCommand,
  destroy: createDestroyCommand,
};

/** Its own module, so that importing it after `vi.resetModules()` loads a fresh CLI. */
export const buildCommand = (name: keyof typeof COMMANDS): Command => COMMANDS[name]();
