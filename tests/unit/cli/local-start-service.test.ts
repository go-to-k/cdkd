import { CommanderError } from 'commander';
import { describe, expect, it } from 'vite-plus/test';
import {
  createLocalStartServiceCommand,
  serviceStrategy,
} from '../../../src/cli/commands/local-start-service.js';
import { LocalStartServiceError } from '../../../src/utils/error-handler.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';

describe('createLocalStartServiceCommand', () => {
  const cmd = createLocalStartServiceCommand();
  cmd.action(() => {});

  it('registers the start-service subcommand name', () => {
    expect(cmd.name()).toBe('start-service');
  });

  it('accepts one or more positional target arguments (variadic)', () => {
    const args = cmd.registeredArguments.map((a) => a.name());
    expect(args).toEqual(['targets']);
    expect(cmd.registeredArguments[0]?.variadic).toBe(true);
  });

  it('declares the documented options', () => {
    const longs = cmd.options.map((o) => o.long);
    expect(longs).toContain('--cluster');
    expect(longs).toContain('--env-vars');
    expect(longs).toContain('--container-host');
    expect(longs).toContain('--assume-task-role');
    expect(longs).toContain('--no-pull');
    expect(longs).toContain('--platform');
    expect(longs).toContain('--max-tasks');
    expect(longs).toContain('--restart-policy');
    expect(longs).toContain('--from-state');
    expect(longs).toContain('--stack-region');
  });

  it('inherits the start-service-specific options from addStartServiceSpecificOptions', () => {
    const longs = cmd.options.map((o) => o.long);
    expect(longs).toContain('--host-port');
    expect(longs).toContain('--watch');
  });

  it('defaults --watch to false (opt-in hot reload)', () => {
    const opt = cmd.options.find((o) => o.long === '--watch');
    expect(opt?.defaultValue).toBe(false);
  });

  it('does NOT declare --detach (services are long-running)', () => {
    const longs = cmd.options.map((o) => o.long);
    expect(longs).not.toContain('--detach');
  });

  it('does NOT declare --keep-running (replicas are recycled by the runner)', () => {
    const longs = cmd.options.map((o) => o.long);
    expect(longs).not.toContain('--keep-running');
  });

  it('defaults --max-tasks to 3', () => {
    const opt = cmd.options.find((o) => o.long === '--max-tasks');
    expect(opt?.defaultValue).toBe(3);
  });

  it("defaults --restart-policy to 'on-failure'", () => {
    const opt = cmd.options.find((o) => o.long === '--restart-policy');
    expect(opt?.defaultValue).toBe('on-failure');
  });

  it('parses --max-tasks <n> as a positive integer', () => {
    const fresh = createLocalStartServiceCommand();
    fresh.action(() => {});
    const parsed = fresh.parse(['Svc', '--max-tasks', '5'], { from: 'user' });
    expect(parsed.opts().maxTasks).toBe(5);
  });

  it('parses --restart-policy values', () => {
    const fresh = createLocalStartServiceCommand();
    fresh.action(() => {});
    const parsed = fresh.parse(['Svc', '--restart-policy', 'always'], {
      from: 'user',
    });
    expect(parsed.opts().restartPolicy).toBe('always');
  });

  /**
   * Commander matches cdk-local's `InvalidArgumentError` on `code`, not `instanceof`; with
   * `exitOverride()`, `parse()` throws a `CommanderError` instead of exiting.
   */
  function parseRejection(args: string[]): CommanderError {
    const fresh = createLocalStartServiceCommand();
    fresh.action(() => {});
    fresh.exitOverride();
    fresh.configureOutput({ writeErr: () => {}, writeOut: () => {} });
    try {
      fresh.parse(args, { from: 'user' });
    } catch (err) {
      expect(err).toBeInstanceOf(CommanderError);
      expect((err as CommanderError).code).toBe('commander.invalidArgument');
      return err as CommanderError;
    }
    throw new Error(`expected parse(${JSON.stringify(args)}) to reject`);
  }

  it('rejects --max-tasks=0 (positive-integer constraint)', () => {
    expect(parseRejection(['Svc', '--max-tasks', '0']).message).toMatch(
      /option '--max-tasks <n>' argument '0' is invalid\. --max-tasks must be a positive integer/
    );
  });

  it('rejects invalid --restart-policy values', () => {
    expect(parseRejection(['Svc', '--restart-policy', 'forever']).message).toMatch(
      /argument 'forever' is invalid\. --restart-policy must be one of/
    );
  });

  it('parses --no-pull as pull=false (Commander auto-negation)', () => {
    const fresh = createLocalStartServiceCommand();
    fresh.action(() => {});
    const parsed = fresh.parse(['Svc', '--no-pull'], { from: 'user' });
    expect(parsed.opts().pull).toBe(false);
  });

  it('accepts --max-tasks at the subnet-allocator cap (83)', () => {
    const fresh = createLocalStartServiceCommand();
    fresh.action(() => {});
    const parsed = fresh.parse(['Svc', '--max-tasks', '83'], { from: 'user' });
    expect(parsed.opts().maxTasks).toBe(83);
  });

  it('rejects --max-tasks above the subnet-allocator cap (84)', () => {
    expect(parseRejection(['Svc', '--max-tasks', '84']).message).toMatch(
      /--max-tasks 84 exceeds the per-replica link-local \/24 subnet allocator's range \(83\)/
    );
  });

  it('rejects --max-tasks 100 (PR #504 review canonical case)', () => {
    expect(parseRejection(['Svc', '--max-tasks', '100']).message).toMatch(
      /--max-tasks 100 exceeds.*83/
    );
  });
});

