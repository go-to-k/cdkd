import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]) => {
    logged.lines.push(args.map(String).join(' '));
  };
  const logger = {
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: log,
    info: log,
    warn: log,
    error: log,
  };
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
const send = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = {
    s3: {},
    iam: { send: vi.fn() },
    secretsManager: { send: vi.fn() },
    bedrockAgentCoreControl: { send, config: { region: async () => 'us-east-1' } },
    destroy: () => undefined,
  };
  return {
    AwsClients: vi.fn(() => ({ ...clients, clientsForRegion: () => clients })),
    setAwsClients: vi.fn(),
    runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
    getAwsClients: () => ({ ...clients, clientsForRegion: () => clients }),
  };
});

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const saved = vi.fn(async (..._args: unknown[]) => '"etag-2"');
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: (...args: unknown[]) => saved(...args),
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const registry = vi.hoisted(() => ({ provider: undefined as unknown }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => registry.provider,
    getProviderFor: () => ({ provider: registry.provider, provisionedBy: 'sdk' }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({ readCurrentState: vi.fn(async () => undefined) })),
}));
// The type's write-only paths: the committed snapshot, no DescribeType.
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { AgentCoreRuntimeProvider } from '../../../src/provisioning/providers/agentcore-runtime-provider.js';

const OVERRIDES = [
  {
    Domain: 'idp.example.com',
    PrivateEndpoint: { SelfManagedLatticeResource: { ResourceConfigurationIdentifier: 'rcfg-1' } },
  },
];
const properties = {
  AgentRuntimeName: 'runtime',
  RoleArn: 'arn:aws:iam::123456789012:role/runtime',
  Description: 'declared',
  AgentRuntimeArtifact: { ContainerConfiguration: { ContainerUri: 'repo:latest' } },
  NetworkConfiguration: { NetworkMode: 'PUBLIC' },
  AuthorizerConfiguration: {
    CustomJWTAuthorizer: {
      DiscoveryUrl: 'https://idp.example.com/.well-known/openid-configuration',
      AllowedAudience: ['a'],
      PrivateEndpointOverrides: OVERRIDES,
    },
  },
};

const live = { description: '', audience: [] as string[], authorizer: true };
const commands = (name: string): Array<Record<string, any>> =>
  send.mock.calls.map(([cmd]) => cmd).filter((cmd) => cmd.constructor.name === name).map((cmd) => cmd.input);

let exit: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logged.lines.length = 0;
  Object.assign(live, { description: 'declared', audience: ['a'], authorizer: true });
  registry.provider = new AgentCoreRuntimeProvider();
  send.mockImplementation(async (cmd: { constructor: { name: string }; input: Record<string, any> }) => {
    if (cmd.constructor.name === 'UpdateAgentRuntimeCommand') {
      live.authorizer = true;
      live.description = cmd.input['description'];
      live.audience = cmd.input['authorizerConfiguration'].customJWTAuthorizer.allowedAudience;
      return { agentRuntimeId: 'runtime-1', status: 'READY' };
    }
    if (cmd.constructor.name !== 'GetAgentRuntimeCommand') return {};
    return {
      agentRuntimeId: 'runtime-1',
      agentRuntimeArn: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/runtime-1',
      agentRuntimeName: 'runtime',
      roleArn: properties.RoleArn,
      description: live.description,
      agentRuntimeArtifact: { containerConfiguration: { containerUri: 'repo:latest' } },
      networkConfiguration: { networkMode: 'PUBLIC' },
      ...(live.authorizer && { authorizerConfiguration: {
        customJWTAuthorizer: {
          discoveryUrl: properties.AuthorizerConfiguration.CustomJWTAuthorizer.DiscoveryUrl,
          allowedAudience: live.audience,
        },
      } }),
      status: 'READY',
    };
  });
  exit = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => exit.mockRestore());

describe('drift --revert of a runtime whose endpoint overrides AWS never returns', () => {
  it.each([
    ['the template', 'description', false],
    ['the template', 'audience', false],
    ['a snapshot', 'description', true],
    ['a snapshot', 'audience', true],
    ['the template', 'authorizer (removed)', false],
    ['a snapshot', 'authorizer (removed)', true],
  ] as const)('against %s, a changed %s is put back with the overrides', async (_label, changed, snapshot) => {
    const observedProperties = snapshot
      ? await new AgentCoreRuntimeProvider().readCurrentState(
          'runtime-1',
          'R',
          'AWS::BedrockAgentCore::Runtime'
        )
      : undefined;
    if (changed === 'description') live.description = 'changed-outside';
    else if (changed === 'audience') live.audience = ['changed-outside'];
    else live.authorizer = false;
    mockGetState.mockResolvedValue({
      state: {
        version: 3,
        stackName: 'TestStack',
        region: 'us-east-1',
        resources: {
          R: {
            physicalId: 'runtime-1',
            resourceType: 'AWS::BedrockAgentCore::Runtime',
            properties,
            ...(snapshot && { observedProperties }),
          } as ResourceState,
        },
        outputs: {},
        lastModified: 0,
      },
      etag: '"etag-1"',
    });
    const command = createDriftCommand();
    command.exitOverride();
    await command
      .parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', '--revert', '--yes'], {
        from: 'user',
      })
      .catch(() => undefined);

    const [input] = commands('UpdateAgentRuntimeCommand');
    expect(input?.['authorizerConfiguration'].customJWTAuthorizer).toEqual({
      discoveryUrl: properties.AuthorizerConfiguration.CustomJWTAuthorizer.DiscoveryUrl,
      allowedAudience: ['a'],
      privateEndpointOverrides: [
        {
          domain: 'idp.example.com',
          privateEndpoint: { selfManagedLatticeResource: { resourceConfigurationIdentifier: 'rcfg-1' } },
        },
      ],
    });
    expect(input?.['description']).toBe('declared');
    expect(logged.lines.join('\n')).toContain('1 reverted');
  });
});
