import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { AccountIdUnavailableError } from '../../../src/utils/error-handler.js';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-appsync', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-appsync')>(
    '@aws-sdk/client-appsync'
  );
  return {
    ...actual,
    AppSyncClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

const { mockGetAccountInfo } = vi.hoisted(() => ({
  mockGetAccountInfo: vi.fn(),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: mockGetAccountInfo,
}));

const { childLogger } = vi.hoisted(() => ({
  childLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  },
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    child: () => childLogger,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import { AppSyncProvider } from '../../../src/provisioning/providers/appsync-provider.js';

describe('AppSyncProvider records real ARNs for the child types (issue #1681)', () => {
  let provider: AppSyncProvider;

  beforeEach(() => {
    provider = new AppSyncProvider();
    mockSend.mockReset();
    mockGetAccountInfo.mockReset();
    childLogger.warn.mockClear();
    mockGetAccountInfo.mockResolvedValue({
      partition: 'aws',
      region: 'us-east-1',
      accountId: '123456789012',
    });
  });

  it('DataSource records the ARN CreateDataSource reported', async () => {
    const reported =
      'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234/datasources/myDataSource';
    mockSend.mockResolvedValue({ dataSource: { dataSourceArn: reported } });

    const result = await provider.create('DS', 'AWS::AppSync::DataSource', {
      ApiId: 'abcd1234',
      Name: 'myDataSource',
      Type: 'NONE',
    });

    expect(result.physicalId).toBe('abcd1234|myDataSource');
    expect(result.attributes?.['DataSourceArn']).toBe(reported);
  });

  it('Resolver records the ARN CreateResolver reported', async () => {
    const reported =
      'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234/types/Query/resolvers/getItem';
    mockSend.mockResolvedValue({ resolver: { resolverArn: reported } });

    const result = await provider.create('R', 'AWS::AppSync::Resolver', {
      ApiId: 'abcd1234',
      TypeName: 'Query',
      FieldName: 'getItem',
    });

    expect(result.physicalId).toBe('abcd1234|Query|getItem');
    expect(result.attributes?.['ResolverArn']).toBe(reported);
  });

  it.each([
    [
      'AWS::AppSync::DataSource',
      { ApiId: 'abcd1234', Name: 'myDataSource', Type: 'NONE' },
      {},
      'DataSourceArn',
      'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234/datasources/myDataSource',
    ],
    [
      'AWS::AppSync::Resolver',
      { ApiId: 'abcd1234', TypeName: 'Query', FieldName: 'getItem' },
      {},
      'ResolverArn',
      'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234/types/Query/resolvers/getItem',
    ],
  ])(
    '%s reconstructs a real ARN when the create response carries none',
    async (resourceType, properties, response, attributeKey, expected) => {
      mockSend.mockResolvedValue(response);

      const result = await provider.create('X', resourceType, properties);

      expect(result.attributes?.[attributeKey]).toBe(expected);
    }
  );

  it('ApiKey reconstructs the ARN with the plural apikeys segment CloudFormation returns', async () => {
    mockSend.mockResolvedValue({ apiKey: { id: 'da2-abcdefghij' } });

    const result = await provider.create('K', 'AWS::AppSync::ApiKey', { ApiId: 'abcd1234' });

    expect(result.physicalId).toBe('abcd1234|da2-abcdefghij');
    expect(result.attributes?.['Arn']).toBe(
      'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234/apikeys/da2-abcdefghij'
    );
    expect(result.attributes?.['ApiKey']).toBe('da2-abcdefghij');
  });

  it.each([
    [
      'AWS::AppSync::DataSource',
      'abcd1234|myDataSource',
      { Name: 'myDataSource', Description: 'changed' },
      {
        DataSourceArn:
          'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234/datasources/myDataSource',
        Name: 'myDataSource',
      },
    ],
    [
      'AWS::AppSync::Resolver',
      'abcd1234|Query|getItem',
      { DataSourceName: 'changed' },
      {
        ResolverArn:
          'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234/types/Query/resolvers/getItem',
      },
    ],
    [
      'AWS::AppSync::ApiKey',
      'abcd1234|da2-abcdefghij',
      { Description: 'changed' },
      {
        ApiKey: 'da2-abcdefghij',
        Arn: 'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234/apikeys/da2-abcdefghij',
      },
    ],
  ])(
    'update of %s reports the healed attribute set',
    async (resourceType, physicalId, properties, expected) => {
      mockSend.mockResolvedValue({});

      const result = await provider.update('X', physicalId, resourceType, properties, {});

      expect(result.attributes).toEqual(expected);
    }
  );

  it.each([
    ['AWS::AppSync::Resolver', 'abcd1234|a|b|c', { DataSourceName: 'changed' }],
    ['AWS::AppSync::DataSource', 'abcd1234|a|b|c', { Name: 'a', Description: 'changed' }],
    ['AWS::AppSync::ApiKey', 'abcd1234|a|b|c', { Description: 'changed' }],
  ])('update of a mis-arity %s id reports no attributes', async (resourceType, id, props) => {
    mockSend.mockResolvedValue({});

    const result = await provider.update('X', id, resourceType, props, {});

    expect(result.attributes).toBeUndefined();
  });

  it.each([
    [
      'AWS::AppSync::DataSource',
      { ApiId: 'a', Name: 'ds', Type: 'NONE' },
      {},
      'abcd1234|ds',
      'DataSourceArn',
      'Name',
    ],
    [
      'AWS::AppSync::Resolver',
      { ApiId: 'a', TypeName: 'Query', FieldName: 'f' },
      {},
      'a|Query|f',
      'ResolverArn',
      undefined,
    ],
    [
      'AWS::AppSync::ApiKey',
      { ApiId: 'a' },
      { apiKey: { id: 'da2-k' } },
      'a|da2-k',
      'Arn',
      'ApiKey',
    ],
  ])(
    'create of %s SUCCEEDS with the ARN omitted when the ARN build fails',
    async (resourceType, properties, response, _id, arnKey, survivingKey) => {
      mockSend.mockResolvedValue(response);
      mockGetAccountInfo.mockRejectedValue(new Error('sts exploded'));

      const result = await provider.create('X', resourceType, properties);

      expect(result.physicalId).toBeTruthy();
      expect(Object.hasOwn(result.attributes ?? {}, arnKey)).toBe(false);
      if (survivingKey) {
        expect(result.attributes?.[survivingKey]).toBeDefined();
      }
    }
  );

  it.each([
    ['cn-north-1', 'aws-cn'],
    ['us-gov-west-1', 'aws-us-gov'],
    ['us-east-1', 'aws'],
  ])('rebuilds the ARN with the partition implied by region %s', async (region, partition) => {
    mockGetAccountInfo.mockResolvedValue({
      partition: 'aws', // Deliberately `aws`: the partition must be derived from the region instead.
      region,
      accountId: '123456789012',
    });
    mockSend.mockResolvedValue({});

    const result = await provider.update(
      'X',
      'abcd1234|myDataSource',
      'AWS::AppSync::DataSource',
      { Name: 'myDataSource', Description: 'changed' },
      {}
    );

    expect(result.attributes?.['DataSourceArn']).toBe(
      `arn:${partition}:appsync:${region}:123456789012:apis/abcd1234/datasources/myDataSource`
    );
  });

  it('no child type records a wildcard-bearing ARN', async () => {
    const cases: Array<[string, Record<string, unknown>, unknown]> = [
      [
        'AWS::AppSync::DataSource',
        { ApiId: 'abcd1234', Name: 'myDataSource', Type: 'NONE' },
        { dataSource: {} },
      ],
      [
        'AWS::AppSync::Resolver',
        { ApiId: 'abcd1234', TypeName: 'Query', FieldName: 'getItem' },
        { resolver: {} },
      ],
      ['AWS::AppSync::ApiKey', { ApiId: 'abcd1234' }, { apiKey: { id: 'da2-abcdefghij' } }],
    ];

    for (const [resourceType, properties, response] of cases) {
      mockSend.mockReset();
      mockSend.mockResolvedValue(response);

      const result = await provider.create('X', resourceType, properties);

      const arnValues = Object.entries(result.attributes ?? {}).filter(
        ([, value]) => typeof value === 'string' && value.startsWith('arn:')
      );
      expect(arnValues.length).toBeGreaterThanOrEqual(1);
      for (const [key, value] of arnValues) {
        expect(`${resourceType}.${key}=${String(value)}`).not.toContain(':*:');
      }
    }
  });

  it('threads the provider region into the ARN builder', async () => {
    mockSend.mockResolvedValue({ apiKey: { id: 'da2-abcdefghij' } });

    await provider.create('K', 'AWS::AppSync::ApiKey', { ApiId: 'abcd1234' });

    expect(mockGetAccountInfo).toHaveBeenCalledWith('us-east-1');
  });
});

describe('AppSyncProvider.import records the child ARN attributes (issue #1728)', () => {
  let provider: AppSyncProvider;

  const importInput = (resourceType: string, knownPhysicalId?: string) => ({
    logicalId: 'X',
    resourceType,
    stackName: 'MyStack',
    region: 'us-east-1',
    properties: {},
    ...(knownPhysicalId !== undefined && { knownPhysicalId }),
  });

  beforeEach(() => {
    provider = new AppSyncProvider();
    mockSend.mockReset();
    mockGetAccountInfo.mockReset();
    childLogger.warn.mockClear();
    mockGetAccountInfo.mockResolvedValue({
      partition: 'aws',
      region: 'us-east-1',
      accountId: '123456789012',
    });
  });

  it.each([
    [
      'AWS::AppSync::DataSource',
      'abcd1234|myDataSource',
      {
        DataSourceArn:
          'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234/datasources/myDataSource',
        Name: 'myDataSource',
      },
    ],
    [
      'AWS::AppSync::Resolver',
      'abcd1234|Query|getItem',
      {
        ResolverArn:
          'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234/types/Query/resolvers/getItem',
      },
    ],
    [
      'AWS::AppSync::ApiKey',
      'abcd1234|da2-abcdefghij',
      {
        ApiKey: 'da2-abcdefghij',
        Arn: 'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234/apikeys/da2-abcdefghij',
      },
    ],
  ])('import of %s records the same attribute set create() does', async (type, id, expected) => {
    const result = await provider.import(importInput(type, id));

    expect(result).toEqual({ physicalId: id, attributes: expected });
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('import of AWS::AppSync::GraphQLApi records the ApiId / Arn / GraphQLUrl create() records (issue #3414)', async () => {
    mockSend.mockResolvedValueOnce({
      graphqlApi: {
        apiId: 'abcd1234',
        arn: 'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234',
        uris: { GRAPHQL: 'https://example.appsync-api.us-east-1.amazonaws.com/graphql' },
      },
    });

    const result = await provider.import(importInput('AWS::AppSync::GraphQLApi', 'abcd1234'));

    expect(result).toEqual({
      physicalId: 'abcd1234',
      attributes: {
        ApiId: 'abcd1234',
        Arn: 'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234',
        GraphQLUrl: 'https://example.appsync-api.us-east-1.amazonaws.com/graphql',
      },
    });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0]?.[0].input).toEqual({ apiId: 'abcd1234' });
  });

  it('import of AWS::AppSync::GraphQLApi omits a member the read did not report rather than recording an empty string', async () => {
    mockSend.mockResolvedValueOnce({ graphqlApi: { apiId: 'abcd1234' } });

    const result = await provider.import(importInput('AWS::AppSync::GraphQLApi', 'abcd1234'));

    expect(result).toEqual({ physicalId: 'abcd1234', attributes: { ApiId: 'abcd1234' } });
    expect(result?.attributes).not.toHaveProperty('Arn');
    expect(result?.attributes).not.toHaveProperty('GraphQLUrl');
  });

  it('carries the API key inside the composite physicalId, not only in attributes (issue #2847)', async () => {
    const apiKeyId = 'da2-abcdefghij';
    const result = await provider.import(
      importInput('AWS::AppSync::ApiKey', `abcd1234|${apiKeyId}`)
    );

    expect(result?.attributes?.['ApiKey']).toBe(apiKeyId);
    expect(result?.physicalId).toContain(apiKeyId);
  });

  // Assert a prefix: `not.toContain(':*:')` also passes when the ARN is absent.
  it('records a real, non-wildcard ARN for an imported child', async () => {
    const result = await provider.import(
      importInput('AWS::AppSync::DataSource', 'abcd1234|myDataSource')
    );

    const arn = result?.attributes?.['DataSourceArn'];
    expect(typeof arn).toBe('string');
    expect(arn as string).toMatch(/^arn:aws:appsync:us-east-1:123456789012:/);
    expect(arn as string).not.toContain(':*:');
  });

  it.each([
    ['AWS::AppSync::Resolver', 'abcd1234|a|b|c'],
    ['AWS::AppSync::GraphQLSchema', 'abcd1234'],
  ])('import of %s still adopts with an empty attribute map', async (type, id) => {
    const result = await provider.import(importInput(type, id));

    expect(result).toEqual({ physicalId: id, attributes: {} });
  });

  it('import SUCCEEDS, keeping the account-independent keys, when the ARN build throws', async () => {
    mockGetAccountInfo.mockRejectedValue(new Error('sts exploded'));

    const result = await provider.import(
      importInput('AWS::AppSync::DataSource', 'abcd1234|myDataSource')
    );

    expect(result).toEqual({
      physicalId: 'abcd1234|myDataSource',
      attributes: { Name: 'myDataSource' },
    });
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('its ARN attribute was NOT recorded')
    );
  });

  it('import records NO ARN when STS could not name the account', async () => {
    mockGetAccountInfo.mockRejectedValue(
      new AccountIdUnavailableError('Cannot determine the AWS account id: STS unreachable.')
    );

    const result = await provider.import(
      importInput('AWS::AppSync::DataSource', 'abcd1234|myDataSource')
    );

    expect(result).toEqual({
      physicalId: 'abcd1234|myDataSource',
      attributes: { Name: 'myDataSource' },
    });
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('its ARN attribute was NOT recorded')
    );
  });

  it('update reports NO attributes when the account is unknown', async () => {
    mockSend.mockResolvedValue({});
    mockGetAccountInfo.mockRejectedValue(
      new AccountIdUnavailableError('Cannot determine the AWS account id: STS unreachable.')
    );

    const result = await provider.update(
      'X',
      'abcd1234|myDataSource',
      'AWS::AppSync::DataSource',
      { Name: 'myDataSource', Description: 'changed' },
      {}
    );

    expect(result.attributes).toBeUndefined();
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('could not rebuild its ARN attribute')
    );
  });

  it('builds the ARN from the import input region, not the client region', async () => {
    mockGetAccountInfo.mockImplementation((region?: string) =>
      Promise.resolve({ accountId: '123456789012', region: region ?? 'us-east-1', partition: 'aws' })
    );

    const result = await provider.import({
      ...importInput('AWS::AppSync::DataSource', 'abcd1234|myDataSource'),
      region: 'eu-west-1',
    });

    expect(mockGetAccountInfo).toHaveBeenCalledWith('eu-west-1');
    expect(result?.attributes?.['DataSourceArn']).toBe(
      'arn:aws:appsync:eu-west-1:123456789012:apis/abcd1234/datasources/myDataSource'
    );
  });

  it('import of a child with no known physical id still returns null', async () => {
    expect(await provider.import(importInput('AWS::AppSync::DataSource'))).toBeNull();
  });
});
