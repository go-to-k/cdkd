import { rmSync } from 'node:fs';
import nodePath from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const runEcsTaskMock = vi.fn();
const stsSendMock = vi.fn();

const ASSUMED_KEY = 'cdkd-unit-assumed-task-role-key-0001';
const PROFILE_KEY = 'cdkd-unit-profile-chain-key-0001';

// One mock serves both STS uses (send and config.credentials); their keys must differ or the
// assertions cannot discriminate.
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({
    config: {
      credentials: vi
        .fn()
        .mockResolvedValue({ accessKeyId: PROFILE_KEY, secretAccessKey: 'profile-secret' }),
    },
    send: stsSendMock,
    destroy: vi.fn(),
  })),
  AssumeRoleCommand: vi.fn((input: unknown) => ({ input })),
  GetCallerIdentityCommand: vi.fn((input: unknown) => ({ input })),
}));

vi.mock('../../../src/local/docker-runner.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ensureDockerAvailable: vi.fn(async () => undefined),
}));
vi.mock('../../../src/local/docker-version.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveHostGatewayExtraHosts: vi.fn(async () => []),
}));
vi.mock('../../../src/utils/role-arn.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  applyRoleArnIfSet: vi.fn(async () => undefined),
}));
vi.mock('../../../src/cli/config-loader.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveApp: vi.fn(() => 'node app.js'),
}));
vi.mock('../../../src/synthesis/synthesizer.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Synthesizer: vi.fn(() => ({
    synthesize: vi.fn().mockResolvedValue({ stacks: [] }),
  })),
}));
vi.mock('../../../src/cli/commands/local-state-source.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createLocalStateProvider: vi.fn(() => undefined),
}));
vi.mock('../../../src/local/ecs-task-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  parseEcsTarget: vi.fn(() => ({ stackPattern: undefined })),
  pickCandidateStack: vi.fn(() => undefined),
  resolveEcsTaskTarget: vi.fn(() => ({
    stack: { stackName: 'CdkdUnitStack', region: 'us-east-1' },
    taskDefinitionLogicalId: 'TaskDef',
    family: 'cdkd-unit-family',
    containers: [{ name: 'app', environment: {}, portMappings: [], image: { kind: 'cdk-asset' } }],
    taskRoleArn: undefined,
  })),
  detectEcsImageResolutionNeeds: vi.fn(() => ({ needsCrossStackResolver: false })),
}));
vi.mock('../../../src/local/ecs-task-runner.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createEcsRunState: vi.fn(() => ({ containers: [], entries: new Map() })),
  cleanupEcsRun: vi.fn(async () => undefined),
  runEcsTask: runEcsTaskMock,
}));

const { createLocalRunTaskCommand } = await import('../../../src/cli/commands/local-run-task.js');
const { resetAwsClientDefaults } = await import('../../../src/utils/aws-client-defaults.js');

const TASK_ROLE_ARN = 'arn:aws:iam::123456789012:role/CdkdUnitTaskRole';
const savedEnv: Record<string, string | undefined> = {};

const createdCredsDirs = new Set<string>();

function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

interface CapturedRunOpts {
  profileCredentialsFile?: { hostPath: string; profileName: string };
  taskCredentials?: { accessKeyId: string };
  taskRoleArn?: string;
}

async function runTask(args: string[]): Promise<CapturedRunOpts> {
  const cmd = createLocalRunTaskCommand();
  cmd.exitOverride();
  await cmd.parseAsync(['CdkdUnitStack/TaskDef', ...args], { from: 'user' });
  expect(runEcsTaskMock, 'the command body never reached runEcsTask').toHaveBeenCalledTimes(1);
  const runOpts = runEcsTaskMock.mock.calls[0]?.[1] as CapturedRunOpts;
  const hostPath = runOpts.profileCredentialsFile?.hostPath;
  if (hostPath) createdCredsDirs.add(nodePath.dirname(hostPath));
  return runOpts;
}

beforeEach(() => {
  runEcsTaskMock.mockReset();
  createdCredsDirs.clear();
  runEcsTaskMock.mockResolvedValue({
    state: { network: { networkName: 'cdkd-unit-net' } },
    exitCode: 0,
    essentialContainerName: undefined,
  });
  stsSendMock.mockReset();
  stsSendMock.mockResolvedValue({
    Credentials: {
      AccessKeyId: ASSUMED_KEY,
      SecretAccessKey: 'assumed-secret',
      SessionToken: 'assumed-token',
    },
  });
  resetAwsClientDefaults();
  setEnv('AWS_PROFILE', undefined);
  setEnv('AWS_ACCESS_KEY_ID', undefined);
  setEnv('AWS_SECRET_ACCESS_KEY', undefined);
  setEnv('AWS_SESSION_TOKEN', undefined);
  setEnv('AWS_REGION', 'us-east-1');
  setEnv('CDKD_APP', 'node app.js');
});

afterEach(() => {
  try {
    for (const dir of createdCredsDirs) rmSync(dir, { recursive: true, force: true });
    createdCredsDirs.clear();
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const key of Object.keys(savedEnv)) delete savedEnv[key];
    resetAwsClientDefaults();
  }
});

describe('--assume-task-role wins over --profile, through the command body (issue #3394)', () => {
  it('serves the ASSUMED identity and writes NO credentials file', async () => {
    const runOpts = await runTask([
      '--assume-task-role',
      TASK_ROLE_ARN,
      '--profile',
      'cdkd-unit-should-not-win',
    ]);

    expect(
      runOpts.profileCredentialsFile,
      'a credentials file was mounted even though --assume-task-role won, so the ' +
        'container can resolve the CALLER instead of the task role'
    ).toBeUndefined();

    expect(runOpts.taskCredentials?.accessKeyId).toBe(ASSUMED_KEY);
    expect(runOpts.taskCredentials?.accessKeyId).not.toBe(PROFILE_KEY);

    expect(runOpts.taskRoleArn).toBe(TASK_ROLE_ARN);
    expect(stsSendMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to the PROFILE identity when --assume-task-role is absent', async () => {
    const runOpts = await runTask(['--profile', 'cdkd-unit-should-win-here']);

    expect(runOpts.profileCredentialsFile).toBeDefined();
    expect(runOpts.profileCredentialsFile?.profileName).toBe('cdkd-unit-should-win-here');
    expect(runOpts.taskCredentials?.accessKeyId).toBe(PROFILE_KEY);
    expect(stsSendMock, 'no AssumeRole should have been issued').not.toHaveBeenCalled();

  });
});

describe('bare --assume-task-role with no resolvable TaskRoleArn (go-to-k/cdkd#4295)', () => {
  it('quotes the hole in its refusal', async () => {
    // The command reports the refusal through the error handler instead of rejecting, so read
    // stderr.
    const lines: string[] = [];
    const errSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      const cmd = createLocalRunTaskCommand();
      cmd.exitOverride();
      await cmd
        .parseAsync(['CdkdUnitStack/TaskDef', '--assume-task-role'], { from: 'user' })
        .catch(() => undefined);
    } finally {
      errSpy.mockRestore();
      exitSpy.mockRestore();
    }
    expect(lines.join('\n')).toContain("Pass the ARN explicitly: --assume-task-role '<arn>'");
    expect(runEcsTaskMock).not.toHaveBeenCalled();
  });
});
