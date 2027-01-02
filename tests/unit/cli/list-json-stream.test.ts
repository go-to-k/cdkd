import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { parse as parseYaml } from 'yaml';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';

/** The logger is deliberately unmocked: the defect is which `console` method it picks. */

const mockSynthesize = vi.fn();
vi.mock('../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(() => ({
    synthesize: mockSynthesize,
  })),
}));

const mockResolveApp = vi.fn();
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveApp: (cliApp?: string) => mockResolveApp(cliApp),
}));

const mockStsSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({
    send: mockStsSend,
    destroy: vi.fn(),
  })),
  AssumeRoleCommand: vi.fn((input: unknown) => ({ input })),
}));

import { createListCommand } from '../../../src/cli/commands/list.js';
import { getLogger, releaseStdoutForPayload } from '../../../src/utils/logger.js';
import { resetAwsClientDefaults } from '../../../src/utils/aws-client-defaults.js';

function makeStack(overrides: Partial<StackInfo> & { stackName: string }): StackInfo {
  return {
    artifactId: overrides.stackName,
    displayName: overrides.displayName ?? overrides.stackName,
    template: { Resources: {} },
    dependencyNames: [], dependencyIds: [],
    region: 'us-east-1',
    account: '111111111111',
    ...overrides,
  } as StackInfo;
}

interface Streams {
  stdout: string;
  stderr: string;
  error: unknown;
}

