import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  GetAccountCommand,
  GetAuthorizerCommand,
  GetDeploymentCommand,
  GetMethodCommand,
  GetResourceCommand,
  GetStageCommand,
  NotFoundException,
  UpdateMethodCommand,
} from '@aws-sdk/client-api-gateway';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    apiGateway: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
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

import { ApiGatewayProvider } from '../../../src/provisioning/providers/apigateway-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';

describe('ApiGatewayProvider.readCurrentState', () => {
  let provider: ApiGatewayProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new ApiGatewayProvider();
  });

  it('returns CloudWatchRoleArn for AWS::ApiGateway::Account', async () => {
    mockSend.mockResolvedValueOnce({
      cloudwatchRoleArn: 'arn:aws:iam::123:role/cw',
    });

    const result = await provider.readCurrentState(
      'ApiGatewayAccount',
      'AccountLogical',
      'AWS::ApiGateway::Account'
    );

    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(GetAccountCommand);
    expect(result).toEqual({
      CloudWatchRoleArn: 'arn:aws:iam::123:role/cw',
    });
  });

  it('returns CFn-shaped Method fields from GetMethod (composite physicalId)', async () => {
    mockSend.mockResolvedValueOnce({
      httpMethod: 'GET',
      authorizationType: 'NONE',
      methodIntegration: { type: 'AWS_PROXY', uri: 'arn:aws:lambda:...' },
    });

    const result = await provider.readCurrentState(
      'api-1|res-1|GET',
      'MethodLogical',
      'AWS::ApiGateway::Method'
    );

    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(GetMethodCommand);
    // Class 1: AuthorizerId is NOT emitted on AuthorizationType=NONE
    // because it is only valid on CUSTOM / COGNITO_USER_POOLS. See
    // docs/provider-rules.md#readcurrentstate-for-drift-detection.
    expect(result).toEqual({
      RestApiId: 'api-1',
      ResourceId: 'res-1',
      HttpMethod: 'GET',
      AuthorizationType: 'NONE',
      ApiKeyRequired: false,
      OperationName: '',
      RequestValidatorId: '',
      RequestParameters: {},
      RequestModels: {},
      Integration: { Type: 'AWS_PROXY', Uri: 'arn:aws:lambda:...' },
      MethodResponses: [],
    });
  });

  // go-to-k/cdkd#6696: the deploy-time baseline is captured through this
  // read, so a field it never returned was never compared.
  it('returns the Method request settings GetMethod reports', async () => {
    mockSend.mockResolvedValueOnce({
      httpMethod: 'POST',
      authorizationType: 'NONE',
      apiKeyRequired: true,
      operationName: 'CreateOrder',
      requestValidatorId: 'val-1',
      requestParameters: { 'method.request.querystring.id': true },
      requestModels: { 'application/json': 'OrderModel' },
    });

    const result = await provider.readCurrentState(
      'api-1|res-1|POST',
      'MethodLogical',
      'AWS::ApiGateway::Method'
    );

    expect(result).toMatchObject({
      ApiKeyRequired: true,
      OperationName: 'CreateOrder',
      RequestValidatorId: 'val-1',
      RequestParameters: { 'method.request.querystring.id': true },
      RequestModels: { 'application/json': 'OrderModel' },
    });
  });

  describe('Method AuthorizationScopes (go-to-k/cdkd#5408)', () => {
    const cognitoMethod = {
      httpMethod: 'GET',
      authorizationType: 'COGNITO_USER_POOLS',
      authorizerId: 'auth-1',
    };

    it('emits the live scopes on a COGNITO_USER_POOLS method', async () => {
      mockSend.mockResolvedValueOnce({
        ...cognitoMethod,
        authorizationScopes: ['s/read', 's/write'],
      });
      const result = await provider.readCurrentState(
        'api-1|res-1|GET',
        'MethodLogical',
        'AWS::ApiGateway::Method'
      );
      expect((result as Record<string, unknown>)['AuthorizationScopes']).toEqual([
        's/read',
        's/write',
      ]);
    });

    it('emits [] on a COGNITO_USER_POOLS method with no scopes', async () => {
      mockSend.mockResolvedValueOnce({ ...cognitoMethod });
      const result = await provider.readCurrentState(
        'api-1|res-1|GET',
        'MethodLogical',
        'AWS::ApiGateway::Method'
      );
      expect((result as Record<string, unknown>)['AuthorizationScopes']).toEqual([]);
    });

    it('a revert to the recorded scopes diffs against the LIVE scopes', async () => {
      // A console-side scope added to a method whose template declares one:
      // the revert removes only the added scope, never re-adds the declared one.
      mockSend.mockResolvedValueOnce({
        ...cognitoMethod,
        authorizationScopes: ['s/read', 's/console'],
      });
      const live = (await provider.readCurrentState(
        'api-1|res-1|GET',
        'MethodLogical',
        'AWS::ApiGateway::Method'
      )) as Record<string, unknown>;
      mockSend.mockResolvedValueOnce({});
      await provider.update(
        'MethodLogical',
        'api-1|res-1|GET',
        'AWS::ApiGateway::Method',
        { ...live, AuthorizationScopes: ['s/read'] },
        live
      );
      const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateMethodCommand);
      expect(call?.[0].input.patchOperations).toEqual([
        { op: 'remove', path: '/authorizationScopes', value: 's/console' },
      ]);
    });
  });

  it('returns RESOURCE_NOT_FOUND when method is gone', async () => {
    mockSend.mockRejectedValueOnce(new NotFoundException({ message: 'gone', $metadata: {} }));

    const result = await provider.readCurrentState(
      'api-1|res-1|GET',
      'MethodLogical',
      'AWS::ApiGateway::Method'
    );

    expect(result).toBe(RESOURCE_NOT_FOUND);
  });

  it('returns Authorizer fields via GetAuthorizer using properties.RestApiId', async () => {
    mockSend.mockResolvedValueOnce({
      id: 'auth-1',
      name: 'my-authorizer',
      type: 'COGNITO_USER_POOLS',
      providerARNs: ['arn:aws:cognito-idp:us-east-1:123:userpool/x'],
      identitySource: 'method.request.header.Authorization',
    });

    const result = await provider.readCurrentState(
      'auth-1',
      'AuthorizerLogical',
      'AWS::ApiGateway::Authorizer',
      { RestApiId: 'api-1' }
    );

    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(GetAuthorizerCommand);
    expect(result).toEqual({
      RestApiId: 'api-1',
      Name: 'my-authorizer',
      Type: 'COGNITO_USER_POOLS',
      ProviderARNs: ['arn:aws:cognito-idp:us-east-1:123:userpool/x'],
      AuthorizerUri: '',
      AuthorizerCredentials: '',
      IdentitySource: 'method.request.header.Authorization',
      IdentityValidationExpression: '',
    });
  });

  it('Authorizer readCurrentState emits AuthType when AWS returns it (#609 backfill)', async () => {
    mockSend.mockResolvedValueOnce({
      id: 'auth-1',
      name: 'my-authorizer',
      type: 'REQUEST',
      authType: 'custom',
      identitySource: 'method.request.header.Authorization',
    });

    const result = (await provider.readCurrentState(
      'auth-1',
      'AuthorizerLogical',
      'AWS::ApiGateway::Authorizer',
      { RestApiId: 'api-1' }
    )) as Record<string, unknown> | undefined;

    expect(result!['AuthType']).toBe('custom');
  });

  it('Authorizer readCurrentState omits AuthType when AWS does not return it', async () => {
    mockSend.mockResolvedValueOnce({
      id: 'auth-1',
      name: 'my-authorizer',
      type: 'COGNITO_USER_POOLS',
      // No authType (user never templated it).
    });

    const result = await provider.readCurrentState(
      'auth-1',
      'AuthorizerLogical',
      'AWS::ApiGateway::Authorizer',
      { RestApiId: 'api-1' }
    );

    expect(result!).not.toHaveProperty('AuthType');
  });

  it('returns Resource fields via GetResource using properties.RestApiId', async () => {
    mockSend.mockResolvedValueOnce({ id: 'res-1', parentId: 'root', pathPart: 'users' });

    const result = await provider.readCurrentState(
      'res-1',
      'ResourceLogical',
      'AWS::ApiGateway::Resource',
      { RestApiId: 'api-1' }
    );

    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(GetResourceCommand);
    expect(result).toEqual({ RestApiId: 'api-1', ParentId: 'root', PathPart: 'users' });
  });

  it('returns Deployment fields via GetDeployment using properties.RestApiId', async () => {
    mockSend.mockResolvedValueOnce({ id: 'dep-1', description: 'release-1' });

    const result = await provider.readCurrentState(
      'dep-1',
      'DeploymentLogical',
      'AWS::ApiGateway::Deployment',
      { RestApiId: 'api-1' }
    );

    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(GetDeploymentCommand);
    expect(result).toEqual({ RestApiId: 'api-1', Description: 'release-1' });
  });

  it('returns Stage fields via GetStage using properties.RestApiId', async () => {
    mockSend.mockResolvedValueOnce({
      stageName: 'prod',
      deploymentId: 'dep-1',
      description: 'production stage',
    });

    const result = await provider.readCurrentState('prod', 'StageLogical', 'AWS::ApiGateway::Stage', {
      RestApiId: 'api-1',
    });

    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(GetStageCommand);
    expect(result).toEqual({
      RestApiId: 'api-1',
      StageName: 'prod',
      DeploymentId: 'dep-1',
      Description: 'production stage',
      Tags: [],
    });
  });

  // go-to-k/cdkd#6696: GetStage carries the stage's tags.
  it('returns Stage Tags without the aws: tags', async () => {
    mockSend.mockResolvedValueOnce({
      stageName: 'prod',
      deploymentId: 'dep-1',
      tags: { team: 'api', 'aws:cdk:path': 'Stack/Stage' },
    });

    const result = await provider.readCurrentState('prod', 'StageLogical', 'AWS::ApiGateway::Stage', {
      RestApiId: 'api-1',
    });

    expect((result as Record<string, unknown>)['Tags']).toEqual([{ Key: 'team', Value: 'api' }]);
  });

  it('emits Stage TracingEnabled/Variables when GetStage returns them (#609 backfill)', async () => {
    mockSend.mockResolvedValueOnce({
      stageName: 'prod',
      deploymentId: 'dep-1',
      description: 'production stage',
      tracingEnabled: true,
      variables: { appVersion: '1.0.0' },
    });

    const result = await provider.readCurrentState('prod', 'StageLogical', 'AWS::ApiGateway::Stage', {
      RestApiId: 'api-1',
    });

    expect(result).toEqual({
      RestApiId: 'api-1',
      StageName: 'prod',
      DeploymentId: 'dep-1',
      Description: 'production stage',
      TracingEnabled: true,
      Variables: { appVersion: '1.0.0' },
      Tags: [],
    });
  });

  it('emits the six #609-backfilled Stage fields in CFn shape when GetStage returns them', async () => {
    mockSend.mockResolvedValueOnce({
      stageName: 'prod',
      deploymentId: 'dep-1',
      cacheClusterEnabled: true,
      cacheClusterSize: '0.5',
      clientCertificateId: 'cert-123',
      documentationVersion: 'v1',
      accessLogSettings: {
        destinationArn: 'arn:aws:logs:us-east-1:123456789012:log-group:gw',
        format: '$context.requestId',
      },
      canarySettings: {
        percentTraffic: 25,
        deploymentId: 'dep-canary',
        stageVariableOverrides: { flag: 'canary' },
        useStageCache: false,
      },
    });

    const result = await provider.readCurrentState('prod', 'StageLogical', 'AWS::ApiGateway::Stage', {
      RestApiId: 'api-1',
    });

    expect(result).toEqual({
      RestApiId: 'api-1',
      StageName: 'prod',
      DeploymentId: 'dep-1',
      Description: '',
      CacheClusterEnabled: true,
      CacheClusterSize: '0.5',
      ClientCertificateId: 'cert-123',
      DocumentationVersion: 'v1',
      AccessLogSetting: {
        DestinationArn: 'arn:aws:logs:us-east-1:123456789012:log-group:gw',
        Format: '$context.requestId',
      },
      CanarySetting: {
        PercentTraffic: 25,
        DeploymentId: 'dep-canary',
        StageVariableOverrides: { flag: 'canary' },
        UseStageCache: false,
      },
      Tags: [],
    });
  });

  it('rebuilds Stage MethodSettings from the get-stage map in state order, state-declared fields only (issue #966)', async () => {
    mockSend.mockResolvedValueOnce({
      stageName: 'prod',
      deploymentId: 'dep-1',
      // get-stage keys method settings by `{resource_path}/{http_method}` and
      // fills EVERY field with its default — the readback must not leak the
      // undeclared defaults into the drift baseline comparison.
      methodSettings: {
        '*/*': {
          throttlingRateLimit: 100,
          throttlingBurstLimit: 50,
          metricsEnabled: false,
          dataTraceEnabled: false,
          cachingEnabled: false,
          cacheTtlInSeconds: 300,
        },
      },
    });

    const result = (await provider.readCurrentState('prod', 'StageLogical', 'AWS::ApiGateway::Stage', {
      RestApiId: 'api-1',
      MethodSettings: [
        { ResourcePath: '/*', HttpMethod: '*', ThrottlingRateLimit: 100, ThrottlingBurstLimit: 50 },
      ],
    })) as Record<string, unknown> | undefined;

    expect(result?.['MethodSettings']).toEqual([
      { ResourcePath: '/*', HttpMethod: '*', ThrottlingRateLimit: 100, ThrottlingBurstLimit: 50 },
    ]);
  });

  it('still emits Stage MethodSettings entries when AWS returns no methodSettings map at all (issue #966)', async () => {
    // Out-of-band removal of EVERY override: get-stage omits the map. The
    // readback must still emit the state's entries (with the declared fields
    // absent) so the drift SURFACES instead of the key dropping out of the
    // comparison.
    mockSend.mockResolvedValueOnce({
      stageName: 'prod',
      deploymentId: 'dep-1',
    });

    const result = (await provider.readCurrentState('prod', 'StageLogical', 'AWS::ApiGateway::Stage', {
      RestApiId: 'api-1',
      MethodSettings: [
        { ResourcePath: '/*', HttpMethod: '*', ThrottlingRateLimit: 100 },
      ],
    })) as Record<string, unknown> | undefined;

    expect(result?.['MethodSettings']).toEqual([{ ResourcePath: '/*', HttpMethod: '*' }]);
  });

  const readStage = async (
    methodSettings: Record<string, unknown> | undefined,
    MethodSettings?: unknown
  ): Promise<unknown> => {
    mockSend.mockResolvedValueOnce({ stageName: 'prod', deploymentId: 'dep-1', methodSettings });
    const result = (await provider.readCurrentState('prod', 'S', 'AWS::ApiGateway::Stage', {
      RestApiId: 'api-1',
      ...(MethodSettings !== undefined && { MethodSettings }),
    })) as Record<string, unknown>;
    return result['MethodSettings'];
  };

  it('emits a MethodSettings entry the template does not declare, after the declared ones (#9287)', async () => {
    expect(
      await readStage(
        {
          '~1orders/GET': { throttlingRateLimit: 0, metricsEnabled: false },
          '*/*': { throttlingRateLimit: 100, loggingLevel: 'OFF' },
          '~1/POST': { loggingLevel: 'INFO' },
        },
        [{ ResourcePath: '/*', HttpMethod: '*', ThrottlingRateLimit: 100 }]
      )
    ).toEqual([
      { ResourcePath: '/*', HttpMethod: '*', ThrottlingRateLimit: 100 },
      { ResourcePath: '/', HttpMethod: 'POST', LoggingLevel: 'INFO' },
      {
        ResourcePath: '/~1orders',
        HttpMethod: 'GET',
        ThrottlingRateLimit: 0,
        MetricsEnabled: false,
      },
    ]);
  });

  it('emits every entry AWS holds when the template declares none, and no key when AWS holds none (#9287)', async () => {
    expect(await readStage({ '*/*': { throttlingRateLimit: 100 } })).toEqual([
      { ResourcePath: '/*', HttpMethod: '*', ThrottlingRateLimit: 100 },
    ]);
    expect(await readStage({})).toBeUndefined();
    expect(await readStage(undefined)).toBeUndefined();
  });

  it.each(['/orders/{id}', '/~1orders~1{id}', '~1orders~1{id}'])(
    'does not read a declared entry spelled %s as an added one (#9287)',
    async (ResourcePath) => {
      const declared = [{ ResourcePath, HttpMethod: 'GET', ThrottlingRateLimit: 5 }];
      expect(
        await readStage({ '~1orders~1{id}/GET': { throttlingRateLimit: 5 } }, declared)
      ).toEqual(declared);
    }
  );

  it.each(['*/*', '~1/GET', '~1orders/GET', '~1a~1{b}/ANY'])(
    'maps the live key %s to an entry whose patch path is that key (#9287)',
    async (key) => {
      const { methodSettingKey, methodSettingOf } = await import(
        '../../../src/provisioning/providers/apigateway/shared.js'
      );
      expect(methodSettingKey(methodSettingOf(key, {}))).toBe(key);
    }
  );

  it('omits Stage TracingEnabled/Variables when GetStage does not return them (#609 backfill)', async () => {
    mockSend.mockResolvedValueOnce({
      stageName: 'prod',
      deploymentId: 'dep-1',
      description: 'production stage',
    });

    const result = await provider.readCurrentState('prod', 'StageLogical', 'AWS::ApiGateway::Stage', {
      RestApiId: 'api-1',
    });

    expect(result).not.toHaveProperty('TracingEnabled');
    expect(result).not.toHaveProperty('Variables');
  });

  it('returns undefined for sub-resources when properties.RestApiId is missing', async () => {
    const result = await provider.readCurrentState(
      'prod',
      'StageLogical',
      'AWS::ApiGateway::Stage'
    );

    expect(result).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });

  // go-to-k/cdkd#4283: a deleted sub-resource reads as gone, not "no read path".
  it.each([
    ['AWS::ApiGateway::Authorizer', 'auth-1'],
    ['AWS::ApiGateway::Resource', 'res-1'],
    ['AWS::ApiGateway::Deployment', 'dep-1'],
    ['AWS::ApiGateway::Stage', 'prod'],
  ])('returns RESOURCE_NOT_FOUND for %s when AWS reports NotFound', async (type, id) => {
    mockSend.mockRejectedValueOnce(new NotFoundException({ message: 'gone', $metadata: {} }));

    const result = await provider.readCurrentState(id, 'Logical', type, { RestApiId: 'api-1' });

    expect(result).toBe(RESOURCE_NOT_FOUND);
  });

  it('still rethrows a non-NotFound error for a sub-resource', async () => {
    mockSend.mockRejectedValueOnce(
      Object.assign(new Error('denied'), { name: 'AccessDeniedException' })
    );

    await expect(
      provider.readCurrentState('auth-1', 'AuthorizerLogical', 'AWS::ApiGateway::Authorizer', {
        RestApiId: 'api-1',
      })
    ).rejects.toThrow('denied');
  });
});
