import type { Command } from 'commander';
import type { StackState } from '../../../src/types/state.js';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { getLogger } from '../../../src/utils/logger.js';
import { readLocalInvokeSource } from './_local-invoke-source.js';
import {
  createLocalCommand,
  maybeSuggestAssumeRole,
} from '../../../src/cli/commands/local-invoke.js';

const NEGATABLE = [
  'invoke',
  'invoke-agentcore',
  'start-agentcore',
  'start-cloudfront',
  'start-web-function',
] as const;

const TARGET = 'MyStack/MyThing';
const EXPLICIT_ARN = 'arn:aws:iam::111111111111:role/Explicit';

/** Actions must be stubbed, or `parse()` runs the real handlers (Docker, long-running servers). */
function localTree(): Command {
  const local = createLocalCommand();
  for (const sub of local.commands) sub.action(() => {});
  return local;
}

function parseOpts(name: string, argv: string[]): Record<string, unknown> {
  const local = localTree();
  local.parse([name, TARGET, ...argv], { from: 'user' });
  const sub = local.commands.find((c) => c.name() === name);
  if (!sub) throw new Error(`no such subcommand: ${name}`);
  return sub.opts();
}

describe('cdkd local *: --no-assume-role is registered where it is advertised (#2523)', () => {
  it.each(NEGATABLE)('%s: --no-assume-role parses to false', (name) => {
    expect(parseOpts(name, ['--no-assume-role']).assumeRole).toBe(false);
  });

  it.each(NEGATABLE)('%s: false is DISTINCT from an absent flag', (name) => {
    expect(parseOpts(name, []).assumeRole).toBeUndefined();
    expect(parseOpts(name, ['--no-assume-role']).assumeRole).toBe(false);
  });

  it.each(NEGATABLE)('%s: the positive forms still parse unchanged', (name) => {
    expect(parseOpts(name, ['--assume-role']).assumeRole).toBe(true);
    expect(parseOpts(name, ['--assume-role', EXPLICIT_ARN]).assumeRole).toBe(EXPLICIT_ARN);
  });

  it('the help string and the parser cannot drift apart again', () => {
    const local = localTree();
    const advertising: string[] = [];
    const unregistered: string[] = [];
    for (const sub of local.commands) {
      const positive = sub.options.find((option) => option.long === '--assume-role');
      if (positive?.description.includes('--no-assume-role') !== true) continue;
      advertising.push(sub.name());
      if (!sub.options.some((option) => option.long === '--no-assume-role')) {
        unregistered.push(sub.name());
      }
    }
    expect(
      unregistered,
      `these commands advertise --no-assume-role in their --assume-role help but do not register it: ${unregistered.join(', ')}`
    ).toEqual([]);
    expect(advertising.sort()).toEqual([...NEGATABLE].sort());
  });

  it('no OTHER `cdkd local *` command silently grew an unregistered negation', () => {
    const local = localTree();
    const withPositive = local.commands
      .filter((sub) => sub.options.some((option) => option.long === '--assume-role'))
      .map((sub) => sub.name())
      .sort();
    expect(withPositive).toEqual(
      [
        'invoke',
        'invoke-agentcore',
        'start-agentcore',
        'start-alb',
        'start-api',
        'start-cloudfront',
        'start-microvm',
        'start-service',
        'start-web-function',
      ].sort()
    );
    expect(withPositive.filter((name) => !NEGATABLE.includes(name as never))).toEqual([
      'start-alb',
      'start-api',
      'start-microvm',
      'start-service',
    ]);
  });
});

describe('--no-assume-role is DISTINGUISHABLE from an absent flag (#2523)', () => {
  afterEach(() => vi.restoreAllMocks());

  const STATE = {
    version: 1,
    stackName: 'MyStack',
    resources: {
      Fn: {
        physicalId: 'fn-1',
        resourceType: 'AWS::Lambda::Function',
        properties: { Role: 'arn:aws:iam::111111111111:role/Deployed' },
      },
    },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;

  function hintedLines(
    assumeRole: string | boolean | undefined,
    fromState: boolean,
    // No default parameter: an explicit `undefined` would fall back to it and silently test the
    // state-present case.
    state: StackState | undefined
  ): { hinted: boolean; logged: string[] } {
    const info = vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
    const hinted = maybeSuggestAssumeRole({ assumeRole, fromState }, state, 'Fn');
    const logged = info.mock.calls.map((call) => String(call[0]));
    info.mockRestore();
    return { hinted, logged };
  }

  it('hints when the user did not ask, and stays SILENT when they declined', () => {
    const absent = hintedLines(undefined, true, STATE);
    expect(absent.hinted).toBe(true);
    expect(absent.logged.join('\n')).toContain('Re-run with --assume-role');
    const declined = hintedLines(false, true, STATE);
    expect(declined.hinted).toBe(false);
    expect(declined.logged.join('\n')).not.toContain('Re-run with --assume-role');
  });

  const expectSilent = (
    assumeRole: string | boolean | undefined,
    fromState: boolean,
    state: StackState | undefined
  ): void => {
    const { hinted, logged } = hintedLines(assumeRole, fromState, state);
    expect(hinted).toBe(false);
    expect(logged.join('\n')).not.toContain('Re-run with --assume-role');
  };

  it('never hints when the user DID ask, in either positive form', () => {
    expectSilent(true, true, STATE);
    expectSilent(EXPLICIT_ARN, true, STATE);
  });

  it('never hints without --from-state, whatever the flag says', () => {
    for (const assumeRole of [undefined, false, true, EXPLICIT_ARN]) {
      expectSilent(assumeRole, false, STATE);
    }
  });

  it('never hints without a state record, even under --from-state', () => {
    expectSilent(undefined, true, undefined);
  });

  it('the handler delegates the whole decision to the helper', () => {
    const source = readLocalInvokeSource();
    // The regex tolerates only lines starting `//`, so a restored guard cannot hide behind a
    // trailing comment.
    expect(
      source,
      'the handler re-decides before calling maybeSuggestAssumeRole, or no longer calls it'
    ).toMatch(
      /\}\s*else\s*\{\n(?:\s*\/\/[^\n]*\n)*\s*maybeSuggestAssumeRole\(options, stateForRoleHint, lambda\.logicalId\);\n\s*\}/
    );
    expect(
      [...source.matchAll(/maybeSuggestAssumeRole\(/g)],
      'maybeSuggestAssumeRole gained or lost a call site; it must have exactly one, ' +
        'in the final arm of the assume-role chain'
    ).toHaveLength(2);
    expect(
      [...source.matchAll(/suggestAssumeRoleFromState\(/g)],
      'suggestAssumeRoleFromState gained or lost a call site; it must have exactly one, ' +
        'inside maybeSuggestAssumeRole, or a second arm can emit the hint unchecked'
    ).toHaveLength(2);
  });
});
