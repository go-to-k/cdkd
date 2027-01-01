import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';

const mockSynthesize = vi.fn();
vi.mock('../../../src/synthesis/synthesizer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/synthesis/synthesizer.js')>();
  return {
    ...actual,
    Synthesizer: vi.fn(() => ({ synthesize: mockSynthesize })),
  };
});

const mockResolveApp = vi.fn();
// Spread importOriginal: a factory listing exports turns a new import into a TypeError that
// surfaces as empty stdout.
vi.mock('../../../src/cli/config-loader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/config-loader.js')>();
  return { ...actual, resolveApp: (cliApp?: string) => mockResolveApp(cliApp) };
});

import { createSynthCommand } from '../../../src/cli/commands/synth.js';
import { stageLoadError } from '../../../src/synthesis/failed-stages.js';
import { releaseStdoutForPayload } from '../../../src/utils/logger.js';

const templateFor = (name: string) =>
  ({ Resources: { [`R${name}`]: { Type: 'AWS::S3::Bucket' } } }) as const;

function makeStack(stackName: string, displayName?: string): StackInfo {
  return {
    artifactId: stackName,
    stackName,
    displayName: displayName ?? stackName,
    template: templateFor(stackName),
    dependencyNames: [], dependencyIds: [],
    region: 'eu-west-3',
    account: '111111111111',
  } as unknown as StackInfo;
}

interface Streams {
  stdout: string;
  stderr: string;
  error: unknown;
}

