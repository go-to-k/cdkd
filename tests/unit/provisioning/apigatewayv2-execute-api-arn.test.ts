import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { CreateApiCommand, DeleteCorsConfigurationCommand } from '@aws-sdk/client-apigatewayv2';

const mockSend = vi.fn();
const regionFn = vi.fn(() => Promise.resolve('us-east-1'));

vi.mock('@aws-sdk/client-apigatewayv2', async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    ApiGatewayV2Client: vi.fn(() => ({
      send: mockSend,
      config: { region: regionFn },
    })),
  };
});

const mockGetAccountInfo = vi.fn();
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return { ...orig, getAccountInfo: (...args: unknown[]) => mockGetAccountInfo(...args) };
});

const warn = vi.fn();
const debug = vi.fn();
vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug, info: vi.fn(), warn, error: vi.fn(), child: vi.fn((): unknown => child) };
  return { getLogger: () => child };
});

const { ApiGatewayV2Provider } = await import(
  '../../../src/provisioning/providers/apigatewayv2-provider.js'
);
const { AccountIdUnavailableError } = await import('../../../src/utils/error-handler.js');

const createApi = async () => {
  const provider = new ApiGatewayV2Provider();
  return provider.create('Api', 'AWS::ApiGatewayV2::Api', { Name: 'n', ProtocolType: 'HTTP' });
};

describe('AWS::ApiGatewayV2::Api ExecuteApiArn', () => {
  beforeEach(() => {
    mockSend.mockReset();
    mockGetAccountInfo.mockReset();
    warn.mockReset();
    debug.mockReset();
    regionFn.mockReset();
    regionFn.mockResolvedValue('us-east-1');
    mockSend.mockResolvedValue({ ApiId: 'abc123', ApiEndpoint: 'https://abc123.example' });
  });

  it('records the constructed ARN alongside ApiId and ApiEndpoint', async () => {
    mockGetAccountInfo.mockResolvedValue({
      accountId: '111122223333',
      region: 'us-east-1',
      partition: 'aws',
    });
    const result = await createApi();
    expect(result.attributes).toEqual({
      ApiId: 'abc123',
      ApiEndpoint: 'https://abc123.example',
      ExecuteApiArn: 'arn:aws:execute-api:us-east-1:111122223333:abc123',
    });
  });

  it('resolves the account for the CLIENT’s region, not the ambient default', async () => {
    // Keep the region non-default, or a hardcoded `us-east-1` in production would pass.
    regionFn.mockResolvedValue('ap-northeast-1');
    mockGetAccountInfo.mockResolvedValue({
      accountId: '111122223333',
      region: 'ap-northeast-1',
      partition: 'aws',
    });
    const result = await createApi();
    expect(mockGetAccountInfo).toHaveBeenCalledWith('ap-northeast-1');
    expect(result.attributes?.['ExecuteApiArn']).toBe(
      'arn:aws:execute-api:ap-northeast-1:111122223333:abc123'
    );
  });

  it('derives the partition rather than hardcoding `aws`', async () => {
    mockGetAccountInfo.mockResolvedValue({
      accountId: '111122223333',
      region: 'cn-north-1',
      partition: 'aws-cn',
    });
    const result = await createApi();
    expect(result.attributes?.['ExecuteApiArn']).toBe(
      'arn:aws-cn:execute-api:cn-north-1:111122223333:abc123'
    );
  });

  it('canonicalizes the region segment (defence in depth)', async () => {
    // The real `getAccountInfo` never returns an upper-cased region; only the mock can drive this
    // fold.
    mockGetAccountInfo.mockResolvedValue({
      accountId: '111122223333',
      region: 'US-EAST-1',
      partition: 'aws',
    });
    const result = await createApi();
    expect(result.attributes?.['ExecuteApiArn']).toBe(
      'arn:aws:execute-api:us-east-1:111122223333:abc123'
    );
  });

  it('records NOTHING and warns when the account is unknown (issue #1730)', async () => {
    mockGetAccountInfo.mockRejectedValue(
      new AccountIdUnavailableError('Cannot determine the AWS account id: STS unreachable.')
    );
    const result = await createApi();
    expect(result.attributes).toEqual({
      ApiId: 'abc123',
      ApiEndpoint: 'https://abc123.example',
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /^The ExecuteApiArn attribute for API abc123 is NOT recorded: Cannot determine the AWS account id/
      )
    );
  });

  it('does NOT report a non-account failure as the unknown-account omission', async () => {
    mockGetAccountInfo.mockRejectedValue(new TypeError('x'));
    const result = await createApi();
    expect(result.attributes?.['ExecuteApiArn']).toBeUndefined();
    const warned = warn.mock.calls.map((call) => String(call[0]));
    expect(warned.some((m) => m.includes('is NOT recorded:'))).toBe(false);
    expect(warned).toContainEqual(
      expect.stringContaining('Could not build the ExecuteApiArn attribute for API abc123 (TypeError)')
    );
  });

  it('still creates the API when the ARN cannot be built, and WARNS', async () => {
    regionFn.mockRejectedValueOnce(new Error('no region configured'));
    const result = await createApi();
    expect(result.physicalId).toBe('abc123');
    expect(result.attributes?.['ExecuteApiArn']).toBeUndefined();
    expect(result.attributes?.['ApiId']).toBe('abc123');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ExecuteApiArn'));
  });

  it('builds the ARN from the CREATE response id, not from a request field', async () => {
    mockGetAccountInfo.mockResolvedValue({
      accountId: '111122223333',
      region: 'us-east-1',
      partition: 'aws',
    });
    mockSend.mockResolvedValue({ ApiId: 'fromResponse', ApiEndpoint: 'https://x.example' });
    const result = await createApi();
    expect(result.attributes?.['ExecuteApiArn']).toContain(':fromResponse');
    expect(mockSend.mock.calls[0]![0]).toBeInstanceOf(CreateApiCommand);
  });
});

