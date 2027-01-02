/**
 * go-to-k/cdkd#7366: `AWS::ApiGateway::Stage`'s `StageName` is optional in
 * CloudFormation, which generates one (measured 2026-11-30: a stage without it
 * was created as `<stack><logicalId><12 random>`), while `CreateStage` requires
 * it. The SDK provider used to refuse a template without it; it now generates
 * the name through the type's rule. `DeploymentId` stays required:
 * CloudFormation refuses its omission too ("DeploymentId cannot be empty").
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { CreateStageCommand } from '@aws-sdk/client-api-gateway';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    apiGateway: {
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));

vi.mock('@aws-sdk/client-api-gateway', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  APIGatewayClient: class {
    send = mockSend;
  },
}));

import { ApiGatewayProvider } from '../../../src/provisioning/providers/apigateway-provider.js';
import { withStackScope } from '../../../src/provisioning/resource-name.js';

const TYPE = 'AWS::ApiGateway::Stage';
const ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const v13 = <T>(fn: () => T, stackName = 'MyStack'): T =>
  withStackScope({ stackName, stackInstanceId: ID, nameGenerations: new Map([['S', 0]]) }, fn);

const sentNames = (): unknown[] =>
  mockSend.mock.calls
    .filter((c) => c[0] instanceof CreateStageCommand)
    .map((c) => (c[0] as CreateStageCommand).input.stageName);

const BASE = { RestApiId: 'api-id', DeploymentId: 'dep-1' };

describe('ApiGatewayProvider Stage create without StageName (#7366)', () => {
  beforeEach(() => {
    mockSend.mockResolvedValue({});
  });

  it('sends a generated name and records it as the physical id and StageName attribute', async () => {
    const result = await v13(() => new ApiGatewayProvider().create('S', TYPE, { ...BASE }));
    const [name] = sentNames();
    expect(name).toMatch(/^MyStack-S-[0-9a-f]{12}$/);
    expect(result.physicalId).toBe(name);
    expect(result.attributes).toEqual({ StageName: name });
  });

  it('a generated name stays within CreateStage limits for a long stack name', async () => {
    await v13(() => new ApiGatewayProvider().create('S', TYPE, { ...BASE }), 'A'.repeat(200));
    const [name] = sentNames();
    expect(typeof name).toBe('string');
    // CreateStage: `[a-zA-Z0-9_-]`, 128 accepted and 129 refused (measured 2026-12-01).
    expect((name as string).length).toBeLessThanOrEqual(128);
    expect(name).toMatch(/^[a-zA-Z0-9_-]+$/);
  });

  it('a declared StageName is sent as declared', async () => {
    const result = await v13(() =>
      new ApiGatewayProvider().create('S', TYPE, { ...BASE, StageName: 'prod' })
    );
    expect(sentNames()).toEqual(['prod']);
    expect(result.physicalId).toBe('prod');
  });

  // Refused before the fix too. The Cloud Control route's fill treats `''` as
  // unset (as for every rule type); CloudFormation's handling is unmeasured.
  it('a declared empty StageName is refused before any call', async () => {
    await expect(
      v13(() => new ApiGatewayProvider().create('S', TYPE, { ...BASE, StageName: '' }))
    ).rejects.toThrow(/StageName must not be empty for API Gateway Stage S/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('DeploymentId is still required (CloudFormation refuses its omission too)', async () => {
    await expect(
      v13(() => new ApiGatewayProvider().create('S', TYPE, { RestApiId: 'api-id' }))
    ).rejects.toThrow(/RestApiId and DeploymentId are required for API Gateway Stage S/);
    expect(mockSend).not.toHaveBeenCalled();
  });
});
