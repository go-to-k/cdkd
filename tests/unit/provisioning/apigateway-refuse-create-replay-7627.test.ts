import { describe, it, expect } from 'vite-plus/test';
import { ApiGatewayProvider } from '../../../src/provisioning/providers/apigateway-provider.js';

const PROPS: Record<string, unknown> = {
  RestApiId: 'api-1|x',
  ResourceId: 'res-1',
  HttpMethod: 'GET',
  AuthorizationType: 'NONE',
};

describe('API Gateway Method refuseCreate under a state replay (#7627)', () => {
  it('refused on a deploy', () => {
    expect(() =>
      new ApiGatewayProvider().refuseCreate('M', 'AWS::ApiGateway::Method', structuredClone(PROPS))
    ).toThrow(/contains '\|'/);
  });

  it('not refused on a replay, as create() warns instead', () => {
    expect(() =>
      new ApiGatewayProvider().refuseCreate('M', 'AWS::ApiGateway::Method', structuredClone(PROPS), {
        replayingState: true,
      })
    ).not.toThrow();
  });

  it('AWS::ApiGateway::Account refuses nothing before its call', () => {
    expect(() =>
      new ApiGatewayProvider().refuseCreate('A', 'AWS::ApiGateway::Account', {})
    ).not.toThrow();
  });
});
