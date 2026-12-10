/**
 * go-to-k/cdkd#7977: `readResourceAbsence` on the API Gateway (v1 / v2),
 * AppSync and AppConfig Environment SDK providers. A journaled orphan of
 * these types is settled as gone only on the service's own not-found for
 * exactly the recorded id, asked in the stack's region. Types whose id omits
 * the parent the read needs (v1 Authorizer / Resource / Deployment / Stage,
 * v2 Authorizer / Integration / Route / Stage) and the v1 Account singleton
 * are not read.
 *
 * Real provider classes over fake SDK clients.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const aws = vi.hoisted(() => ({
  send: vi.fn(),
  region: 'us-east-1',
}));

function fakeClient(): unknown {
  return {
    config: { region: () => Promise.resolve(aws.region) },
    send: (command: unknown) => aws.send(command),
  };
}

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ apiGateway: fakeClient() }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

vi.mock('@aws-sdk/client-apigatewayv2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-apigatewayv2')>();
  return { ...actual, ApiGatewayV2Client: vi.fn(() => fakeClient()) };
});
vi.mock('@aws-sdk/client-appsync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-appsync')>();
  return { ...actual, AppSyncClient: vi.fn(() => fakeClient()) };
});
vi.mock('@aws-sdk/client-appconfig', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-appconfig')>();
  return { ...actual, AppConfigClient: vi.fn(() => fakeClient()) };
});

import { GetMethodCommand, GetRestApiCommand } from '@aws-sdk/client-api-gateway';
import { GetApiCommand } from '@aws-sdk/client-apigatewayv2';
import {
  GetDataSourceCommand,
  GetGraphqlApiCommand,
  GetResolverCommand,
  ListApiKeysCommand,
} from '@aws-sdk/client-appsync';
import { GetEnvironmentCommand } from '@aws-sdk/client-appconfig';
import { ApiGatewayProvider } from '../../../src/provisioning/providers/apigateway-provider.js';
import { ApiGatewayV2Provider } from '../../../src/provisioning/providers/apigatewayv2-provider.js';
import { AppSyncProvider } from '../../../src/provisioning/providers/appsync-provider.js';
import { AppConfigEnvironmentProvider } from '../../../src/provisioning/providers/appconfig-environment-provider.js';

const CTX = { expectedRegion: 'us-east-1' };

function awsError(name: string): Error {
  const e = new Error(`${name}: message`);
  e.name = name;
  return e;
}

interface Provider {
  readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined>;
}

interface Row {
  type: string;
  make: () => Provider;
  id: string;
  command: new (...args: never[]) => unknown;
  input: Record<string, unknown>;
  notFound: string;
  found: unknown;
  /** An answer naming something else than the asked id. */
  other: unknown;
  malformed: string[];
}

