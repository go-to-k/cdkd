import { describe, expect, it } from 'vite-plus/test';
import { createLocalRunTaskCommand } from '../../../src/cli/commands/local-run-task.js';

describe('createLocalRunTaskCommand', () => {
  // `cmd.parse([...])` runs the registered `.action(handler)` body. The
  // handler calls `resolveApp(undefined)` -> throws -> withErrorHandling
  // catches and calls `process.exit(1)`. Stub the action to a no-op so
  // parse() exercises only Commander's option parser. Tests assert on
  // `parsed.opts()` which Commander populates BEFORE invoking the action.
  // Global belt-and-braces against the unhandled-rejection -> Node 24
  // worker leak lives in `tests/setup.ts`.
  //
  // EVERY instance gets the stub, including the fresh ones below. An unstubbed
  // `parse()` starts the real async handler and returns without awaiting it,
  // so its `No CDK app specified` console.error lands ~100 ms after the test
  // ends. When that is after the file's last test, the write races the
  // worker's RPC teardown, and vitest fails an all-green run with
  // `Closing rpc while "onUserConsoleLog" was pending` (go-to-k/cdkd#5099).
  const parseOnlyCommand = (): ReturnType<typeof createLocalRunTaskCommand> => {
    const command = createLocalRunTaskCommand();
    command.action(() => {});
    return command;
  };
  const cmd = parseOnlyCommand();

  it('registers the run-task subcommand name', () => {
    expect(cmd.name()).toBe('run-task');
  });

  it('requires a positional target argument', () => {
    const args = cmd.registeredArguments.map((a) => a.name());
    expect(args).toEqual(['target']);
  });

  it('declares the documented options', () => {
    const longs = cmd.options.map((o) => o.long);
    expect(longs).toContain('--cluster');
    expect(longs).toContain('--env-vars');
    expect(longs).toContain('--container-host');
    expect(longs).toContain('--assume-task-role');
    expect(longs).toContain('--no-pull');
    expect(longs).toContain('--platform');
    expect(longs).toContain('--keep-running');
    expect(longs).toContain('--detach');
    expect(longs).toContain('--json');
  });

  it('defaults --cluster to cdkd-local and --container-host to 127.0.0.1', () => {
    const cluster = cmd.options.find((o) => o.long === '--cluster');
    expect(cluster?.defaultValue).toBe('cdkd-local');
    const host = cmd.options.find((o) => o.long === '--container-host');
    expect(host?.defaultValue).toBe('127.0.0.1');
  });

  it('parses --assume-task-role as optional-arg form', () => {
    const o = cmd.options.find((o) => o.long === '--assume-task-role');
    expect(o).toBeDefined();
    expect(o?.optional).toBe(true);
  });

  it('parses bare --assume-task-role as boolean true', () => {
    const parsed = cmd.parse(['TD', '--assume-task-role'], { from: 'user' });
    expect(parsed.opts().assumeTaskRole).toBe(true);
  });

  it('parses --assume-task-role <arn> as the ARN string', () => {
    const parsed = cmd.parse(
      ['TD', '--assume-task-role', 'arn:aws:iam::123:role/foo'],
      { from: 'user' }
    );
    expect(parsed.opts().assumeTaskRole).toBe('arn:aws:iam::123:role/foo');
  });

  it('parses --no-pull as pull=false', () => {
    const parsed = cmd.parse(['TD', '--no-pull'], { from: 'user' });
    expect(parsed.opts().pull).toBe(false);
  });

  it('declares the --from-state and --stack-region options (issue #264)', () => {
    const longs = cmd.options.map((o) => o.long);
    expect(longs).toContain('--from-state');
    expect(longs).toContain('--stack-region');
    expect(longs).toContain('--state-bucket');
    expect(longs).toContain('--state-prefix');
  });

  it('parses --from-state as fromState=true', () => {
    const fresh = parseOnlyCommand();
    const parsed = fresh.parse(['TD', '--from-state'], { from: 'user' });
    expect(parsed.opts().fromState).toBe(true);
  });

  it('defaults --from-state to false', () => {
    const fresh = parseOnlyCommand();
    const parsed = fresh.parse(['TD'], { from: 'user' });
    expect(parsed.opts().fromState).toBe(false);
  });

  it('parses --stack-region <region> as stackRegion=<region>', () => {
    const fresh = parseOnlyCommand();
    const parsed = fresh.parse(['TD', '--stack-region', 'us-west-2'], {
      from: 'user',
    });
    expect(parsed.opts().stackRegion).toBe('us-west-2');
  });
});
