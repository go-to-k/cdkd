import type { Command } from 'commander';
import { describe, expect, it } from 'vite-plus/test';
import { createLocalStateProvider as createCdkLocalStateProvider } from 'cdk-local';
import { createLocalStartCloudFrontCommand } from '../../../src/cli/commands/local-start-cloudfront.js';
import { cdkdExtraStateProviders } from '../../../src/cli/commands/local-state-source.js';
import { S3LocalStateProvider } from '../../../src/local/s3-local-state-provider.js';

describe('createLocalStartCloudFrontCommand', () => {
  const cmd = createLocalStartCloudFrontCommand();
  cmd.action(() => {});

  it('registers the start-cloudfront subcommand name', () => {
    expect(cmd.name()).toBe('start-cloudfront');
  });

  it('accepts a single optional positional target (not variadic)', () => {
    const args = cmd.registeredArguments.map((a) => a.name());
    expect(args).toEqual(['target']);
    expect(cmd.registeredArguments[0]?.variadic).toBe(false);
    expect(cmd.registeredArguments[0]?.required).toBe(false);
  });

  it('inherits the cloudfront-specific options from cdk-local', () => {
    const longs = cmd.options.map((o) => o.long);
    expect(longs).toContain('--port');
    expect(longs).toContain('--host');
    expect(longs).toContain('--origin');
    expect(longs).toContain('--kvs-file');
    expect(longs).toContain('--tls');
    expect(longs).toContain('--tls-cert');
    expect(longs).toContain('--tls-key');
    expect(longs).toContain('--watch');
    expect(longs).toContain('--env-vars');
  });

  it("inherits cdk-local's CFn state-source flags (Function URL + deployed-S3 origins, #380)", () => {
    const longs = cmd.options.map((o) => o.long);
    expect(longs).toContain('--from-cfn-stack');
    expect(longs).toContain('--stack-region');
    expect(longs).toContain('--assume-role');
  });

  it("declares cdkd's S3-backed state-source options (#766, via cdk-local#426 seam)", () => {
    const longs = cmd.options.map((o) => o.long);
    expect(longs).toContain('--from-state');
    expect(longs).toContain('--state-bucket');
    expect(longs).toContain('--state-prefix');
  });

  it('defaults --from-state to false and --state-prefix to "cdkd"', () => {
    expect(cmd.options.find((o) => o.long === '--from-state')?.defaultValue).toBe(false);
    expect(cmd.options.find((o) => o.long === '--state-prefix')?.defaultValue).toBe('cdkd');
  });

  it('defaults --port to "0" and --host to "127.0.0.1"', () => {
    expect(cmd.options.find((o) => o.long === '--port')?.defaultValue).toBe('0');
    expect(cmd.options.find((o) => o.long === '--host')?.defaultValue).toBe('127.0.0.1');
  });

  it('parses --tls as a boolean flag (no value)', () => {
    const fresh = createLocalStartCloudFrontCommand();
    fresh.action(() => {});
    const parsed = fresh.parse(['My/Dist', '--tls'], { from: 'user' });
    expect(parsed.opts().tls).toBe(true);
  });

  it('parses --origin as a repeatable flag that builds an array', () => {
    const fresh = createLocalStartCloudFrontCommand();
    fresh.action(() => {});
    const parsed = fresh.parse(
      ['My/Dist', '--origin', 'O1=./dist', '--origin', 'O2=./admin'],
      { from: 'user' }
    );
    expect(parsed.opts().origin).toEqual(['O1=./dist', 'O2=./admin']);
  });

  it('parses --port <port>', () => {
    const fresh = createLocalStartCloudFrontCommand();
    fresh.action(() => {});
    const parsed = fresh.parse(['My/Dist', '--port', '8080'], { from: 'user' });
    expect(parsed.opts().port).toBe('8080');
  });
});

describe('start-cloudfront honors --from-state (#2600)', () => {
  function parsed(argv: string[]): Command {
    const cmd = createLocalStartCloudFrontCommand();
    cmd.action(() => {});
    cmd.exitOverride();
    cmd.configureOutput({ writeErr: () => {} });
    cmd.parse(['My/Dist', ...argv], { from: 'user' });
    return cmd;
  }

  it('accepts --from-state with its companion flags', () => {
    const cmd = parsed(['--from-state', '--state-bucket', 'my-bucket', '--state-prefix', 'p']);
    expect(cmd.opts()).toMatchObject({
      fromState: true,
      stateBucket: 'my-bucket',
      statePrefix: 'p',
    });
  });

  it('no longer marks the flags unsupported in --help', () => {
    const cmd = createLocalStartCloudFrontCommand();
    for (const long of ['--from-state', '--state-bucket', '--state-prefix']) {
      const option = cmd.options.find((o) => o.long === long);
      expect(option, `${long} is no longer declared`).toBeDefined();
      expect(option?.description).not.toContain('not supported');
    }
  });

  it("selects cdkd's S3 provider from the parsed bag, through cdk-local's dispatcher", () => {
    const cmd = parsed(['--from-state', '--state-bucket', 'my-bucket', '--state-prefix', 'p']);
    const provider = createCdkLocalStateProvider(
      cmd.opts() as never,
      'MyStack',
      'us-east-1',
      cdkdExtraStateProviders
    );
    expect(provider).toBeInstanceOf(S3LocalStateProvider);
    expect((provider as unknown as { opts: unknown }).opts).toMatchObject({
      stateBucket: 'my-bucket',
      statePrefix: 'p',
    });
    provider?.dispose();
  });

  it('keeps --from-state and --from-cfn-stack mutually exclusive', () => {
    const cmd = parsed(['--from-state', '--from-cfn-stack', 'MyStack']);
    expect(() =>
      createCdkLocalStateProvider(cmd.opts() as never, 'MyStack', 'us-east-1', cdkdExtraStateProviders)
    ).toThrow(/mutually exclusive/);
  });
});
