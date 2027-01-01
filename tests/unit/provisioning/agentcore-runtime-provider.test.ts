import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { ResourceNotFoundException } from '@aws-sdk/client-bedrock-agentcore-control';

// Mock AWS clients before importing the provider
const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    bedrockAgentCoreControl: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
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
import { prepareRemovalForUpdate } from '../../../src/provisioning/update-removal.js';
import type { ResourceProvider } from '../../../src/types/resource.js';


// These cases pin what the create / update SEND; the READY wait after each
// (go-to-k/cdkd#6490) is covered by agentcore-runtime-wait.test.ts, so it is
// skipped here as `--no-wait` skips it.
beforeEach(() => {
  vi.stubEnv('CDKD_NO_WAIT', 'true');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('AgentCoreRuntimeProvider', () => {
  let provider: AgentCoreRuntimeProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new AgentCoreRuntimeProvider();
  });

  describe('create', () => {
    it('should create a runtime with required properties', async () => {
      mockSend.mockResolvedValueOnce({
        agentRuntimeId: 'runtime-12345',
        agentRuntimeArn: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/runtime-12345',
        status: 'CREATING',
      });

      const result = await provider.create(
        'MyRuntime',
        'AWS::BedrockAgentCore::Runtime',
        {
          AgentRuntimeName: 'my-runtime',
          RoleArn: 'arn:aws:iam::123456789012:role/my-role',
        }
      );

      expect(result.physicalId).toBe('runtime-12345');
      // Read-only attributes are recorded under their CFn names so
      // `Fn::GetAtt [Runtime, AgentRuntimeArn]` resolves from the cache
      // (issue #1179) - NOT the pre-fix `Arn` key.
      expect(result.attributes).toEqual({
        AgentRuntimeArn: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/runtime-12345',
        AgentRuntimeId: 'runtime-12345',
        AgentRuntimeName: 'my-runtime',
        Status: 'CREATING',
      });
      expect(result.attributes).not.toHaveProperty('Arn');
      expect(mockSend).toHaveBeenCalledTimes(1);

      const createCall = mockSend.mock.calls[0][0];
      expect(createCall.constructor.name).toBe('CreateAgentRuntimeCommand');
      expect(createCall.input.agentRuntimeName).toBe('my-runtime');
      expect(createCall.input.roleArn).toBe('arn:aws:iam::123456789012:role/my-role');
    });

    it('captures optional read-only attributes (CreatedAt / WorkloadIdentityDetails) when present', async () => {
      mockSend.mockResolvedValueOnce({
        agentRuntimeId: 'runtime-12345',
        agentRuntimeArn: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/runtime-12345',
        agentRuntimeVersion: '1',
        status: 'CREATING',
        createdAt: new Date('2026-07-24T00:00:00.000Z'),
        workloadIdentityDetails: {
          workloadIdentityArn:
            'arn:aws:bedrock-agentcore:us-east-1:123456789012:workload-identity-directory/default/workload-identity/wi',
        },
      });

      const result = await provider.create('MyRuntime', 'AWS::BedrockAgentCore::Runtime', {
        AgentRuntimeName: 'my-runtime',
        RoleArn: 'arn:aws:iam::123456789012:role/my-role',
      });

      expect(result.attributes).toEqual({
        AgentRuntimeArn: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/runtime-12345',
        AgentRuntimeId: 'runtime-12345',
        AgentRuntimeName: 'my-runtime',
        AgentRuntimeVersion: '1',
        Status: 'CREATING',
        CreatedAt: '2026-07-24T00:00:00.000Z',
        // camelCase SDK shape re-mapped to CFn PascalCase.
        WorkloadIdentityDetails: {
          WorkloadIdentityArn:
            'arn:aws:bedrock-agentcore:us-east-1:123456789012:workload-identity-directory/default/workload-identity/wi',
        },
      });
    });

    it('should pass optional properties to CreateAgentRuntimeCommand', async () => {
      mockSend.mockResolvedValueOnce({
        agentRuntimeId: 'runtime-12345',
        agentRuntimeArn: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/runtime-12345',
        status: 'CREATING',
      });

      await provider.create('MyRuntime', 'AWS::BedrockAgentCore::Runtime', {
        AgentRuntimeName: 'my-runtime',
        RoleArn: 'arn:aws:iam::123456789012:role/my-role',
        Description: 'Test runtime',
        NetworkConfiguration: { networkMode: 'PUBLIC' },
        ProtocolConfiguration: { serverProtocol: 'MCP' },
        EnvironmentVariables: { ENV_VAR: 'value' },
      });

      const createCall = mockSend.mock.calls[0][0];
      expect(createCall.input.description).toBe('Test runtime');
      expect(createCall.input.networkConfiguration).toEqual({ networkMode: 'PUBLIC' });
      expect(createCall.input.protocolConfiguration).toEqual({ serverProtocol: 'MCP' });
      expect(createCall.input.environmentVariables).toEqual({ ENV_VAR: 'value' });
    });

    it('should throw ProvisioningError when AgentRuntimeName is missing', async () => {
      await expect(
        provider.create('MyRuntime', 'AWS::BedrockAgentCore::Runtime', {
          RoleArn: 'arn:aws:iam::123456789012:role/my-role',
        })
      ).rejects.toThrow('AgentRuntimeName is required for MyRuntime');
    });

    it('should throw ProvisioningError when RoleArn is missing', async () => {
      await expect(
        provider.create('MyRuntime', 'AWS::BedrockAgentCore::Runtime', {
          AgentRuntimeName: 'my-runtime',
        })
      ).rejects.toThrow('RoleArn is required for MyRuntime');
    });

    it('should throw ProvisioningError on SDK failure', async () => {
      mockSend.mockRejectedValueOnce(new Error('Access Denied'));

      await expect(
        provider.create('MyRuntime', 'AWS::BedrockAgentCore::Runtime', {
          AgentRuntimeName: 'my-runtime',
          RoleArn: 'arn:aws:iam::123456789012:role/my-role',
        })
      ).rejects.toThrow('Failed to create BedrockAgentCore Runtime MyRuntime');
    });
  });

  describe('update', () => {
    it('should update a runtime', async () => {
      mockSend.mockResolvedValueOnce({
        agentRuntimeId: 'runtime-12345',
        agentRuntimeArn: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/runtime-12345',
        status: 'UPDATING',
      });

      const result = await provider.update(
        'MyRuntime',
        'runtime-12345',
        'AWS::BedrockAgentCore::Runtime',
        {
          AgentRuntimeName: 'my-runtime',
          RoleArn: 'arn:aws:iam::123456789012:role/my-role',
          Description: 'Updated description',
        },
        {
          AgentRuntimeName: 'my-runtime',
          RoleArn: 'arn:aws:iam::123456789012:role/my-role',
          Description: 'Old description',
        }
      );

      expect(result.physicalId).toBe('runtime-12345');
      expect(result.wasReplaced).toBe(false);
      // CFn-named read-only attributes on the update path too (issue #1179).
      expect(result.attributes).toEqual({
        AgentRuntimeArn: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/runtime-12345',
        AgentRuntimeId: 'runtime-12345',
        AgentRuntimeName: 'my-runtime',
        Status: 'UPDATING',
      });
      expect(result.attributes).not.toHaveProperty('Arn');
      expect(mockSend).toHaveBeenCalledTimes(1);

      const updateCall = mockSend.mock.calls[0][0];
      expect(updateCall.constructor.name).toBe('UpdateAgentRuntimeCommand');
      expect(updateCall.input.agentRuntimeId).toBe('runtime-12345');
      expect(updateCall.input.description).toBe('Updated description');
    });

    it('should throw ProvisioningError when RoleArn is missing', async () => {
      await expect(
        provider.update(
          'MyRuntime',
          'runtime-12345',
          'AWS::BedrockAgentCore::Runtime',
          { AgentRuntimeName: 'my-runtime' },
          { AgentRuntimeName: 'my-runtime' }
        )
      ).rejects.toThrow('RoleArn is required for MyRuntime');
    });

    it('should throw ProvisioningError on SDK failure', async () => {
      mockSend.mockRejectedValueOnce(new Error('Throttling'));

      await expect(
        provider.update(
          'MyRuntime',
          'runtime-12345',
          'AWS::BedrockAgentCore::Runtime',
          {
            AgentRuntimeName: 'my-runtime',
            RoleArn: 'arn:aws:iam::123456789012:role/my-role',
          },
          {
            AgentRuntimeName: 'my-runtime',
            RoleArn: 'arn:aws:iam::123456789012:role/my-role',
          }
        )
      ).rejects.toThrow('Failed to update BedrockAgentCore Runtime MyRuntime');
    });

    // Issue #1160: UpdateAgentRuntime is a full replace, and a CloudFormation
    // A/B (us-east-1) cleared all five removed fields (the lifecycle back to
    // the service defaults), which is what omitting them does. The pin: a
    // removed field is never refilled from the previous template, and the
    // update caller injects and warns about nothing for this type.
    it('omits every removed field from the full-replace update, as CloudFormation clears them (issue #1160)', async () => {
      const base = {
        AgentRuntimeName: 'my-runtime',
        RoleArn: 'arn:aws:iam::123456789012:role/my-role',
        AgentRuntimeArtifact: {
          CodeConfiguration: {
            Code: { S3: { Bucket: 'b', Prefix: 'code.zip' } },
            Runtime: 'PYTHON_3_12',
            EntryPoint: ['main.py'],
          },
        },
        NetworkConfiguration: { NetworkMode: 'PUBLIC' },
      };
      const previous = {
        ...base,
        Description: 'old',
        AuthorizerConfiguration: {
          CustomJWTAuthorizer: {
            DiscoveryUrl: 'https://example.com/.well-known/openid-configuration',
            AllowedClients: ['c'],
          },
        },
        ProtocolConfiguration: 'MCP',
        LifecycleConfiguration: { IdleRuntimeSessionTimeout: 600, MaxLifetime: 3600 },
        EnvironmentVariables: { K: 'v' },
      };

      const removal = prepareRemovalForUpdate(
        provider,
        'AWS::BedrockAgentCore::Runtime',
        base,
        previous
      );
      expect(removal.injected).toEqual([]);
      // No opt-in, and none is owed: a removed field is cleared by the full
      // replace, and a removed tag is untagged (go-to-k/cdkd#2762).
      expect((provider as ResourceProvider).removalHandledInUpdate).toBeUndefined();
      expect(removal.unhandled).toEqual([]);
      expect(removal.properties).toBe(base);

      // Queued only now: a failed expectation above must not leave it for the next test.
      mockSend.mockResolvedValueOnce({ agentRuntimeId: 'runtime-12345', status: 'UPDATING' });

      await provider.update(
        'MyRuntime',
        'runtime-12345',
        'AWS::BedrockAgentCore::Runtime',
        removal.properties,
        previous,
        removal.context
      );

      const updateCall = mockSend.mock.calls[0][0];
      expect(updateCall.constructor.name).toBe('UpdateAgentRuntimeCommand');
      expect(Object.keys(updateCall.input).sort()).toEqual([
        'agentRuntimeArtifact',
        'agentRuntimeId',
        'networkConfiguration',
        'roleArn',
      ]);
    });
  });

  describe('delete', () => {
    it('should delete a runtime', async () => {
      // The pre-delete status read (go-to-k/cdkd#6490), then the delete.
      mockSend.mockResolvedValueOnce({ agentRuntimeId: 'runtime-12345', status: 'READY' });
      mockSend.mockResolvedValueOnce({
        agentRuntimeId: 'runtime-12345',
        status: 'DELETING',
      });
      // go-to-k/cdkd#7132: the delete waits until the runtime is gone.
      mockSend.mockRejectedValueOnce(
        new ResourceNotFoundException({ $metadata: {}, message: 'not found' })
      );

      await provider.delete(
        'MyRuntime',
        'runtime-12345',
        'AWS::BedrockAgentCore::Runtime'
      );

      expect(mockSend).toHaveBeenCalledTimes(3);
      expect(mockSend.mock.calls[0][0].constructor.name).toBe('GetAgentRuntimeCommand');

      const deleteCall = mockSend.mock.calls[1][0];
      expect(deleteCall.constructor.name).toBe('DeleteAgentRuntimeCommand');
      expect(deleteCall.input.agentRuntimeId).toBe('runtime-12345');
      expect(mockSend.mock.calls[2][0].constructor.name).toBe('GetAgentRuntimeCommand');
    });

    it('should skip deletion when runtime does not exist (ResourceNotFoundException)', async () => {
      // The pre-delete read and the delete both answer not-found.
      mockSend.mockRejectedValueOnce(
        new ResourceNotFoundException({ $metadata: {}, message: 'not found' })
      );
      mockSend.mockRejectedValueOnce(
        new ResourceNotFoundException({ $metadata: {}, message: 'not found' })
      );

      await provider.delete(
        'MyRuntime',
        'runtime-12345',
        'AWS::BedrockAgentCore::Runtime'
      );

      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    // AWS answers the delete of a missing runtime with AccessDeniedException (go-to-k/cdkd#9978).
    describe('a denied delete', () => {
      const denied = () =>
        Object.assign(new Error('not authorized to perform: DeleteAgentRuntime'), {
          name: 'AccessDeniedException',
        });
      const missing = () => new ResourceNotFoundException({ $metadata: {}, message: 'not found' });
      const remove = (context?: object) =>
        provider.delete(
          'MyRuntime',
          'runtime-12345',
          'AWS::BedrockAgentCore::Runtime',
          undefined,
          context as never
        );

      it('is done when a read finds the runtime gone', async () => {
        mockSend
          .mockRejectedValueOnce(missing())
          .mockRejectedValueOnce(denied())
          .mockRejectedValueOnce(missing());
        await remove();
        expect(mockSend.mock.calls.map(([c]) => c.constructor.name)).toEqual([
          'GetAgentRuntimeCommand',
          'DeleteAgentRuntimeCommand',
          'GetAgentRuntimeCommand',
        ]);
      });

      it('fails when the runtime is still there, or cannot be read', async () => {
        for (const read of [{ agentRuntimeId: 'runtime-12345', status: 'READY' }, denied()]) {
          mockSend.mockReset();
          mockSend.mockResolvedValueOnce({ agentRuntimeId: 'runtime-12345', status: 'READY' });
          mockSend.mockRejectedValueOnce(denied());
          if (read instanceof Error) mockSend.mockRejectedValueOnce(read);
          else mockSend.mockResolvedValueOnce(read);
          await expect(remove()).rejects.toThrow('Failed to delete BedrockAgentCore Runtime MyRuntime');
          expect(mockSend).toHaveBeenCalledTimes(3);
        }
      });

      it('fails when the client reads another region', async () => {
        mockSend.mockRejectedValueOnce(missing());
        mockSend.mockRejectedValueOnce(denied());
        mockSend.mockRejectedValueOnce(missing());
        await expect(remove({ expectedRegion: 'ap-south-1' })).rejects.toThrow('ap-south-1');
      });
    });

    it('should throw ProvisioningError on unexpected failure', async () => {
      mockSend.mockResolvedValueOnce({ agentRuntimeId: 'runtime-12345', status: 'READY' });
      mockSend.mockRejectedValueOnce(new Error('Access Denied'));

      await expect(
        provider.delete(
          'MyRuntime',
          'runtime-12345',
          'AWS::BedrockAgentCore::Runtime'
        )
      ).rejects.toThrow('Failed to delete BedrockAgentCore Runtime MyRuntime');
    });
  });

  describe('getAttribute', () => {
    it('should return Arn from GetAgentRuntime', async () => {
      mockSend.mockResolvedValueOnce({
        agentRuntimeArn: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/runtime-12345',
        agentRuntimeName: 'my-runtime',
      });

      const arn = await provider.getAttribute(
        'runtime-12345',
        'AWS::BedrockAgentCore::Runtime',
        'Arn'
      );

      expect(arn).toBe(
        'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/runtime-12345'
      );

      const getCall = mockSend.mock.calls[0][0];
      expect(getCall.constructor.name).toBe('GetAgentRuntimeCommand');
      expect(getCall.input.agentRuntimeId).toBe('runtime-12345');
    });

    it('should return AgentRuntimeArn from GetAgentRuntime', async () => {
      mockSend.mockResolvedValueOnce({
        agentRuntimeArn: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/runtime-12345',
      });

      const arn = await provider.getAttribute(
        'runtime-12345',
        'AWS::BedrockAgentCore::Runtime',
        'AgentRuntimeArn'
      );

      expect(arn).toBe(
        'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/runtime-12345'
      );
    });

    it('should return AgentRuntimeId directly from physicalId', async () => {
      const id = await provider.getAttribute(
        'runtime-12345',
        'AWS::BedrockAgentCore::Runtime',
        'AgentRuntimeId'
      );

      expect(id).toBe('runtime-12345');
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('should return AgentRuntimeName from GetAgentRuntime', async () => {
      mockSend.mockResolvedValueOnce({
        agentRuntimeArn: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/runtime-12345',
        agentRuntimeName: 'my-runtime',
      });

      const name = await provider.getAttribute(
        'runtime-12345',
        'AWS::BedrockAgentCore::Runtime',
        'AgentRuntimeName'
      );

      expect(name).toBe('my-runtime');
    });

    it('should return AgentRuntimeVersion / Status / timestamps from GetAgentRuntime', async () => {
      mockSend.mockResolvedValue({
        agentRuntimeVersion: '3',
        status: 'READY',
        createdAt: new Date('2026-07-24T00:00:00.000Z'),
        lastUpdatedAt: new Date('2026-07-24T01:00:00.000Z'),
      });

      expect(
        await provider.getAttribute(
          'runtime-12345',
          'AWS::BedrockAgentCore::Runtime',
          'AgentRuntimeVersion'
        )
      ).toBe('3');
      expect(
        await provider.getAttribute('runtime-12345', 'AWS::BedrockAgentCore::Runtime', 'Status')
      ).toBe('READY');
      expect(
        await provider.getAttribute('runtime-12345', 'AWS::BedrockAgentCore::Runtime', 'CreatedAt')
      ).toBe('2026-07-24T00:00:00.000Z');
      expect(
        await provider.getAttribute(
          'runtime-12345',
          'AWS::BedrockAgentCore::Runtime',
          'LastUpdatedAt'
        )
      ).toBe('2026-07-24T01:00:00.000Z');
    });

    it('should throw for unsupported attribute', async () => {
      await expect(
        provider.getAttribute(
          'runtime-12345',
          'AWS::BedrockAgentCore::Runtime',
          'UnsupportedAttr'
        )
      ).rejects.toThrow('Unsupported attribute: UnsupportedAttr');
    });
  });

  describe('import (explicit-override only)', () => {
    function makeInput(overrides: Partial<{ knownPhysicalId: string }> = {}) {
      return {
        logicalId: 'MyRuntime',
        resourceType: 'AWS::BedrockAgentCore::Runtime',
        stackName: 'MyStack',
        region: 'us-east-1',
        properties: {
          AgentRuntimeName: 'my-runtime',
          RoleArn: 'arn:aws:iam::123456789012:role/my-role',
        },
        ...overrides,
      };
    }

    it('enriches attributes from GetAgentRuntime when knownPhysicalId is supplied (issue #1188)', async () => {
      mockSend.mockResolvedValueOnce({
        agentRuntimeId: 'runtime-12345',
        agentRuntimeArn: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/runtime-12345',
        agentRuntimeName: 'my-runtime',
        agentRuntimeVersion: '4',
        status: 'READY',
        createdAt: new Date('2026-07-24T00:00:00.000Z'),
      });

      const result = await provider.import(makeInput({ knownPhysicalId: 'runtime-12345' }));

      // Full read-only attribute set cached under CFn names, so an imported
      // runtime's Fn::GetAtt AgentRuntimeArn resolves from state.
      expect(result).toEqual({
        physicalId: 'runtime-12345',
        attributes: {
          AgentRuntimeArn: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/runtime-12345',
          AgentRuntimeId: 'runtime-12345',
          AgentRuntimeName: 'my-runtime',
          AgentRuntimeVersion: '4',
          Status: 'READY',
          CreatedAt: '2026-07-24T00:00:00.000Z',
        },
      });
      expect(mockSend.mock.calls[0][0].constructor.name).toBe('GetAgentRuntimeCommand');
      expect(mockSend.mock.calls[0][0].input.agentRuntimeId).toBe('runtime-12345');
    });

    // Issue #3077: a member GetAgentRuntime did not carry is ABSENT from the
    // cached map, never `''` (the import path used to pass
    // `agentRuntimeName ?? ''` into the builder) and never a present-but-
    // `undefined` key. `toStrictEqual` sees both failure shapes.
    it('omits AgentRuntimeName and every other member the GetAgentRuntime response lacks', async () => {
      mockSend.mockResolvedValueOnce({
        agentRuntimeId: 'runtime-12345',
        agentRuntimeArn: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/runtime-12345',
      });

      const result = await provider.import(makeInput({ knownPhysicalId: 'runtime-12345' }));

      expect(result?.attributes).toStrictEqual({
        AgentRuntimeArn: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/runtime-12345',
        AgentRuntimeId: 'runtime-12345',
      });
      expect(Object.hasOwn(result!.attributes!, 'AgentRuntimeName')).toBe(false);
    });

    it('falls back to AgentRuntimeId only when GetAgentRuntime fails (best-effort enrichment)', async () => {
      mockSend.mockRejectedValueOnce(new Error('Throttling: rate exceeded'));

      const result = await provider.import(makeInput({ knownPhysicalId: 'runtime-12345' }));

      expect(result).toEqual({
        physicalId: 'runtime-12345',
        attributes: { AgentRuntimeId: 'runtime-12345' },
      });
    });

    it('returns null when knownPhysicalId is not supplied (no auto lookup)', async () => {
      const result = await provider.import(makeInput());

      expect(result).toBeNull();
      expect(mockSend).not.toHaveBeenCalled();
    });
  });
});

describe('AgentCoreRuntimeProvider update region guard (issue #2613)', () => {
  let provider: AgentCoreRuntimeProvider;
  const desired = { AgentRuntimeName: 'my-runtime', RoleArn: 'arn:aws:iam::123456789012:role/my-role', Description: 'new' };
  const previous = { AgentRuntimeName: 'my-runtime', RoleArn: 'arn:aws:iam::123456789012:role/my-role', Description: 'old' };

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new AgentCoreRuntimeProvider();
  });

  it('refuses an update from a wrong-region client before any call', async () => {
    await expect(
      provider.update('MyRuntime', 'runtime-12345', 'AWS::BedrockAgentCore::Runtime', desired, previous, {
        expectedRegion: 'us-west-2',
      })
    ).rejects.toThrow(/Refusing to update MyRuntime .*does not match stack state region us-west-2/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('updates when the client region matches the recorded one', async () => {
    mockSend.mockResolvedValue({ agentRuntimeId: 'runtime-12345', status: 'UPDATING' });
    await provider.update('MyRuntime', 'runtime-12345', 'AWS::BedrockAgentCore::Runtime', desired, previous, {
      expectedRegion: 'us-east-1',
    });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0]![0].constructor.name).toBe('UpdateAgentRuntimeCommand');
  });

  it('without a recorded region proceeds and never resolves the client region', async () => {
    const region = vi.fn(() => Promise.resolve('us-west-2'));
    (provider as unknown as { client: { config: { region: unknown } } }).client.config.region = region;
    mockSend.mockResolvedValue({ agentRuntimeId: 'runtime-12345', status: 'UPDATING' });
    await provider.update('MyRuntime', 'runtime-12345', 'AWS::BedrockAgentCore::Runtime', desired, previous);
    expect(region).not.toHaveBeenCalled();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0]![0].constructor.name).toBe('UpdateAgentRuntimeCommand');
  });

  it('a wrong-region refusal comes ahead of the RoleArn check', async () => {
    await expect(
      provider.update('MyRuntime', 'runtime-12345', 'AWS::BedrockAgentCore::Runtime', {}, previous, {
        expectedRegion: 'us-west-2',
      })
    ).rejects.toThrow(/Refusing to update MyRuntime .*does not match stack state region us-west-2/);
    expect(mockSend).not.toHaveBeenCalled();
  });
});
