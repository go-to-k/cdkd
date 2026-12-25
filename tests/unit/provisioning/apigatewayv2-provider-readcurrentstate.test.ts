import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  GetApiCommand,
  GetAuthorizerCommand,
  GetIntegrationCommand,
  GetRouteCommand,
  GetStageCommand,
  NotFoundException,
} from '@aws-sdk/client-apigatewayv2';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-apigatewayv2', async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    ApiGatewayV2Client: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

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

import { ApiGatewayV2Provider } from '../../../src/provisioning/providers/apigatewayv2-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';

describe('ApiGatewayV2Provider.readCurrentState', () => {
  let provider: ApiGatewayV2Provider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new ApiGatewayV2Provider();
  });

  it('returns CFn-shaped Api fields from GetApi (happy path)', async () => {
    mockSend.mockResolvedValueOnce({
      ApiId: 'abcd1234',
      Name: 'my-api',
      ProtocolType: 'HTTP',
      Description: 'a fancy API',
      CorsConfiguration: { AllowOrigins: ['*'] },
    });

    const result = await provider.readCurrentState(
      'abcd1234',
      'ApiLogical',
      'AWS::ApiGatewayV2::Api'
    );

    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(GetApiCommand);
    expect(result).toEqual({
      Name: 'my-api',
      ProtocolType: 'HTTP',
      Description: 'a fancy API',
      CorsConfiguration: { AllowOrigins: ['*'] },
      Tags: {},
    });
  });

  it('returns RESOURCE_NOT_FOUND when api is gone', async () => {
    mockSend.mockRejectedValueOnce(new NotFoundException({ message: 'gone', $metadata: {} }));

    const result = await provider.readCurrentState('gone', 'ApiLogical', 'AWS::ApiGatewayV2::Api');

    expect(result).toBe(RESOURCE_NOT_FOUND);
  });

  it('returns Stage fields via GetStage using properties.ApiId', async () => {
    mockSend.mockResolvedValueOnce({
      StageName: '$default',
      AutoDeploy: true,
      Description: 'default stage',
    });

    const result = await provider.readCurrentState(
      '$default',
      'StageLogical',
      'AWS::ApiGatewayV2::Stage',
      { ApiId: 'abcd1234' }
    );

    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(GetStageCommand);
    expect(result).toEqual({
      ApiId: 'abcd1234',
      StageName: '$default',
      AutoDeploy: true,
      Description: 'default stage',
      Tags: {},
    });
  });

  it('surfaces Stage Tags from GetStage as a map with aws:* filtered out (#5390)', async () => {
    mockSend.mockResolvedValueOnce({
      StageName: 'prod',
      Tags: { Foo: 'Bar', 'aws:cloudformation:stack-name': 'S' },
    });

    const result = (await provider.readCurrentState('prod', 'StageLogical', 'AWS::ApiGatewayV2::Stage', {
      ApiId: 'abcd1234',
    })) as Record<string, unknown> | undefined;

    expect(result?.Tags).toEqual({ Foo: 'Bar' });
  });

  it('returns Integration fields via GetIntegration using properties.ApiId', async () => {
    mockSend.mockResolvedValueOnce({
      IntegrationType: 'AWS_PROXY',
      IntegrationUri: 'arn:aws:lambda:us-east-1:123:function:my-fn',
      IntegrationMethod: 'POST',
      PayloadFormatVersion: '2.0',
    });

    const result = await provider.readCurrentState(
      'int-1',
      'IntegrationLogical',
      'AWS::ApiGatewayV2::Integration',
      { ApiId: 'abcd1234' }
    );

    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(GetIntegrationCommand);
    expect(result).toEqual({
      ApiId: 'abcd1234',
      IntegrationType: 'AWS_PROXY',
      IntegrationUri: 'arn:aws:lambda:us-east-1:123:function:my-fn',
      IntegrationMethod: 'POST',
      PayloadFormatVersion: '2.0',
    });
  });

  it('returns Route fields via GetRoute using properties.ApiId', async () => {
    mockSend.mockResolvedValueOnce({
      RouteKey: 'GET /pets',
      Target: 'integrations/int-1',
      AuthorizationType: 'JWT',
      AuthorizerId: 'auth-1',
    });

    const result = await provider.readCurrentState(
      'route-1',
      'RouteLogical',
      'AWS::ApiGatewayV2::Route',
      { ApiId: 'abcd1234' }
    );

    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(GetRouteCommand);
    // JWT-auth route: AuthorizerId emitted, AuthorizationScopes default
    // []. NONE-auth Class 1 guard ensures these are excluded on no-auth
    // routes (covered by the round-trip test file).
    expect(result).toEqual({
      ApiId: 'abcd1234',
      RouteKey: 'GET /pets',
      Target: 'integrations/int-1',
      AuthorizationType: 'JWT',
      AuthorizerId: 'auth-1',
      AuthorizationScopes: [],
      // Issue #609: unlike the other backfilled Route properties (which are
      // emit-when-present), ApiKeyRequired gets its AWS default because cdkd
      // actively RESETS it on removal — the read side has to be able to show
      // the reset landed. Same treatment as Stage's AutoDeploy.
      ApiKeyRequired: false,
    });
  });

  it('reads back a TRUE ApiKeyRequired rather than only its default', async () => {
    // The assertion above pins the false DEFAULT; on its own it would also
    // pass if the reverse map hardcoded false. This pins the other polarity.
    mockSend.mockResolvedValueOnce({
      RouteKey: '$default',
      ApiKeyRequired: true,
      ModelSelectionExpression: '$request.body.action',
    });

    const result = await provider.readCurrentState(
      'route-2',
      'RouteLogical',
      'AWS::ApiGatewayV2::Route',
      { ApiId: 'abcd1234' }
    );

    expect(result).toMatchObject({
      ApiKeyRequired: true,
      ModelSelectionExpression: '$request.body.action',
    });
  });

  it('returns Authorizer fields via GetAuthorizer using properties.ApiId', async () => {
    mockSend.mockResolvedValueOnce({
      AuthorizerType: 'JWT',
      Name: 'my-jwt-authorizer',
      IdentitySource: ['$request.header.Authorization'],
      JwtConfiguration: { Audience: ['client-id'], Issuer: 'https://issuer.example.com' },
    });

    const result = await provider.readCurrentState(
      'auth-1',
      'AuthorizerLogical',
      'AWS::ApiGatewayV2::Authorizer',
      { ApiId: 'abcd1234' }
    );

    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(GetAuthorizerCommand);
    // JWT authorizer: only the JWT-side discriminator fields are emitted.
    // AuthorizerUri / AuthorizerPayloadFormatVersion are REQUEST-only
    // and must NOT be present on a JWT result (Class 1 guard).
    expect(result).toEqual({
      ApiId: 'abcd1234',
      AuthorizerType: 'JWT',
      Name: 'my-jwt-authorizer',
      IdentitySource: ['$request.header.Authorization'],
      JwtConfiguration: { Audience: ['client-id'], Issuer: 'https://issuer.example.com' },
    });
  });

  // ─── #609 backfill: Route OperationName emit/omit ──────────────────

  it('emits Route OperationName when AWS returns it (emit-when-present)', async () => {
    mockSend.mockResolvedValueOnce({
      RouteKey: 'GET /pets',
      Target: 'integrations/int-1',
      AuthorizationType: 'NONE',
      OperationName: 'GetPets',
    });

    const result = (await provider.readCurrentState(
      'route-1',
      'RouteLogical',
      'AWS::ApiGatewayV2::Route',
      { ApiId: 'abcd1234' }
    )) as Record<string, unknown> | undefined;

    expect(result!['OperationName']).toBe('GetPets');
  });

  it('omits Route OperationName when AWS does not return it (omit-when-absent)', async () => {
    mockSend.mockResolvedValueOnce({
      RouteKey: 'GET /pets',
      Target: 'integrations/int-1',
      AuthorizationType: 'NONE',
    });

    const result = await provider.readCurrentState(
      'route-1',
      'RouteLogical',
      'AWS::ApiGatewayV2::Route',
      { ApiId: 'abcd1234' }
    );

    expect(result!).not.toHaveProperty('OperationName');
  });

  // ─── #609 backfill: Authorizer REQUEST-discriminated emit/omit ──────

  it('emits AuthorizerResultTtlInSeconds / EnableSimpleResponses on a REQUEST authorizer when present', async () => {
    mockSend.mockResolvedValueOnce({
      AuthorizerType: 'REQUEST',
      Name: 'request-authorizer',
      IdentitySource: ['$request.header.Authorization'],
      AuthorizerUri: 'arn:aws:apigateway:::lambda:path/.../invocations',
      AuthorizerPayloadFormatVersion: '2.0',
      AuthorizerResultTtlInSeconds: 300,
      EnableSimpleResponses: true,
    });

    const result = (await provider.readCurrentState(
      'auth-1',
      'AuthorizerLogical',
      'AWS::ApiGatewayV2::Authorizer',
      { ApiId: 'abcd1234' }
    )) as Record<string, unknown> | undefined;

    expect(result!['AuthorizerResultTtlInSeconds']).toBe(300);
    expect(result!['EnableSimpleResponses']).toBe(true);
  });

  it('emits EnableSimpleResponses=false on a REQUEST authorizer (emit-when-present, not truthy)', async () => {
    mockSend.mockResolvedValueOnce({
      AuthorizerType: 'REQUEST',
      Name: 'request-authorizer',
      IdentitySource: ['$request.header.Authorization'],
      AuthorizerUri: 'arn:aws:apigateway:::lambda:path/.../invocations',
      AuthorizerPayloadFormatVersion: '2.0',
      AuthorizerResultTtlInSeconds: 0,
      EnableSimpleResponses: false,
    });

    const result = (await provider.readCurrentState(
      'auth-1',
      'AuthorizerLogical',
      'AWS::ApiGatewayV2::Authorizer',
      { ApiId: 'abcd1234' }
    )) as Record<string, unknown> | undefined;

    expect(result!).toHaveProperty('EnableSimpleResponses');
    expect(result!['EnableSimpleResponses']).toBe(false);
    expect(result!['AuthorizerResultTtlInSeconds']).toBe(0);
  });

  it('reads AuthorizerResultTtlInSeconds 0 / EnableSimpleResponses false on a REQUEST authorizer when AWS does not return them (#9286)', async () => {
    mockSend.mockResolvedValueOnce({
      AuthorizerType: 'REQUEST',
      Name: 'request-authorizer',
      IdentitySource: ['$request.header.Authorization'],
      AuthorizerUri: 'arn:aws:apigateway:::lambda:path/.../invocations',
      AuthorizerPayloadFormatVersion: '2.0',
    });

    const result = (await provider.readCurrentState(
      'auth-1',
      'AuthorizerLogical',
      'AWS::ApiGatewayV2::Authorizer',
      { ApiId: 'abcd1234' }
    )) as Record<string, unknown> | undefined;

    expect(result!['AuthorizerResultTtlInSeconds']).toBe(0);
    expect(result!['EnableSimpleResponses']).toBe(false);
  });

  it('never emits AuthorizerResultTtlInSeconds / EnableSimpleResponses on a JWT authorizer (REQUEST discriminator guard)', async () => {
    mockSend.mockResolvedValueOnce({
      AuthorizerType: 'JWT',
      Name: 'my-jwt-authorizer',
      IdentitySource: ['$request.header.Authorization'],
      JwtConfiguration: { Audience: ['client-id'], Issuer: 'https://issuer.example.com' },
      // AWS may echo server-side defaults; they must NOT surface on JWT.
      AuthorizerResultTtlInSeconds: 300,
      EnableSimpleResponses: true,
    });

    const result = await provider.readCurrentState(
      'auth-1',
      'AuthorizerLogical',
      'AWS::ApiGatewayV2::Authorizer',
      { ApiId: 'abcd1234' }
    );

    expect(result!).not.toHaveProperty('AuthorizerResultTtlInSeconds');
    expect(result!).not.toHaveProperty('EnableSimpleResponses');
  });

  it('emits IdentityValidationExpression on a REQUEST authorizer when present', async () => {
    mockSend.mockResolvedValueOnce({
      AuthorizerType: 'REQUEST',
      Name: 'request-authorizer',
      IdentitySource: ['$request.header.Authorization'],
      AuthorizerUri: 'arn:aws:apigateway:::lambda:path/.../invocations',
      AuthorizerPayloadFormatVersion: '2.0',
      IdentityValidationExpression: '^Bearer .+$',
    });

    const result = (await provider.readCurrentState(
      'auth-1',
      'AuthorizerLogical',
      'AWS::ApiGatewayV2::Authorizer',
      { ApiId: 'abcd1234' }
    )) as Record<string, unknown> | undefined;

    expect(result!['IdentityValidationExpression']).toBe('^Bearer .+$');
  });

  it('omits IdentityValidationExpression on a REQUEST authorizer when AWS does not return it', async () => {
    mockSend.mockResolvedValueOnce({
      AuthorizerType: 'REQUEST',
      Name: 'request-authorizer',
      IdentitySource: ['$request.header.Authorization'],
      AuthorizerUri: 'arn:aws:apigateway:::lambda:path/.../invocations',
      AuthorizerPayloadFormatVersion: '2.0',
    });

    const result = await provider.readCurrentState(
      'auth-1',
      'AuthorizerLogical',
      'AWS::ApiGatewayV2::Authorizer',
      { ApiId: 'abcd1234' }
    );

    expect(result!).not.toHaveProperty('IdentityValidationExpression');
  });

  it('never emits IdentityValidationExpression on a JWT authorizer (REQUEST discriminator guard)', async () => {
    mockSend.mockResolvedValueOnce({
      AuthorizerType: 'JWT',
      Name: 'my-jwt-authorizer',
      IdentitySource: ['$request.header.Authorization'],
      JwtConfiguration: { Audience: ['client-id'], Issuer: 'https://issuer.example.com' },
      // AWS may echo a server-side default; it must NOT surface on JWT.
      IdentityValidationExpression: '^Bearer .+$',
    });

    const result = await provider.readCurrentState(
      'auth-1',
      'AuthorizerLogical',
      'AWS::ApiGatewayV2::Authorizer',
      { ApiId: 'abcd1234' }
    );

    expect(result!).not.toHaveProperty('IdentityValidationExpression');
  });

  it('emits AuthorizerCredentialsArn on a REQUEST authorizer when present', async () => {
    mockSend.mockResolvedValueOnce({
      AuthorizerType: 'REQUEST',
      Name: 'request-authorizer',
      IdentitySource: ['$request.header.Authorization'],
      AuthorizerUri: 'arn:aws:apigateway:::lambda:path/.../invocations',
      AuthorizerPayloadFormatVersion: '2.0',
      AuthorizerCredentialsArn: 'arn:aws:iam::123456789012:role/RequestAuthorizerRole',
    });

    const result = (await provider.readCurrentState(
      'auth-1',
      'AuthorizerLogical',
      'AWS::ApiGatewayV2::Authorizer',
      { ApiId: 'abcd1234' }
    )) as Record<string, unknown> | undefined;

    expect(result!['AuthorizerCredentialsArn']).toBe(
      'arn:aws:iam::123456789012:role/RequestAuthorizerRole'
    );
  });

  it('reads AuthorizerCredentialsArn empty on a REQUEST authorizer when AWS does not return it (#9286)', async () => {
    mockSend.mockResolvedValueOnce({
      AuthorizerType: 'REQUEST',
      Name: 'request-authorizer',
      IdentitySource: ['$request.header.Authorization'],
      AuthorizerUri: 'arn:aws:apigateway:::lambda:path/.../invocations',
      AuthorizerPayloadFormatVersion: '2.0',
    });

    const result = (await provider.readCurrentState(
      'auth-1',
      'AuthorizerLogical',
      'AWS::ApiGatewayV2::Authorizer',
      { ApiId: 'abcd1234' }
    )) as Record<string, unknown> | undefined;

    expect(result!['AuthorizerCredentialsArn']).toBe('');
  });

  it('never emits AuthorizerCredentialsArn on a JWT authorizer (REQUEST discriminator guard)', async () => {
    mockSend.mockResolvedValueOnce({
      AuthorizerType: 'JWT',
      Name: 'my-jwt-authorizer',
      IdentitySource: ['$request.header.Authorization'],
      JwtConfiguration: { Audience: ['client-id'], Issuer: 'https://issuer.example.com' },
      // AWS may echo a value; it must NOT surface on JWT.
      AuthorizerCredentialsArn: 'arn:aws:iam::123456789012:role/SomeRole',
    });

    const result = await provider.readCurrentState(
      'auth-1',
      'AuthorizerLogical',
      'AWS::ApiGatewayV2::Authorizer',
      { ApiId: 'abcd1234' }
    );

    expect(result!).not.toHaveProperty('AuthorizerCredentialsArn');
  });

  it('returns undefined for sub-resources when properties.ApiId is missing', async () => {
    const result = await provider.readCurrentState(
      'route-id',
      'RouteLogical',
      'AWS::ApiGatewayV2::Route'
    );

    expect(result).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });

  // go-to-k/cdkd#4283: a deleted sub-resource reads as gone, not "no read path".
  it.each([
    'AWS::ApiGatewayV2::Stage',
    'AWS::ApiGatewayV2::Integration',
    'AWS::ApiGatewayV2::Route',
    'AWS::ApiGatewayV2::Authorizer',
  ])('returns RESOURCE_NOT_FOUND for %s when AWS reports NotFound', async (type) => {
    mockSend.mockRejectedValueOnce(new NotFoundException({ message: 'gone', $metadata: {} }));

    const result = await provider.readCurrentState('sub-1', 'Logical', type, {
      ApiId: 'abcd1234',
    });

    expect(result).toBe(RESOURCE_NOT_FOUND);
  });

  it('still rethrows a non-NotFound error', async () => {
    mockSend.mockRejectedValueOnce(
      Object.assign(new Error('denied'), { name: 'AccessDeniedException' })
    );

    await expect(
      provider.readCurrentState('gone', 'ApiLogical', 'AWS::ApiGatewayV2::Api')
    ).rejects.toThrow('denied');
  });

  it('surfaces Tags from GetApi with aws:* filtered out', async () => {
    mockSend.mockResolvedValueOnce({
      Name: 'my-api',
      ProtocolType: 'HTTP',
      Tags: { Foo: 'Bar', 'aws:cdk:path': 'MyStack/MyApi/Resource' },
    });

    const result = (await provider.readCurrentState(
      'abcd1234',
      'ApiLogical',
      'AWS::ApiGatewayV2::Api'
    )) as Record<string, unknown> | undefined;

    // The template's MAP shape (go-to-k/cdkd#5390), not a {Key,Value} list.
    expect(result?.Tags).toEqual({ Foo: 'Bar' });
  });

  it('omits Tags when GetApi returns no user tags', async () => {
    mockSend.mockResolvedValueOnce({
      Name: 'my-api',
      ProtocolType: 'HTTP',
      Tags: { 'aws:cdk:path': 'MyStack/MyApi/Resource' },
    });

    const result = (await provider.readCurrentState(
      'abcd1234',
      'ApiLogical',
      'AWS::ApiGatewayV2::Api'
    )) as Record<string, unknown> | undefined;

    expect(result?.Tags).toEqual({});
  });

  // Structural regression test for the always-emit-placeholder convention
  // (docs/provider-rules.md#readcurrentstate-for-drift-detection). Ensures every user-controllable
  // top-level CFn key is present in the result even when AWS returns
  // the resource with all optional fields undefined / empty. A future
  // refactor that drops a placeholder for any of these keys must update
  // this test consciously — silent regression is structurally prevented.
  it('emits placeholders for every user-controllable top-level key on AWS minimum response (Api)', async () => {
    mockSend.mockResolvedValueOnce({
      ApiId: 'a',
      ProtocolType: 'HTTP',
      // Name / Description / CorsConfiguration / Tags deliberately undefined.
    });

    const result = (await provider.readCurrentState(
      'a',
      'ApiLogical',
      'AWS::ApiGatewayV2::Api'
    )) as Record<string, unknown> | undefined;

    expect(Object.keys(result ?? {}).sort()).toEqual(
      ['CorsConfiguration', 'Description', 'Name', 'ProtocolType', 'Tags'].sort()
    );
    expect(result?.Name).toBe('');
    expect(result?.Description).toBe('');
    expect(result?.CorsConfiguration).toEqual({});
    expect(result?.ProtocolType).toBe('HTTP');
    expect(result?.Tags).toEqual({});
  });
});
