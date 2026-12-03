import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend, mockS3Send, warnSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  mockS3Send: vi.fn(),
  warnSpy: vi.fn(),
}));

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

vi.mock('@aws-sdk/client-s3', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-s3')>('@aws-sdk/client-s3');
  return {
    ...actual,
    S3Client: vi.fn(() => ({
      send: mockS3Send,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});

// Never reach STS for the Ref ARN (issue #1681).
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

import { CreateResolverCommand } from '@aws-sdk/client-appsync';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { AppSyncProvider } from '../../../src/provisioning/providers/appsync-provider.js';

/**
 * go-to-k/cdkd#7627: a Resolver's `refuseCreate` runs the SAME synchronous
 * mapping `create()` runs before its first AWS call
 * (`mapResolverConfigUntilFetch`), so the two cannot drift. Each shape here is
 * driven through both: a shape `create()` refuses (or crashes on) before any
 * call is refused by `refuseCreate` with the byte-identical message, and a
 * shape `create()` gets past is not refused.
 */
const TYPE = 'AWS::AppSync::Resolver';
const BASE = { ApiId: 'api1', TypeName: 'Query', FieldName: 'f' };

function s3Body(text: string): { Body: { transformToString: () => Promise<string> } } {
  return { Body: { transformToString: () => Promise.resolve(text) } };
}

function refuseError(props: Record<string, unknown>): Error | undefined {
  try {
    new AppSyncProvider().refuseCreate('R', TYPE, structuredClone(props));
    return undefined;
  } catch (error) {
    return error as Error;
  }
}

async function createError(props: Record<string, unknown>): Promise<Error | undefined> {
  try {
    await new AppSyncProvider().create('R', TYPE, structuredClone(props));
    return undefined;
  } catch (error) {
    return error as Error;
  }
}

beforeEach(() => {
  mockSend.mockReset();
  mockS3Send.mockReset();
  warnSpy.mockReset();
  mockSend.mockResolvedValue({
    resolver: { resolverArn: 'arn:aws:appsync:us-east-1:123456789012:apis/api1/types/Query/resolvers/f' },
  });
  mockS3Send.mockResolvedValue(s3Body('body'));
});

describe('AppSync Resolver refuseCreate == create() pre-flight (#7627)', () => {
  // Schema-invalid nulls: `create()` reads a member off null before any call;
  // the pre-flight runs the same read, so both fail with the same wrapped text.
  it.each([
    ['Runtime: null', { ...BASE, Runtime: null, Code: 'c' }],
    ['PipelineConfig: null', { ...BASE, Kind: 'PIPELINE', PipelineConfig: null }],
    ['malformed CachingConfig', { ...BASE, RequestMappingTemplate: 't', CachingConfig: 'x' }],
    ['malformed SyncConfig', { ...BASE, SyncConfig: ['x'] }],
    ['non-s3 CodeS3Location', { ...BASE, CodeS3Location: 'https://example.com/code.js' }],
    [
      'non-string RequestMappingTemplateS3Location',
      { ...BASE, RequestMappingTemplateS3Location: { 'Fn::GetAtt': ['A', 'B'] } },
    ],
  ])('%s: both refuse with the same message, before any call', async (_name, props) => {
    const refused = refuseError(props);
    const created = await createError(props);
    expect(refused).toBeDefined();
    expect(created).toBeDefined();
    expect(refused!.message).toBe(created!.message);
    expect(refused!.message).toMatch(/^Failed to create Resolver R: /);
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockS3Send).not.toHaveBeenCalled();
  });

  it.each([
    ['UNIT, inline templates', { ...BASE, DataSourceName: 'ds', RequestMappingTemplate: 'q' }],
    [
      'APPSYNC_JS runtime + pipeline',
      {
        ...BASE,
        Kind: 'PIPELINE',
        PipelineConfig: { Functions: ['fn1'] },
        Runtime: { Name: 'APPSYNC_JS', RuntimeVersion: '1.0.0' },
        Code: 'export function request() {}',
        CachingConfig: { Ttl: 60, CachingKeys: ['$context.arguments.id'] },
        SyncConfig: { ConflictDetection: 'VERSION', ConflictHandler: 'AUTOMERGE' },
      },
    ],
    ['valid s3 CodeS3Location', { ...BASE, CodeS3Location: 's3://bucket/code.js' }],
    // Only the checks before the first GetObject are pre-call: a malformed
    // CachingConfig AFTER a fetched pair fails create() after that call, so
    // refuseCreate does not claim it.
    [
      'fetched pair, then a malformed CachingConfig',
      { ...BASE, CodeS3Location: 's3://bucket/code.js', CachingConfig: 'x' },
    ],
  ])('%s: refuseCreate passes', (_name, props) => {
    expect(refuseError(props)).toBeUndefined();
  });

  it('create() maps every pair, fetching each *S3Location in order', async () => {
    mockS3Send
      .mockResolvedValueOnce(s3Body('request-body'))
      .mockResolvedValueOnce(s3Body('code-body'));
    const props = {
      ...BASE,
      RequestMappingTemplateS3Location: 's3://bucket/req.vtl',
      ResponseMappingTemplate: 'inline-response',
      CodeS3Location: 's3://bucket/code.js',
      CachingConfig: { Ttl: 30 },
      MaxBatchSize: 5,
    };
    expect(refuseError(props)).toBeUndefined();
    expect(await createError(props)).toBeUndefined();

    const keys = mockS3Send.mock.calls.map((c) => (c[0] as GetObjectCommand).input.Key);
    expect(keys).toEqual(['req.vtl', 'code.js']);
    const createCall = mockSend.mock.calls.find((c) => c[0] instanceof CreateResolverCommand);
    expect(createCall![0].input).toMatchObject({
      requestMappingTemplate: 'request-body',
      responseMappingTemplate: 'inline-response',
      code: 'code-body',
      cachingConfig: { ttl: 30 },
      maxBatchSize: 5,
    });
  });

  it('a both-set pair warns once on create(), never from refuseCreate', async () => {
    const props = { ...BASE, Code: 'inline', CodeS3Location: 's3://bucket/code.js' };
    expect(refuseError(props)).toBeUndefined();
    expect(warnSpy).not.toHaveBeenCalled();

    expect(await createError(props)).toBeUndefined();
    const bothSet = warnSpy.mock.calls.filter((c) => String(c[0]).includes('both Code and'));
    expect(bothSet).toHaveLength(1);
    expect(mockS3Send).not.toHaveBeenCalled();
  });
});
