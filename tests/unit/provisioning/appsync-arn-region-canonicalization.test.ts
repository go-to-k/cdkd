import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-appsync', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-appsync')>(
    '@aws-sdk/client-appsync'
  );
  return {
    ...actual,
    AppSyncClient: vi.fn((config?: { region?: string }) => ({
      send: mockSend,
      // Must echo the constructor's region, as the real client does, so an upper-cased one reaches
      // the ARN builder.
      config: { region: () => Promise.resolve(config?.region ?? 'us-east-1') },
    })),
  };
});

// Must return the override's spelling unfolded, as the real `getAccountInfo` does, or the tests
// pass without the fix.
const { mockGetAccountInfo } = vi.hoisted(() => ({
  mockGetAccountInfo: vi.fn(),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: mockGetAccountInfo,
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => child),
  };
  return {
    getLogger: () => ({
      child: () => child,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { derivePartitionAndUrlSuffix } from '../../../src/utils/aws-partition.js';
import { AppSyncProvider } from '../../../src/provisioning/providers/appsync-provider.js';

describe('AppSyncProvider folds the ARN region segment (issue #1850)', () => {
  const ACCOUNT = '123456789012';
  const originalAwsRegion = process.env['AWS_REGION'];

  const appsyncArn = (region: string, suffix: string) =>
    `arn:${derivePartitionAndUrlSuffix(region).partition}:appsync:${region}:${ACCOUNT}:${suffix}`;

  beforeEach(() => {
    mockSend.mockReset();
    mockGetAccountInfo.mockReset();
    mockGetAccountInfo.mockImplementation((overrideRegion?: string) => {
      const region = overrideRegion || process.env['AWS_REGION'] || 'us-east-1';
      return Promise.resolve({
        accountId: ACCOUNT,
        region,
        partition: derivePartitionAndUrlSuffix(region).partition,
      });
    });
  });

  afterEach(() => {
    if (originalAwsRegion === undefined) delete process.env['AWS_REGION'];
    else process.env['AWS_REGION'] = originalAwsRegion;
  });

  const importInput = (resourceType: string, knownPhysicalId: string, region: string) => ({
    logicalId: 'X',
    resourceType,
    stackName: 'MyStack',
    region,
    properties: {},
    knownPhysicalId,
  });

  it.each([
    ['US-EAST-1', 'us-east-1'],
    ['us-east-1', 'us-east-1'],
    ['Us-East-1', 'us-east-1'],
    ['CN-NORTH-1', 'cn-north-1'],
    ['cn-north-1', 'cn-north-1'],
  ])('import with --region %s records the ARN spelled %s', async (supplied, canonical) => {
    const provider = new AppSyncProvider();

    const result = await provider.import(
      importInput('AWS::AppSync::DataSource', 'abcd1234|myDataSource', supplied)
    );

    expect(result?.attributes?.['DataSourceArn']).toBe(
      appsyncArn(canonical, 'apis/abcd1234/datasources/myDataSource')
    );
    expect(mockGetAccountInfo).toHaveBeenCalledWith(supplied);
  });

  // Keep this expectation literal: the `appsyncArn` helper derives the partition with production
  // code.
  it('records a literal aws-cn ARN for an upper-cased China region', async () => {
    const result = await new AppSyncProvider().import(
      importInput('AWS::AppSync::DataSource', 'abcd1234|myDataSource', 'CN-NORTH-1')
    );

    expect(result?.attributes?.['DataSourceArn']).toBe(
      'arn:aws-cn:appsync:cn-north-1:123456789012:apis/abcd1234/datasources/myDataSource'
    );
  });

  it('an upper-cased region yields a byte-identical ARN to the canonical one', async () => {
    const upper = await new AppSyncProvider().import(
      importInput('AWS::AppSync::DataSource', 'abcd1234|myDataSource', 'US-EAST-1')
    );
    const canonical = await new AppSyncProvider().import(
      importInput('AWS::AppSync::DataSource', 'abcd1234|myDataSource', 'us-east-1')
    );

    expect(upper?.attributes?.['DataSourceArn']).toBe(canonical?.attributes?.['DataSourceArn']);
    expect(canonical?.attributes?.['DataSourceArn']).toBe(
      'arn:aws:appsync:us-east-1:123456789012:apis/abcd1234/datasources/myDataSource'
    );
  });

  // Set `AWS_REGION` before constructing the provider: the region is read at field initialization.
  it.each([
    ['US-EAST-1', 'us-east-1'],
    ['us-east-1', 'us-east-1'],
  ])('create under AWS_REGION=%s records the ARN spelled %s', async (supplied, canonical) => {
    process.env['AWS_REGION'] = supplied;
    const provider = new AppSyncProvider();
    mockSend.mockResolvedValue({ apiKey: { id: 'da2-abcdefghij' } });

    const result = await provider.create('K', 'AWS::AppSync::ApiKey', { ApiId: 'abcd1234' });

    expect(result.attributes?.['Arn']).toBe(
      appsyncArn(canonical, 'apis/abcd1234/apikeys/da2-abcdefghij')
    );
  });

  it.each([
    ['US-EAST-1', 'us-east-1'],
    ['us-east-1', 'us-east-1'],
  ])('update under AWS_REGION=%s records the ARN spelled %s', async (supplied, canonical) => {
    process.env['AWS_REGION'] = supplied;
    const provider = new AppSyncProvider();
    mockSend.mockResolvedValue({});

    const result = await provider.update(
      'X',
      'abcd1234|Query|getItem',
      'AWS::AppSync::Resolver',
      { DataSourceName: 'changed' },
      {}
    );

    expect(result.attributes?.['ResolverArn']).toBe(
      appsyncArn(canonical, 'apis/abcd1234/types/Query/resolvers/getItem')
    );
  });

  it('no recorded ARN carries an upper-cased region segment', async () => {
    process.env['AWS_REGION'] = 'US-EAST-1';
    const provider = new AppSyncProvider();
    mockSend.mockResolvedValue({ dataSource: {} });

    const created = await provider.create('DS', 'AWS::AppSync::DataSource', {
      ApiId: 'abcd1234',
      Name: 'myDataSource',
      Type: 'NONE',
    });
    const imported = await provider.import(
      importInput('AWS::AppSync::Resolver', 'abcd1234|Query|getItem', 'US-EAST-1')
    );

    const arns = [
      ...Object.values(created.attributes ?? {}),
      ...Object.values(imported?.attributes ?? {}),
    ].filter((value): value is string => typeof value === 'string' && value.startsWith('arn:'));

    expect(arns.length).toBeGreaterThanOrEqual(2);
    for (const arn of arns) {
      expect(arn.split(':')[3]).toBe('us-east-1');
    }
  });
});