const ROWS: Row[] = [
  {
    type: 'AWS::ApiGateway::RestApi',
    make: () => new ApiGatewayProvider(),
    id: 'abc123defg',
    command: GetRestApiCommand,
    input: { restApiId: 'abc123defg' },
    notFound: 'NotFoundException',
    found: { id: 'abc123defg' },
    other: { id: 'zzz' },
    malformed: ['', 'arn:aws:apigateway:us-east-1::/restapis/abc', 'abc|def'],
  },
  {
    type: 'AWS::ApiGateway::Method',
    make: () => new ApiGatewayProvider(),
    id: 'abc123defg|res123|GET',
    command: GetMethodCommand,
    input: { restApiId: 'abc123defg', resourceId: 'res123', httpMethod: 'GET' },
    notFound: 'NotFoundException',
    found: { httpMethod: 'GET' },
    other: { httpMethod: 'POST' },
    malformed: ['abc123defg|res123', 'abc123defg||GET', 'abc|res|GET|x', 'abc123defg'],
  },
  {
    type: 'AWS::ApiGatewayV2::Api',
    make: () => new ApiGatewayV2Provider(),
    id: 'a1b2c3d4e5',
    command: GetApiCommand,
    input: { ApiId: 'a1b2c3d4e5' },
    notFound: 'NotFoundException',
    found: { ApiId: 'a1b2c3d4e5' },
    other: { ApiId: 'other' },
    malformed: ['', 'a1b2c3d4e5|x', 'arn:aws:apigateway:us-east-1::/apis/a1b2c3d4e5'],
  },
  {
    type: 'AWS::AppSync::GraphQLSchema',
    make: () => new AppSyncProvider(),
    id: 'apiid0123456789',
    command: GetGraphqlApiCommand,
    input: { apiId: 'apiid0123456789' },
    notFound: 'NotFoundException',
    found: { graphqlApi: { apiId: 'apiid0123456789' } },
    other: { graphqlApi: { apiId: 'other' } },
    malformed: ['', 'apiid0123456789|x', 'arn:aws:appsync:us-east-1:123:apis/apiid'],
  },
  {
    type: 'AWS::AppSync::DataSource',
    make: () => new AppSyncProvider(),
    id: 'apiid0123456789|MyDs',
    command: GetDataSourceCommand,
    input: { apiId: 'apiid0123456789', name: 'MyDs' },
    notFound: 'NotFoundException',
    found: { dataSource: { name: 'MyDs' } },
    other: { dataSource: { name: 'Other' } },
    malformed: ['apiid0123456789', 'apiid0123456789|', 'apiid0123456789|MyDs|x', '|MyDs'],
  },
  {
    type: 'AWS::AppSync::Resolver',
    make: () => new AppSyncProvider(),
    id: 'apiid0123456789|Query|getItem',
    command: GetResolverCommand,
    input: { apiId: 'apiid0123456789', typeName: 'Query', fieldName: 'getItem' },
    notFound: 'NotFoundException',
    found: { resolver: { typeName: 'Query', fieldName: 'getItem' } },
    other: { resolver: { typeName: 'Query', fieldName: 'other' } },
    malformed: ['apiid0123456789|Query', 'apiid0123456789|Query|', 'a|Query|getItem|x'],
  },
  {
    type: 'AWS::AppSync::ApiKey',
    make: () => new AppSyncProvider(),
    id: 'apiid0123456789|da2-key123',
    command: ListApiKeysCommand,
    input: { apiId: 'apiid0123456789' },
    notFound: 'NotFoundException',
    found: { apiKeys: [{ id: 'da2-other' }, { id: 'da2-key123' }] },
    other: { apiKeys: [{ id: 'da2-other' }] },
    malformed: ['apiid0123456789', 'apiid0123456789|', 'apiid0123456789|da2|x'],
  },
  {
    type: 'AWS::AppConfig::Environment',
    make: () => new AppConfigEnvironmentProvider(),
    id: 'app1234|env5678',
    command: GetEnvironmentCommand,
    input: { ApplicationId: 'app1234', EnvironmentId: 'env5678' },
    notFound: 'ResourceNotFoundException',
    found: { ApplicationId: 'app1234', Id: 'env5678' },
    other: { ApplicationId: 'app1234', Id: 'envOther' },
    malformed: ['app1234', 'app1234|', '|env5678', 'app1234|env5678|x'],
  },
];

beforeEach(() => {
  aws.region = 'us-east-1';
  aws.send.mockImplementation(() => Promise.reject(new Error('unexpected call')));
});