async function runList(args: string[]): Promise<Streams> {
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
  const consoleSpies = [
    vi.spyOn(console, 'log').mockImplementation(toFd1),
    vi.spyOn(console, 'info').mockImplementation(toFd1),
    vi.spyOn(console, 'debug').mockImplementation(toFd1),
    vi.spyOn(console, 'warn').mockImplementation(toFd2),
    vi.spyOn(console, 'error').mockImplementation(toFd2),
  ];

  let error: unknown;
  try {
    const cmd = createListCommand();
    cmd.exitOverride();
    await cmd.parseAsync(args, { from: 'user' });
  } catch (e) {
    error = e;
  } finally {
    for (const spy of consoleSpies) spy.mockRestore();
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
  return { stdout: out.join(''), stderr: err.join(''), error };
}

const CHATTER = 'Bundling asset MyStack/MyFunction/Code/Stage...';
const ROLE_ARN = 'arn:aws:iam::111122223333:role/cdkd-json-stream-reader';
const ASSUMED_LINE = `Assumed role ${ROLE_ARN}`;

describe('list keeps stdout to the payload in every mode (issues #2280, #2410)', () => {
  let envBefore: Record<string, string | undefined>;

  beforeEach(() => {
    mockSynthesize.mockReset();
    mockResolveApp.mockReset().mockReturnValue('node app.js');
    mockStsSend.mockReset().mockResolvedValue({
      Credentials: {
        AccessKeyId: 'AKIA_LANE2280_TEST',
        SecretAccessKey: 'secret-lane2280-test',
        SessionToken: 'token-lane2280-test',
        Expiration: new Date('2030-01-01T00:00:00.000Z'),
      },
    });
    envBefore = {
      AWS_ACCESS_KEY_ID: process.env['AWS_ACCESS_KEY_ID'],
      AWS_SECRET_ACCESS_KEY: process.env['AWS_SECRET_ACCESS_KEY'],
      AWS_SESSION_TOKEN: process.env['AWS_SESSION_TOKEN'],
    };
    mockSynthesize.mockResolvedValue({
      stacks: [makeStack({ stackName: 'MyStack' })],
    });
  });

  afterEach(() => {
    // The real `applyRoleArnIfSet` publishes credentials process-wide; reset so later cases do not
    // inherit them.
    resetAwsClientDefaults();
    for (const [k, v] of Object.entries(envBefore)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    releaseStdoutForPayload();
    getLogger().setLevel('info');
  });

  it('--long --json with synth chatter leaves stdout a single JSON document', async () => {
    mockSynthesize.mockImplementation(async () => {
      getLogger().child('AppExecutor').info(CHATTER);
      return { stacks: [makeStack({ stackName: 'MyStack' })] };
    });

    const { stdout, stderr, error } = await runList(['--long', '--json']);

    expect(error).toBeUndefined();
    const payload = JSON.parse(stdout) as Array<{ id: string; name: string }>;
    expect(payload).toEqual([
      {
        id: 'MyStack',
        name: 'MyStack',
        environment: { account: '111111111111', region: 'us-east-1' },
      },
    ]);

    expect(stderr).toContain(CHATTER);
    expect(stdout).not.toContain(CHATTER);
  });

  it('--long --json --role-arn moves the real role-assumption notice to stderr', async () => {
    const { stdout, stderr, error } = await runList([
      '--long',
      '--json',
      '--role-arn',
      ROLE_ARN,
    ]);

    expect(error).toBeUndefined();
    expect(() => JSON.parse(stdout)).not.toThrow();
    expect(stderr).toContain(ASSUMED_LINE);
    expect(stdout).not.toContain(ASSUMED_LINE);
  });

  it('--long WITHOUT --json leaves stdout a single YAML document (issue #2410)', async () => {
    mockSynthesize.mockImplementation(async () => {
      getLogger().child('AppExecutor').info(CHATTER);
      return { stacks: [makeStack({ stackName: 'MyStack' })] };
    });

    const { stdout, stderr, error } = await runList(['--long']);

    expect(error).toBeUndefined();
    expect(parseYaml(stdout)).toEqual([
      {
        id: 'MyStack',
        name: 'MyStack',
        environment: { account: '111111111111', region: 'us-east-1' },
      },
    ]);

    expect(stdout.startsWith('- id:')).toBe(true);

    expect(stderr).toContain(CHATTER);
    expect(stdout).not.toContain(CHATTER);
  });

  it('default mode leaves stdout to the display ids alone (issue #2410)', async () => {
    mockSynthesize.mockImplementation(async () => {
      getLogger().child('AppExecutor').info(CHATTER);
      return {
        stacks: [makeStack({ stackName: 'MyStack' }), makeStack({ stackName: 'OtherStack' })],
      };
    });

    const { stdout, stderr, error } = await runList([]);

    expect(error).toBeUndefined();
    expect(stdout).toBe('MyStack\nOtherStack\n');

    expect(stderr).toContain(CHATTER);
    expect(stdout).not.toContain(CHATTER);
  });

  it('--show-dependencies WITHOUT --long leaves stdout a single YAML document', async () => {
    mockSynthesize.mockImplementation(async () => {
      getLogger().child('AppExecutor').info(CHATTER);
      return { stacks: [makeStack({ stackName: 'MyStack' })] };
    });

    const { stdout, stderr, error } = await runList(['--show-dependencies']);

    expect(error).toBeUndefined();
    expect(parseYaml(stdout)).toEqual([{ id: 'MyStack', dependencies: [] }]);

    expect(stderr).toContain(CHATTER);
    expect(stdout).not.toContain(CHATTER);
  });

  it('warnings land on stderr exactly once and never on stdout, payload untouched', async () => {
    const WARN_LINE = 'lane2410-list-warn-control';
    const DIRECT_LINE = 'lane2410-list-direct-stderr-control';
    mockSynthesize.mockImplementation(async () => {
      getLogger().child('AppExecutor').warn(WARN_LINE);
      process.stderr.write(`${DIRECT_LINE}\n`);
      return { stacks: [makeStack({ stackName: 'MyStack' })] };
    });

    const { stdout, stderr, error } = await runList(['--region', 'us-east-1']);

    expect(error).toBeUndefined();

    expect(stdout).toBe('MyStack\n');
    expect(stderr).not.toContain('MyStack');

    expect(stderr.split(WARN_LINE).length - 1).toBe(1);
    expect(stdout).not.toContain(WARN_LINE);

    expect(stderr.split(DIRECT_LINE).length - 1).toBe(1);
    expect(stdout).not.toContain(DIRECT_LINE);

  });
});