async function runSynth(args: string[]): Promise<Streams> {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    out.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    err.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stderr.write;
  const toFd1 = (line: unknown): void => void out.push(`${String(line)}\n`);
  const toFd2 = (line: unknown): void => void err.push(`${String(line)}\n`);
  const spies = [
    vi.spyOn(console, 'log').mockImplementation(toFd1),
    vi.spyOn(console, 'info').mockImplementation(toFd1),
    vi.spyOn(console, 'debug').mockImplementation(toFd1),
    vi.spyOn(console, 'warn').mockImplementation(toFd2),
    vi.spyOn(console, 'error').mockImplementation(toFd2),
  ];

  let error: unknown;
  try {
    const cmd = createSynthCommand();
    cmd.exitOverride();
    await cmd.parseAsync(args, { from: 'user' });
  } catch (e) {
    error = e;
  } finally {
    for (const spy of spies) spy.mockRestore();
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
  return { stdout: out.join(''), stderr: err.join(''), error };
}

const THREE = ['NetworkStack', 'DataStack', 'AppStack'];
const HINT = 'Supply a stack id';

beforeEach(() => {
  mockResolveApp.mockReturnValue('node app.js');
  mockSynthesize.mockResolvedValue({
    stacks: THREE.map((n) => makeStack(n)),
    assemblyDir: '/tmp/cdk.out',
  });
});

afterEach(() => {
  releaseStdoutForPayload();
  vi.clearAllMocks();
});

describe('synth stack selection (issue #3550)', () => {
  it('puts ONE selected stack template on stdout of a MULTI-stack app', async () => {
    const { stdout, error } = await runSynth(['DataStack']);
    expect(error).toBeUndefined();
    expect(stdout).toContain('RDataStack');
    expect(stdout).not.toContain('RAppStack');
    expect(stdout).not.toContain(HINT);
  });

  it('prints NO template and names the SELECTED ids when the selection is not one', async () => {
    const { stdout, stderr } = await runSynth(['Data*', 'App*']);
    expect(stdout).not.toContain('Resources:');
    const hintLine = (stdout + stderr).split('\n').find((l) => l.includes(HINT));
    expect(hintLine, 'no hint line emitted').toBeDefined();
    expect(hintLine!).toContain('DataStack');
    expect(hintLine!).toContain('AppStack');
    expect(hintLine!).not.toContain('NetworkStack');
  });

  it('checks annotations for the SELECTED stacks only', async () => {
    const withError = makeStack('BadStack');
    (withError as unknown as { messages: unknown[] }).messages = [
      { level: 'error', path: '/BadStack/Thing', message: 'boom' },
    ];
    mockSynthesize.mockResolvedValue({
      stacks: [makeStack('GoodStack'), withError],
      assemblyDir: '/tmp/cdk.out',
    });

    const selected = await runSynth(['GoodStack']);
    expect(selected.stdout).toContain('RGoodStack');
    expect(selected.stderr).not.toContain('boom');
    expect(selected.stderr).toContain('Found 1 of 2 stack(s)');

    const unselected = await runSynth([]);
    expect(unselected.stderr + unselected.stdout).toContain('boom');
    expect(unselected.stderr).toContain('Found errors');
  });

  it('refuses a ZERO-stack assembly rather than reporting success', async () => {
    mockSynthesize.mockResolvedValue({ stacks: [], assemblyDir: '/tmp/cdk.out' });
    const { stdout, stderr } = await runSynth([]);
    expect(stdout).not.toContain('Resources:');
    expect(stderr).toContain('No stacks found in assembly');
    expect(stderr).not.toContain('Synthesis complete');
  });

  it('keeps the bare-command behaviour: no template, hint listing everything', async () => {
    const { stdout, stderr } = await runSynth([]);
    expect(stdout).not.toContain('Resources:');
    expect(stdout + stderr).toContain(HINT);
  });

  it('still prints the template for a single-stack app with no argument', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [makeStack('OnlyStack')],
      assemblyDir: '/tmp/cdk.out',
    });
    const { stdout } = await runSynth([]);
    expect(stdout).toContain('ROnlyStack');
    expect(stdout).not.toContain(HINT);
  });

  it('fails with the synthesis error when a Stage failed to load (go-to-k/cdkd#3507)', async () => {
    mockSynthesize.mockRejectedValue(stageLoadError('MyStage', 'stage blew up'));

    const { stdout, stderr } = await runSynth(['MyStage/Api']);

    expect(stderr).toContain('Stage MyStage failed to load: stage blew up');
    expect(stdout).toBe('');
  });

  it('refuses a pattern matching nothing, naming what IS available', async () => {
    // Assert on stderr: withErrorHandling does not re-throw, so there is no rejection to catch.
    const { stdout, stderr } = await runSynth(['NoSuchStack']);
    expect(stderr).toContain('NoSuchStack');
    for (const n of THREE) expect(stderr).toContain(n);
    expect(stdout).not.toContain('Resources:');
  });

  it('selects by CDK display path, not only by physical name', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [makeStack('MyStage-Api', 'MyStage/Api'), makeStack('Other')],
      assemblyDir: '/tmp/cdk.out',
    });
    const { stdout, stderr } = await runSynth(['MyStage/Api']);
    expect(stderr).not.toContain('No stacks matching');
    expect(stdout).toContain('RMyStage-Api');
    expect(stdout).not.toContain('ROther');
  });

  it('tells the synthesizer it checks annotations itself (go-to-k/cdkd#5805)', async () => {
    await runSynth(['DataStack']);
    const passed = mockSynthesize.mock.calls[0]![0] as Record<string, unknown>;
    expect(passed['failedLookupsCheckedByCaller']).toBe(true);
  });

  it('forwards --no-lookups / --lookups, and nothing when neither is given (go-to-k/cdkd#6883)', async () => {
    const passed = (i: number) => mockSynthesize.mock.calls[i]![0] as Record<string, unknown>;
    await runSynth(['--no-lookups', 'DataStack']);
    await runSynth(['--lookups', 'DataStack']);
    await runSynth(['DataStack']);
    expect(passed(0)['lookups']).toBe(false);
    expect(passed(1)['lookups']).toBe(true);
    expect(passed(2)).not.toHaveProperty('lookups');
  });

  it('refuses a failed lookup no stack carries, whatever the selection', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: THREE.map((n) => makeStack(n)),
      assemblyDir: '/tmp/cdk.out',
      failedLookups: [{ key: 'ssm:k', error: 'AccessDenied' }],
    });
    const { stdout, stderr } = await runSynth(['DataStack', '--ignore-errors']);

    expect(stderr).toContain('Context lookup failed: ssm:k: AccessDenied');
    expect(stdout).not.toContain('Resources:');
  });

  it('does not refuse a failed lookup an unselected stack carries', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [
        makeStack('DataStack'),
        {
          ...makeStack('AppStack'),
          messages: [{ level: 'error', path: '/AppStack', message: 'AccessDenied' }],
        },
      ],
      assemblyDir: '/tmp/cdk.out',
      failedLookups: [{ key: 'ssm:k', error: 'AccessDenied' }],
    });
    const { stdout, stderr } = await runSynth(['DataStack']);

    expect(stderr).not.toContain('Context lookup failed');
    expect(stdout).toContain('RDataStack');
  });

  it('SYNTHESIZES THE WHOLE APP regardless of the selection', async () => {
    await runSynth(['DataStack']);
    expect(mockSynthesize).toHaveBeenCalledTimes(1);
    const passed = mockSynthesize.mock.calls[0]![0] as Record<string, unknown>;
    for (const key of Object.keys(passed)) {
      expect(key, `synthesis options carry a stack filter: ${key}`).not.toMatch(/stack/i);
    }
  });
});
