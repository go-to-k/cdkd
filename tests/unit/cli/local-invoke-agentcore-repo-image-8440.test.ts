/**
 * go-to-k/cdkd#8440, the real `invoke-agentcore` call sites: the cold start
 * (`command.ts`) and the `--watch` rebuild (`container.ts`) each resolve a
 * same-stack repository `ContainerUri` from the attribute-less
 * `--from-cfn-stack` record with the RECORD's region (a China record under a
 * commercial `--region`), and the container is started with that URI. Every
 * layer below the command is mocked at its module boundary (synthesis, the
 * state source, STS, Docker, the AgentCore client); the context building and
 * the target resolution run for real, so a call site handing the resolver a
 * context without the image's own pseudo parameters fails here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';

const mocks = vi.hoisted(() => ({
  synthesize: vi.fn(),
  runDetached: vi.fn(),
  runAgentCoreWatchLoop: vi.fn(),
  stsRegions: [] as Array<string | undefined>,
}));

vi.mock('../../../src/synthesis/synthesizer.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Synthesizer: vi.fn(() => ({ synthesize: mocks.synthesize })),
}));
vi.mock('../../../src/cli/config-loader.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveApp: () => 'node app.js',
}));
vi.mock('../../../src/cli/commands/local-state-source.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createLocalStateProvider: () => ({
    label: '--from-cfn-stack',
    load: async () => ({
      region: 'cn-north-1',
      outputs: {},
      resources: {
        Repo: {
          physicalId: 'deployed-repo',
          resourceType: 'AWS::ECR::Repository',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
    }),
    buildCrossStackResolver: async () => undefined,
    dispose: () => undefined,
  }),
  resolveCfnFallbackRegion: async () => 'us-east-1',
}));
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  STSClient: vi.fn((cfg: { region?: string }) => ({
    send: async () => {
      mocks.stsRegions.push(cfg.region);
      return { Account: cfg.region?.startsWith('cn-') ? '644444444444' : '444444444444' };
    },
    destroy: () => undefined,
  })),
}));
vi.mock('../../../src/local/docker-runner.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ensureDockerAvailable: async () => undefined,
  pullImage: async () => undefined,
  pickFreePort: async () => 19440,
  runDetached: mocks.runDetached,
  followContainerLogs: () => ({ stop: () => undefined, drain: async () => true }),
  killAndDrainContainerLogs: async () => undefined,
  removeContainer: async () => undefined,
}));
vi.mock('../../../src/local/ecr-puller.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  // The URI the image step pulls is the one the container then runs.
  pullEcrImage: async (uri: string) => uri,
}));
vi.mock('../../../src/local/agentcore-client.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  waitForAgentCorePing: async () => undefined,
  invokeAgentCore: async () => ({
    status: 200,
    contentType: 'application/json',
    raw: '{"ok":true}',
    streamed: false,
  }),
}));
vi.mock('../../../src/local/invoke-agentcore-watch-loop.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runAgentCoreWatchLoop: mocks.runAgentCoreWatchLoop,
  softReloadAgentContainer: async () => undefined,
}));

import { createLocalInvokeAgentCoreCommand } from '../../../src/cli/commands/local-invoke-agentcore.js';
import { releaseStdoutForPayload } from '../../../src/utils/logger.js';
import { resetAwsClientDefaults } from '../../../src/utils/aws-client-defaults.js';

const arnPart = (i: number) => ({
  'Fn::Select': [i, { 'Fn::Split': [':', { 'Fn::GetAtt': ['Repo', 'Arn'] }] }],
});
const EXPECTED_URI = '644444444444.dkr.ecr.cn-north-1.amazonaws.com.cn/deployed-repo:latest';

function agentStack(): StackInfo {
  return {
    artifactId: 'AgentStack',
    stackName: 'AgentStack',
    displayName: 'AgentStack',
    dependencyNames: [],
    region: 'us-east-1',
    template: {
      Resources: {
        Repo: { Type: 'AWS::ECR::Repository', Properties: {} },
        EchoAgent: {
          Type: 'AWS::BedrockAgentCore::Runtime',
          Properties: {
            AgentRuntimeArtifact: {
              ContainerConfiguration: {
                ContainerUri: {
                  'Fn::Join': [
                    '',
                    [
                      arnPart(4),
                      '.dkr.ecr.',
                      arnPart(3),
                      '.',
                      { Ref: 'AWS::URLSuffix' },
                      '/',
                      { Ref: 'Repo' },
                      ':latest',
                    ],
                  ],
                },
              },
            },
            EnvironmentVariables: {},
          },
        },
      },
    },
  } as unknown as StackInfo;
}

/** The image each `docker run` was started with. */
const startedImages = (): unknown[] =>
  mocks.runDetached.mock.calls.map((args) => (args[0] as { image?: unknown }).image);

async function run(args: string[]): Promise<void> {
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const cmd = createLocalInvokeAgentCoreCommand();
    cmd.exitOverride();
    await cmd.parseAsync(
      ['AgentStack:EchoAgent', '--from-cfn-stack', '--region', 'us-east-1', '--no-pull', ...args],
      { from: 'user' }
    );
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

describe('local invoke-agentcore resolves a repository ContainerUri from its record (go-to-k/cdkd#8440)', () => {
  let exitCodeBefore: typeof process.exitCode;
  beforeEach(() => {
    exitCodeBefore = process.exitCode;
    mocks.stsRegions = [];
    mocks.synthesize.mockReset();
    mocks.synthesize.mockResolvedValue({ stacks: [agentStack()], assemblyDir: 'cdk.out' });
    mocks.runDetached.mockReset();
    mocks.runDetached
      .mockResolvedValueOnce('cdkd-agentcore-8440')
      .mockResolvedValueOnce('cdkd-agentcore-8440-rebuilt');
    mocks.runAgentCoreWatchLoop.mockReset();
  });
  afterEach(() => {
    resetAwsClientDefaults();
    releaseStdoutForPayload();
    process.exitCode = exitCodeBefore;
  });

  it('cold start: the container runs the record-region URI', async () => {
    await run([]);
    expect(mocks.runDetached).toHaveBeenCalledTimes(1);
    expect(startedImages()).toEqual([EXPECTED_URI]);
    expect(mocks.stsRegions).toEqual(['cn-north-1']);
  });

  it('--watch rebuild: the rebuilt container runs the record-region URI too', async () => {
    mocks.runAgentCoreWatchLoop.mockImplementation(async (loop: { rebuild: () => Promise<unknown> }) => {
      await loop.rebuild();
    });
    await run(['--watch']);
    expect(mocks.runDetached).toHaveBeenCalledTimes(2);
    expect(startedImages()).toEqual([EXPECTED_URI, EXPECTED_URI]);
  });
});
