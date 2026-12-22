import { Command, Option } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { createLocalCommand } from '../../../src/cli/commands/local-invoke.js';
import { regionOption } from '../../../src/cli/options.js';
import { adoptRegionFlag } from '../../../src/cli/region-options.js';

const SHIMS = [
  'start-service',
  'start-alb',
  'start-cloudfront',
  'start-agentcore',
  'start-web-function',
  'start-microvm',
] as const;

function localTree(): Command {
  const local = createLocalCommand();
  for (const sub of local.commands) sub.action(() => {});
  return local;
}

function parseOpts(name: string, argv: string[]): Record<string, unknown> {
  const local = localTree();
  local.parse([name, ...argv], { from: 'user' });
  const sub = local.commands.find((c) => c.name() === name);
  if (!sub) throw new Error(`no such subcommand: ${name}`);
  return sub.opts();
}

describe('cdkd local start-*: --region is folded before cdk-local sees it (#2522)', () => {
  const saved = { region: process.env['AWS_REGION'], def: process.env['AWS_DEFAULT_REGION'] };
  beforeEach(() => {
    delete process.env['AWS_REGION'];
    delete process.env['AWS_DEFAULT_REGION'];
  });
  afterEach(() => {
    if (saved.region === undefined) delete process.env['AWS_REGION'];
    else process.env['AWS_REGION'] = saved.region;
    if (saved.def === undefined) delete process.env['AWS_DEFAULT_REGION'];
    else process.env['AWS_DEFAULT_REGION'] = saved.def;
    vi.restoreAllMocks();
  });

  it.each(SHIMS)('%s folds --region to its canonical spelling', (name) => {
    // Use CN-NORTH-1: us-east-1 is the fallback region, so it would pass even if the flag value
    // were dropped.
    expect(parseOpts(name, ['--region', 'CN-NORTH-1']).region).toBe('cn-north-1');
  });

  it.each(SHIMS)('%s folds --stack-region and keeps the RAW spelling beside it', (name) => {
    const opts = parseOpts(name, ['--stack-region', 'AP-NORTHEAST-1']);
    expect(opts.stackRegion).toBe('ap-northeast-1');
    expect(opts.rawStackRegion).toBe('AP-NORTHEAST-1');
  });

  it.each(SHIMS)('%s leaves an absent --region absent rather than inventing one', (name) => {
    const opts = parseOpts(name, []);
    expect(opts.region).toBeUndefined();
    expect(opts.stackRegion).toBeUndefined();
    expect(opts.rawStackRegion).toBeUndefined();
  });

  it.each(SHIMS)('%s folds the AWS_REGION / AWS_DEFAULT_REGION env vars too', (name) => {
    process.env['AWS_REGION'] = 'CN-NORTH-1';
    process.env['AWS_DEFAULT_REGION'] = 'CN-NORTH-1';
    parseOpts(name, []);
    expect(process.env['AWS_REGION']).toBe('cn-north-1');
    expect(process.env['AWS_DEFAULT_REGION']).toBe('cn-north-1');
  });

  it.each(SHIMS)('%s shows cdkd\'s --region in --help, like every other cdkd command', (name) => {
    const sub = localTree().commands.find((c) => c.name() === name);
    const region = sub?.options.find((option) => option.long === '--region');
    expect(region, `${name} lost its --region option entirely`).toBeDefined();
    expect(region?.description).toBe(regionOption.description);
    expect(region?.hidden).toBeFalsy();
    expect(sub?.helpInformation()).toMatch(/--region <region>/);
    expect(sub?.options.filter((option) => option.long === '--region')).toHaveLength(1);
  });

  it.each(SHIMS)('%s prints no deprecation warning when --region is passed (#6504)', (name) => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const opts = parseOpts(name, ['--region', 'cn-north-1']);
    expect(opts['region']).toBe('cn-north-1');
    const written = stderr.mock.calls.map((call) => String(call[0])).join('');
    expect(written).not.toMatch(/deprecat/i);
  });
});

describe('adoptRegionFlag in isolation', () => {
  const savedEnv = { region: process.env['AWS_REGION'], def: process.env['AWS_DEFAULT_REGION'] };
  beforeEach(() => {
    delete process.env['AWS_REGION'];
    delete process.env['AWS_DEFAULT_REGION'];
  });
  afterEach(() => {
    if (savedEnv.region === undefined) delete process.env['AWS_REGION'];
    else process.env['AWS_REGION'] = savedEnv.region;
    if (savedEnv.def === undefined) delete process.env['AWS_DEFAULT_REGION'];
    else process.env['AWS_DEFAULT_REGION'] = savedEnv.def;
    vi.restoreAllMocks();
  });

  function shim(inherited?: Option): Command {
    const cmd = new Command('probe')
      .argument('[target]')
      .addOption(new Option('--stack-region <region>', 'upstream stack region'));
    if (inherited) cmd.addOption(inherited);
    adoptRegionFlag(cmd);
    cmd.action(() => {});
    return cmd;
  }

  it('adopts the flag on a command that inherits NO --region', () => {
    const cmd = shim();
    const region = cmd.options.filter((option) => option.long === '--region');
    expect(region).toHaveLength(1);
    expect(region[0]?.description).toBe(regionOption.description);
    cmd.parse(['--region', 'CN-NORTH-1'], { from: 'user' });
    expect(cmd.opts()['region']).toBe('cn-north-1');
  });

  it("clears an inherited --region's DEFAULT, so it cannot masquerade as user input", () => {
    const cmd = shim(new Option('--region <region>', 'upstream').default('US-WEST-2'));
    cmd.parse([], { from: 'user' });
    expect(cmd.opts()['region']).toBeUndefined();
    expect(cmd.getOptionValueSource('region')).toBeUndefined();
    // The options bag reaches cdk-local by reference, so `region` must be absent, not an own
    // `undefined` key.
    expect(Object.hasOwn(cmd.opts(), 'region')).toBe(false);
  });

  it('removes the inherited listener, so one --region does not fire two handlers', () => {
    const cmd = shim(new Option('--region <region>', 'upstream'));
    const emitter = cmd as unknown as { listenerCount(event: string): number };
    expect(emitter.listenerCount('option:region')).toBe(1);
  });

  it('removes the inherited ENV listener too, not just the flag one', () => {
    const cmd = shim(new Option('--region <region>', 'upstream').env('UPSTREAM_REGION'));
    const emitter = cmd as unknown as { listenerCount(event: string): number };
    expect(emitter.listenerCount('optionEnv:region')).toBe(0);
  });

  it.each(SHIMS)('%s carries exactly one option:region listener', (name) => {
    const sub = localTree().commands.find((c) => c.name() === name);
    const emitter = sub as unknown as { listenerCount(event: string): number };
    expect(emitter.listenerCount('option:region')).toBe(1);
  });

  it('leaves an already-canonical spelling byte-identical', () => {
    const cmd = shim();
    cmd.action(() => {});
    cmd.parse(['--region', 'ap-northeast-1', '--stack-region', 'eu-west-1'], { from: 'user' });
    expect(cmd.opts()['region']).toBe('ap-northeast-1');
    expect(cmd.opts()['stackRegion']).toBe('eu-west-1');
    expect(cmd.opts()['rawStackRegion']).toBe('eu-west-1');
  });
});