describe('serviceStrategy (engine plumbing for runEcsServiceEmulator)', () => {
  it('declares the picker text + noun the engine surfaces in TTY mode', () => {
    const strategy = serviceStrategy();
    expect(strategy.pickerMessage).toMatch(/Select.*ECS services/i);
    expect(strategy.pickerNoun).toBe('ECS services');
  });

  it("onMissing throws LocalStartServiceError carrying cdkd's branded CLI name", () => {
    const strategy = serviceStrategy();
    const err = strategy.onMissing();
    expect(err).toBeInstanceOf(LocalStartServiceError);
    expect(err.message).toMatch(/start-service requires at least one <target>/);
  });

  it('declares an empty lbPortOverrides (no listener ports for start-service)', () => {
    const strategy = serviceStrategy();
    expect(strategy.lbPortOverrides).toEqual({});
  });

  it('opts into --watch via supportsWatch: true', () => {
    const strategy = serviceStrategy();
    expect(strategy.supportsWatch).toBe(true);
  });

  it('resolveBoots maps each chosen target to a ServiceBoot with no front-door', () => {
    const strategy = serviceStrategy();
    const stacks: StackInfo[] = [];
    const out = strategy.resolveBoots(stacks, ['MyStack:Orders', 'MyStack:Web']);
    expect(out.boots).toEqual([{ target: 'MyStack:Orders' }, { target: 'MyStack:Web' }]);
    expect(out.warnings).toEqual([]);
    expect(out.frontDoor).toBeUndefined();
  });

  it('resolveBoots preserves target order (peer-discovery boot order is producer-first)', () => {
    const strategy = serviceStrategy();
    const out = strategy.resolveBoots(
      [],
      ['Stack:Producer', 'Stack:Middle', 'Stack:Consumer']
    );
    expect(out.boots.map((b) => b.target)).toEqual([
      'Stack:Producer',
      'Stack:Middle',
      'Stack:Consumer',
    ]);
  });

  it('resolveBoots on an empty target list returns empty boots + empty warnings', () => {
    const strategy = serviceStrategy();
    const out = strategy.resolveBoots([], []);
    expect(out.boots).toEqual([]);
    expect(out.warnings).toEqual([]);
  });
});