describe('AWS::ApiGatewayV2::Api ExecuteApiArn on the import and update paths', () => {
  const ACCOUNT = {
    accountId: '111122223333',
    region: 'us-east-1',
    partition: 'aws',
  };

  beforeEach(() => {
    mockSend.mockReset();
    mockGetAccountInfo.mockReset();
    warn.mockReset();
    debug.mockReset();
    regionFn.mockReset();
    regionFn.mockResolvedValue('us-east-1');
    mockGetAccountInfo.mockResolvedValue(ACCOUNT);
  });

  it('records the same attributes on IMPORT as on create', async () => {
    mockSend.mockResolvedValue({ ApiId: 'imported1', ApiEndpoint: 'https://imported.example' });
    const provider = new ApiGatewayV2Provider();
    const result = await provider.import({
      logicalId: 'Api',
      resourceType: 'AWS::ApiGatewayV2::Api',
      stackName: 'Stack',
      region: 'us-east-1',
      properties: {},
      knownPhysicalId: 'imported1',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    expect(result?.physicalId).toBe('imported1');
    expect(result?.attributes).toEqual({
      ApiId: 'imported1',
      ApiEndpoint: 'https://imported.example',
      ExecuteApiArn: 'arn:aws:execute-api:us-east-1:111122223333:imported1',
    });
  });

  it('HEALS a record written before the attribute existed, on update', async () => {
    mockSend.mockResolvedValue({ ApiId: 'api1', ApiEndpoint: 'https://healed.example' });
    const provider = new ApiGatewayV2Provider();
    const result = await provider.update(
      'Api',
      'api1',
      'AWS::ApiGatewayV2::Api',
      { Name: 'after', ProtocolType: 'HTTP' },
      { Name: 'before', ProtocolType: 'HTTP' }
    );
    expect(result.attributes).toEqual({
      ApiId: 'api1',
      ApiEndpoint: 'https://healed.example',
      ExecuteApiArn: 'arn:aws:execute-api:us-east-1:111122223333:api1',
    });
  });

  it('carries the old map forward on the CORS-only arm rather than truncating it', async () => {
    // CORS must be removed: identical properties take the early return and never reach the guard.
    const provider = new ApiGatewayV2Provider();
    const result = await provider.update(
      'Api',
      'api1',
      'AWS::ApiGatewayV2::Api',
      { Name: 'same', ProtocolType: 'HTTP' },
      { Name: 'same', ProtocolType: 'HTTP', CorsConfiguration: { AllowOrigins: ['*'] } }
    );
    expect(result.attributes).toBeUndefined();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0]![0]).toBeInstanceOf(DeleteCorsConfigurationCommand);
    expect(mockGetAccountInfo).not.toHaveBeenCalled();
  });

  it('carries the old map forward when the ARN cannot be built, rather than erasing it', async () => {
    mockGetAccountInfo.mockRejectedValue(
      new AccountIdUnavailableError('Cannot determine the AWS account id: STS unreachable.')
    );
    mockSend.mockResolvedValue({ ApiId: 'api1', ApiEndpoint: 'https://healed.example' });
    const provider = new ApiGatewayV2Provider();
    const result = await provider.update(
      'Api',
      'api1',
      'AWS::ApiGatewayV2::Api',
      { Name: 'after', ProtocolType: 'HTTP' },
      { Name: 'before', ProtocolType: 'HTTP' }
    );
    expect(result.attributes).toBeUndefined();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockGetAccountInfo).toHaveBeenCalled();
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('ExecuteApiArn heal'));
  });

  it('makes no call and records nothing when nothing changed at all', async () => {
    const provider = new ApiGatewayV2Provider();
    const result = await provider.update(
      'Api',
      'api1',
      'AWS::ApiGatewayV2::Api',
      { Name: 'same', ProtocolType: 'HTTP' },
      { Name: 'same', ProtocolType: 'HTTP' }
    );
    expect(result.attributes).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });
});
