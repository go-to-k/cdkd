import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { parse as parseYaml } from 'yaml';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';

/** Do not mock the logger: the behavior under test is which console method it picks. */

const mockSynthesize = vi.fn();
vi.mock('../../../src/synthesis/synthesizer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/synthesis/synthesizer.js')>();
  return {
    ...actual,
    Synthesizer: vi.fn(() => ({
      synthesize: mockSynthesize,
    })),
  };
});

const mockResolveApp = vi.fn();
vi.mock('../../../src/cli/config-loader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/config-loader.js')>();
  return {
    ...actual,
    resolveApp: (cliApp?: string) => mockResolveApp(cliApp),
  };
});

const mockStsSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-sts')>()),
  STSClient: vi.fn(() => ({
    send: mockStsSend,
    destroy: vi.fn(),
  })),
  AssumeRoleCommand: vi.fn((input: unknown) => ({ input })),
}));

import { createSynthCommand } from '../../../src/cli/commands/synth.js';
import { getLogger, releaseStdoutForPayload } from '../../../src/utils/logger.js';
import { resetAwsClientDefaults } from '../../../src/utils/aws-client-defaults.js';

const TEMPLATE = {
  Resources: {
    Bucket2410: {
      Type: 'AWS::S3::Bucket',
      Properties: { BucketName: 'cdkd-lane2410-payload-bucket' },
    },
  },
  Outputs: {
    BucketName2410: { Value: { Ref: 'Bucket2410' } },
  },
} as const;

function makeStack(overrides: Partial<StackInfo> & { stackName: string }): StackInfo {
  return {
    artifactId: overrides.stackName,
    displayName: overrides.displayName ?? overrides.stackName,
    template: TEMPLATE,
    dependencyNames: [], dependencyIds: [],
    region: 'eu-west-3',
    account: '111111111111',
    ...overrides,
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
  const consoleSpies = [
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
    for (const spy of consoleSpies) spy.mockRestore();
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
  return { stdout: out.join(''), stderr: err.join(''), error };
}

const CHATTER = 'Bundling asset MyStack/MyFunction/Code/Stage...';
const ROLE_ARN = 'arn:aws:iam::111122223333:role/cdkd-lane2410-synth-reader';
const ASSUMED_LINE = `Assumed role ${ROLE_ARN}`;
const SUMMARY_MARKER = 'Synthesis complete!';
const SYNTHESIZING_MARKER = 'Synthesizing CDK app...';

describe('synth keeps stdout to the template payload (issue #2410)', () => {
  let envBefore: Record<string, string | undefined>;

  beforeEach(() => {
    mockSynthesize.mockReset();
    mockResolveApp.mockReset().mockReturnValue('node app.js');
    mockStsSend.mockReset().mockResolvedValue({
      Credentials: {
        AccessKeyId: 'AKIA_LANE2410_TEST',
        SecretAccessKey: 'secret-lane2410-test',
        SessionToken: 'token-lane2410-test',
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
      assemblyDir: 'cdk.out',
    });
  });

  afterEach(() => {
    // The real applyRoleArnIfSet publishes credentials process-wide; reset them or later cases
    // inherit them.
    resetAwsClientDefaults();
    for (const [k, v] of Object.entries(envBefore)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    releaseStdoutForPayload();
    getLogger().setLevel('info');
  });

  it('leaves stdout a single YAML template document, summary and chatter on stderr', async () => {
    mockSynthesize.mockImplementation(async () => {
      getLogger().child('AppExecutor').info(CHATTER);
      return { stacks: [makeStack({ stackName: 'MyStack' })], assemblyDir: 'cdk.out' };
    });

    const { stdout, stderr, error } = await runSynth([]);

    expect(error).toBeUndefined();

    expect(parseYaml(stdout)).toEqual(TEMPLATE);

    for (const line of [CHATTER, SYNTHESIZING_MARKER, SUMMARY_MARKER, 'Output: cdk.out']) {
      expect(stderr).toContain(line);
      expect(stdout).not.toContain(line);
    }
  });

  it('emits a template whose indicator characters and numbers survive a parse (issue #2421)', async () => {
    const wildcardTemplate = {
      Resources: {
        Bucket2421: {
          Type: 'AWS::S3::Bucket',
          Properties: {
            CorsConfiguration: {
              CorsRules: [{ AllowedHeaders: ['*'], AllowedOrigins: ['*'], MaxAge: 3600 }],
            },
          },
        },
        Policy2421: {
          Type: 'AWS::IAM::Policy',
          Properties: {
            PolicyDocument: {
              Version: '2012-10-17',
              Statement: [{ Effect: 'Allow', Action: 's3:*', Resource: '*' }],
            },
          },
        },
      },
    };
    mockSynthesize.mockResolvedValue({
      stacks: [makeStack({ stackName: 'MyStack', template: wildcardTemplate })],
      assemblyDir: 'cdk.out',
    });

    const { stdout, error } = await runSynth([]);

    expect(error).toBeUndefined();
    expect(parseYaml(stdout)).toEqual(wildcardTemplate);
    expect(stdout).toContain('- "*"');
    expect(stdout.startsWith('Resources:')).toBe(true);
  });

  it('--role-arn moves the real role-assumption notice to stderr', async () => {
    const { stdout, stderr, error } = await runSynth(['--role-arn', ROLE_ARN]);

    expect(error).toBeUndefined();
    expect(parseYaml(stdout)).toEqual(TEMPLATE);
    expect(stderr).toContain(ASSUMED_LINE);
    expect(stdout).not.toContain(ASSUMED_LINE);
  });

  it('multi-stack writes nothing at all to stdout and the whole summary to stderr', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [makeStack({ stackName: 'StackA' }), makeStack({ stackName: 'StackB' })],
      assemblyDir: 'cdk.out',
    });

    const { stdout, stderr, error } = await runSynth([]);

    expect(error).toBeUndefined();
    expect(stdout).toBe('');
    expect(stderr).toContain(SUMMARY_MARKER);
    expect(stderr).toContain('StackA');
    expect(stderr).toContain('StackB');
  });

  it('a stack warning lands on stderr exactly once and never on stdout, payload untouched', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [
        makeStack({
          stackName: 'MyStack',
          messages: [
            {
              level: 'warning',
              path: '/MyStack/Bucket2410',
              message: 'lane2410-annotation-warning',
            },
          ],
        } as Partial<StackInfo> & { stackName: string }),
      ],
      assemblyDir: 'cdk.out',
    });

    const { stdout, stderr, error } = await runSynth([]);

    expect(error).toBeUndefined();

    expect(parseYaml(stdout)).toEqual(TEMPLATE);
    expect(stderr).not.toContain('cdkd-lane2410-payload-bucket');

    const warnLine = '[Warning at /MyStack/Bucket2410] lane2410-annotation-warning';
    expect(stderr.split(warnLine).length - 1).toBe(1);
    expect(stdout).not.toContain(warnLine);
  });
});
