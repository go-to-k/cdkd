import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { readLocalStartApiSource } from './_local-start-api-source.js';
import { readLocalInvokeSource } from './_local-invoke-source.js';
import { readLocalRunTaskSource } from './_local-run-task-source.js';
import {
  createLocalStateProvider,
  LocalStateSourceError,
} from '../../../src/cli/commands/local-state-source.js';

interface LocalCommand {
  name: string;
  path: string;
  read?: () => string;
}

const COMMANDS: LocalCommand[] = [
  {
    name: 'local-invoke',
    path: 'src/cli/commands/local-invoke.ts',
    read: readLocalInvokeSource,
  },
  {
    name: 'local-start-api',
    path: 'src/cli/commands/local-start-api.ts',
    read: readLocalStartApiSource,
  },
  {
    name: 'local-run-task',
    path: 'src/cli/commands/local-run-task.ts',
    read: readLocalRunTaskSource,
  },
];

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..');

function readCommandSource(cmd: LocalCommand): string {
  return cmd.read ? cmd.read() : readFileSync(resolve(REPO_ROOT, cmd.path), 'utf-8');
}

describe.each(COMMANDS)('$name dispatcher wiring (Issue #611)', (cmd) => {
  const source = readCommandSource(cmd);

  it('imports createLocalStateProvider from ./local-state-source.js', () => {
    const importRegex =
      /import\s*\{[^}]*\bcreateLocalStateProvider\b[^}]*\}\s*from\s*['"]\.\.?\/local-state-source\.js['"]/s;
    expect(source).toMatch(importRegex);
  });

  it('calls createLocalStateProvider(...) at least once in the body', () => {
    const callRegex = /\bcreateLocalStateProvider\s*\(/;
    expect(source).toMatch(callRegex);
  });

  it('declares fromCfnStack?: string | boolean on its options type', () => {
    const optsRegex = /\bfromCfnStack\?\s*:\s*string\s*\|\s*boolean\b/;
    expect(source).toMatch(optsRegex);
  });
});

describe('createLocalStateProvider — bubble-up surface (shared by all 4 commands)', () => {
  it('throws LocalStateSourceError when both --from-state and --from-cfn-stack are set (explicit name)', () => {
    expect(() =>
      createLocalStateProvider(
        { fromState: true, fromCfnStack: 'X', statePrefix: 'cdkd' },
        'CdkdStack',
        'us-east-1'
      )
    ).toThrow(LocalStateSourceError);
  });

  it('throws LocalStateSourceError when both --from-state and --from-cfn-stack (bare/boolean) are set', () => {
    expect(() =>
      createLocalStateProvider(
        { fromState: true, fromCfnStack: true, statePrefix: 'cdkd' },
        'CdkdStack',
        'us-east-1'
      )
    ).toThrow(LocalStateSourceError);
  });

  it('the surfaced error message names the mutual-exclusion violation', () => {
    expect(() =>
      createLocalStateProvider(
        { fromState: true, fromCfnStack: 'X', statePrefix: 'cdkd' },
        'CdkdStack',
        'us-east-1'
      )
    ).toThrow(/mutually exclusive/);
  });
});
