import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { UpdateAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore-control';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    bedrockAgentCoreControl: {
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { AgentCoreRuntimeProvider } from '../../../src/provisioning/providers/agentcore-runtime-provider.js';

const RUNTIME_ID = 'runtime-12345';
const RESOURCE_TYPE = 'AWS::BedrockAgentCore::Runtime';


// Skips the READY wait after create / update; these cases only check what is sent.
beforeEach(() => {
  vi.stubEnv('CDKD_NO_WAIT', 'true');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('AgentCoreRuntimeProvider read-update round-trip', () => {
  let provider: AgentCoreRuntimeProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new AgentCoreRuntimeProvider();
  });

  it('round-trip: readCurrentState placeholders survive update() without AWS-invalid inputs', async () => {
    mockSend.mockResolvedValueOnce({
      agentRuntimeId: RUNTIME_ID,
      agentRuntimeName: 'my-runtime',
      roleArn: 'arn:aws:iam::123456789012:role/my-role',
      description: '',
      agentRuntimeArtifact: {
        containerConfiguration: {
          containerUri: '123.dkr.ecr.us-east-1.amazonaws.com/img:latest',
        },
      },
      networkConfiguration: { networkMode: 'PUBLIC' },
    });

    const observed = (await provider.readCurrentState(RUNTIME_ID, 'L', RESOURCE_TYPE)) as Record<string, unknown> | undefined;

    expect(observed?.Description).toBe('');

    vi.clearAllMocks();
    mockSend.mockResolvedValueOnce({
      agentRuntimeId: RUNTIME_ID,
      agentRuntimeArn: `arn:aws:bedrock-agentcore:us-east-1:123:runtime/${RUNTIME_ID}`,
      agentRuntimeVersion: '2',
      createdAt: new Date(),
      lastUpdatedAt: new Date(),
      status: 'READY',
    });

    // Marks the bag as a `drift --revert` readback; a template's `RequestHeaderConfiguration: {}`
    // is refused.
    await provider.update('L', RUNTIME_ID, RESOURCE_TYPE, observed!, observed!, {
      desiredFromAwsReadback: true,
    });

    const updateCall = mockSend.mock.calls.find(
      (c) => c[0] instanceof UpdateAgentRuntimeCommand
    );
    expect(updateCall).toBeDefined();
    const input = updateCall![0].input as Record<string, unknown>;

    expect(input).not.toHaveProperty('description');

    const allowedKeys = new Set([
      'agentRuntimeId',
      'roleArn',
      'agentRuntimeArtifact',
      'networkConfiguration',
      'description',
      'authorizerConfiguration',
      'protocolConfiguration',
      'lifecycleConfiguration',
      'environmentVariables',
      'clientToken',
    ]);
    for (const key of Object.keys(input)) {
      expect(allowedKeys.has(key)).toBe(true);
    }

    if (input['lifecycleConfiguration'] !== undefined) {
      expect(
        Object.keys(input['lifecycleConfiguration'] as Record<string, unknown>).length
      ).toBeGreaterThan(0);
    }
    if (input['networkConfiguration'] !== undefined) {
      const nc = input['networkConfiguration'] as Record<string, unknown>;
      expect(nc['networkMode']).toBeDefined();
    }
  });

  it('Class 2 — empty LifecycleConfiguration ({}) is NOT forwarded to UpdateAgentRuntime', async () => {
    mockSend.mockResolvedValueOnce({
      agentRuntimeId: RUNTIME_ID,
      agentRuntimeArn: `arn:aws:bedrock-agentcore:us-east-1:123:runtime/${RUNTIME_ID}`,
      agentRuntimeVersion: '2',
      createdAt: new Date(),
      lastUpdatedAt: new Date(),
      status: 'READY',
    });

    await provider.update(
      'L',
      RUNTIME_ID,
      RESOURCE_TYPE,
      {
        AgentRuntimeName: 'my-runtime',
        RoleArn: 'arn:aws:iam::123456789012:role/my-role',
        AgentRuntimeArtifact: {
          ContainerConfiguration: {
            ContainerUri: '123.dkr.ecr.us-east-1.amazonaws.com/img:latest',
          },
        },
        NetworkConfiguration: { NetworkMode: 'PUBLIC' },
        LifecycleConfiguration: {},
      },
      {}
    );

    const updateCall = mockSend.mock.calls.find(
      (c) => c[0] instanceof UpdateAgentRuntimeCommand
    );
    expect(updateCall).toBeDefined();
    const input = updateCall![0].input as Record<string, unknown>;
    expect(input['lifecycleConfiguration']).toBeUndefined();
  });

  it('an empty-string Description from observedProperties is left off UpdateAgentRuntime (go-to-k/cdkd#6651)', async () => {
    mockSend.mockResolvedValueOnce({
      agentRuntimeId: RUNTIME_ID,
      agentRuntimeArn: `arn:aws:bedrock-agentcore:us-east-1:123:runtime/${RUNTIME_ID}`,
      agentRuntimeVersion: '2',
      createdAt: new Date(),
      lastUpdatedAt: new Date(),
      status: 'READY',
    });

    await provider.update(
      'L',
      RUNTIME_ID,
      RESOURCE_TYPE,
      {
        AgentRuntimeName: 'my-runtime',
        RoleArn: 'arn:aws:iam::123456789012:role/my-role',
        Description: '',
      },
      {
        AgentRuntimeName: 'my-runtime',
        RoleArn: 'arn:aws:iam::123456789012:role/my-role',
        Description: 'old description',
      }
    );

    const updateCall = mockSend.mock.calls.find(
      (c) => c[0] instanceof UpdateAgentRuntimeCommand
    );
    expect(updateCall).toBeDefined();
    const input = updateCall![0].input as Record<string, unknown>;
    expect(input).not.toHaveProperty('description');
  });
});