describe.each(ROWS)('$type', (row) => {
  it('answers true on the exact not-found, asking with the recorded id', async () => {
    aws.send.mockRejectedValueOnce(awsError(row.notFound));
    await expect(row.make().readResourceAbsence(row.id, row.type, CTX)).resolves.toBe(true);
    expect(aws.send).toHaveBeenCalledTimes(1);
    const command = aws.send.mock.calls[0]?.[0] as { input: unknown };
    expect(command).toBeInstanceOf(row.command);
    expect(command.input).toEqual(row.input);
  });

  it('answers false when the resource is found', async () => {
    aws.send.mockResolvedValueOnce(row.found);
    await expect(row.make().readResourceAbsence(row.id, row.type, CTX)).resolves.toBe(false);
  });

  it('answers undefined when the answer names something else', async () => {
    aws.send.mockResolvedValueOnce(row.other);
    await expect(row.make().readResourceAbsence(row.id, row.type, CTX)).resolves.toBeUndefined();
  });

  it.each([
    'InternalFailure',
    'ValidationException',
    'BadRequestException',
    'AccessDeniedException',
  ])('never answers true on %s', async (name) => {
    aws.send.mockRejectedValueOnce(awsError(name));
    await expect(row.make().readResourceAbsence(row.id, row.type, CTX)).rejects.toThrow(name);
  });

  it('answers undefined with no call from a client in another region', async () => {
    aws.region = 'eu-west-1';
    await expect(row.make().readResourceAbsence(row.id, row.type, CTX)).resolves.toBeUndefined();
    expect(aws.send).not.toHaveBeenCalled();
  });

  it('answers undefined with no call for a malformed id form', async () => {
    const provider = row.make();
    for (const id of row.malformed) {
      await expect(provider.readResourceAbsence(id, row.type, CTX)).resolves.toBeUndefined();
    }
    expect(aws.send).not.toHaveBeenCalled();
  });
});

describe('types the providers do not read', () => {
  it.each([
    ['AWS::ApiGateway::Account', () => new ApiGatewayProvider(), 'ApiGatewayAccount'],
    ['AWS::ApiGateway::Authorizer', () => new ApiGatewayProvider(), 'auth12'],
    ['AWS::ApiGateway::Resource', () => new ApiGatewayProvider(), 'res123'],
    ['AWS::ApiGateway::Deployment', () => new ApiGatewayProvider(), 'dep123'],
    ['AWS::ApiGateway::Stage', () => new ApiGatewayProvider(), 'prod'],
    ['AWS::ApiGatewayV2::Authorizer', () => new ApiGatewayV2Provider(), 'auth12'],
    ['AWS::ApiGatewayV2::Integration', () => new ApiGatewayV2Provider(), 'int123'],
    ['AWS::ApiGatewayV2::Route', () => new ApiGatewayV2Provider(), 'route1'],
    ['AWS::ApiGatewayV2::Stage', () => new ApiGatewayV2Provider(), 'prod'],
    ['AWS::AppSync::GraphQLApi', () => new AppSyncProvider(), 'apiid0123456789'],
    ['AWS::AppConfig::Application', () => new AppConfigEnvironmentProvider(), 'app1234|env5678'],
  ] as Array<[string, () => Provider, string]>)(
    '%s answers undefined with no call',
    async (type, make, id) => {
      await expect(make().readResourceAbsence(id, type, CTX)).resolves.toBeUndefined();
      expect(aws.send).not.toHaveBeenCalled();
    }
  );

  it('an ApiKey listing that lacks the key across every page is no proof', async () => {
    aws.send
      .mockResolvedValueOnce({ apiKeys: [{ id: 'da2-a' }], nextToken: 't1' })
      .mockResolvedValueOnce({ apiKeys: [{ id: 'da2-b' }] });
    await expect(
      new AppSyncProvider().readResourceAbsence(
        'apiid0123456789|da2-key123',
        'AWS::AppSync::ApiKey',
        CTX
      )
    ).resolves.toBeUndefined();
    expect(aws.send).toHaveBeenCalledTimes(2);
    expect((aws.send.mock.calls[1]?.[0] as { input: unknown }).input).toEqual({
      apiId: 'apiid0123456789',
      nextToken: 't1',
    });
  });

  it('an ApiKey found on a later page is false', async () => {
    aws.send
      .mockResolvedValueOnce({ apiKeys: [{ id: 'da2-a' }], nextToken: 't1' })
      .mockResolvedValueOnce({ apiKeys: [{ id: 'da2-key123' }] });
    await expect(
      new AppSyncProvider().readResourceAbsence(
        'apiid0123456789|da2-key123',
        'AWS::AppSync::ApiKey',
        CTX
      )
    ).resolves.toBe(false);
  });
});
