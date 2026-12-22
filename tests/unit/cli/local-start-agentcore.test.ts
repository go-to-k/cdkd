import { describe, expect, it } from 'vite-plus/test';
import { createLocalStartAgentCoreCommand } from '../../../src/cli/commands/local-start-agentcore.js';

describe('createLocalStartAgentCoreCommand', () => {
  const cmd = createLocalStartAgentCoreCommand();
  cmd.action(() => {});

  it('registers the start-agentcore subcommand name', () => {
    expect(cmd.name()).toBe('start-agentcore');
  });

  it('accepts a single optional positional target (not variadic)', () => {
    const args = cmd.registeredArguments.map((a) => a.name());
    expect(args).toEqual(['target']);
    expect(cmd.registeredArguments[0]?.variadic).toBe(false);
    expect(cmd.registeredArguments[0]?.required).toBe(false);
  });

  it('inherits the agentcore-specific options from cdk-local', () => {
    const longs = cmd.options.map((o) => o.long);
    expect(longs).toContain('--port');
    expect(longs).toContain('--host');
    expect(longs).toContain('--session-id');
    expect(longs).toContain('--bearer-token');
    expect(longs).toContain('--no-verify-auth');
    expect(longs).toContain('--sigv4');
    expect(longs).toContain('--watch');
    expect(longs).toContain('--env-vars');
    expect(longs).toContain('--timeout');
    expect(longs).toContain('--assume-role');
    expect(longs).toContain('--ecr-role-arn');
  });

  it('inherits cdk-local CFn state-source flags (--from-cfn-stack / --stack-region)', () => {
    const longs = cmd.options.map((o) => o.long);
    expect(longs).toContain('--from-cfn-stack');
    expect(longs).toContain('--stack-region');
  });

  it('declares the cdkd S3-backed state-source options (issue #766)', () => {
    const longs = cmd.options.map((o) => o.long);
    expect(longs).toContain('--from-state');
    expect(longs).toContain('--state-bucket');
    expect(longs).toContain('--state-prefix');
  });

  it('defaults --from-state to false', () => {
    const opt = cmd.options.find((o) => o.long === '--from-state');
    expect(opt?.defaultValue).toBe(false);
  });

  it("defaults --state-prefix to 'cdkd'", () => {
    const opt = cmd.options.find((o) => o.long === '--state-prefix');
    expect(opt?.defaultValue).toBe('cdkd');
  });

  it('parses --from-state as a flag (no value)', () => {
    const fresh = createLocalStartAgentCoreCommand();
    fresh.action(() => {});
    const parsed = fresh.parse(['My/Agent', '--from-state'], { from: 'user' });
    expect(parsed.opts().fromState).toBe(true);
  });

  it('parses --state-bucket <bucket>', () => {
    const fresh = createLocalStartAgentCoreCommand();
    fresh.action(() => {});
    const parsed = fresh.parse(['My/Agent', '--state-bucket', 'my-bucket'], {
      from: 'user',
    });
    expect(parsed.opts().stateBucket).toBe('my-bucket');
  });
});
