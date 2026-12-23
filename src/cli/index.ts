#!/usr/bin/env node

import { enableUserCompileCache } from './compile-cache.js';
import { installPipeCloseHandler } from './pipe-close-handler.js';
import { runCli } from './run-cli.js';
import { getCdkdVersion, isVersionOnlyInvocation } from '../version.js';

const SUBCOMMANDS = new Set([
  'bootstrap',
  'synth',
  'list',
  'ls',
  'deploy',
  'diff',
  'drift',
  'destroy',
  'gc',
  'orphan',
  'refactor',
  'import',
  'export',
  'publish-assets',
  'force-unlock',
  'state',
  'local',
  'events',
  'diagnose',
  'validate',
  'rollback',
  'scrub',
]);

function reorderArgs(argv: string[]): string[] {
  const prefix = argv.slice(0, 2);
  const userArgs = argv.slice(2);

  const cmdIndex = userArgs.findIndex((arg) => SUBCOMMANDS.has(arg));
  if (cmdIndex <= 0) return argv;

  const beforeCmd = userArgs.slice(0, cmdIndex);
  const cmdAndAfter = userArgs.slice(cmdIndex);
  return [...prefix, ...cmdAndAfter, ...beforeCmd];
}

async function main(): Promise<void> {
  installPipeCloseHandler();

  // Answer --version before the dynamic import of program.js; a static import would load the whole
  // @aws-sdk graph (slow).
  if (isVersionOnlyInvocation(process.argv.slice(2))) {
    console.log(getCdkdVersion());
    return;
  }

  enableUserCompileCache();

  const { buildProgram } = await import('./program.js');
  const program = buildProgram();

  const args = reorderArgs(process.argv);
  await program.parseAsync(args);
}

runCli(main);
