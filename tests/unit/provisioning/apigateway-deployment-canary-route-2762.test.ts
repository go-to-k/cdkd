import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    apiGateway: { send: vi.fn(), config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

import { ApiGatewayProvider } from '../../../src/provisioning/providers/apigateway-provider.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';

const RESOURCE_TYPE = 'AWS::ApiGateway::Deployment';
const PROPERTY = 'DeploymentCanarySettings';
const CANARY = { PercentTraffic: 10, UseStageCache: false };

describe('AWS::ApiGateway::Deployment DeploymentCanarySettings (issue #2762)', () => {
  it('is declared unhandledByDesign, not handled, with a rationale naming StageName', () => {
    const provider = new ApiGatewayProvider();
    expect([...provider.handledProperties.get(RESOURCE_TYPE)!]).not.toContain(PROPERTY);
    expect(provider.unhandledByDesign.get(RESOURCE_TYPE)?.get(PROPERTY)).toMatch(/StageName/);
  });

  it.each([
    ['with StageName (the shape AWS accepts)', { StageName: 'live' }],
    ['without StageName (AWS refuses it on either route)', {}],
  ])('routes a canary Deployment %s through Cloud Control', (_label, extra) => {
    const registry = new ProviderRegistry();
    registry.register(RESOURCE_TYPE, new ApiGatewayProvider());

    const decision = registry.getProviderFor({
      resourceType: RESOURCE_TYPE,
      properties: { RestApiId: 'api-id', [PROPERTY]: CANARY, ...extra },
    });
    expect(decision.provisionedBy).toBe('cc-api');
    expect(decision.provider).toBe(registry.getCloudControlProvider());
  });

  it('keeps a plain Deployment on the SDK provider (negative control)', () => {
    const registry = new ProviderRegistry();
    registry.register(RESOURCE_TYPE, new ApiGatewayProvider());

    const decision = registry.getProviderFor({
      resourceType: RESOURCE_TYPE,
      properties: { RestApiId: 'api-id', Description: 'plain' },
    });
    expect(decision.provisionedBy).toBe('sdk');
  });
});
