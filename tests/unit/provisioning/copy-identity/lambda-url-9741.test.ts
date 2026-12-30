import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
const region = vi.hoisted(() => ({ value: 'us-east-1' }));

vi.mock('../../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockSend, config: { region: () => Promise.resolve(region.value) } },
  }),
}));

import {
  CreateFunctionUrlConfigCommand,
  GetFunctionUrlConfigCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-lambda';
import { LambdaUrlProvider } from '../../../../src/provisioning/providers/lambda-url-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../../src/types/resource.js';

const TYPE = 'AWS::Lambda::Url';
const FN = 'arn:aws:lambda:us-east-1:123456789012:function:fn-1';
const CREATED = '2026-01-02T03:04:05.678Z';

function sentNames(): string[] {
  return mockSend.mock.calls.map(([command]) => (command as object).constructor.name);
}

describe('Lambda function URL copy identity (#9741)', () => {
  beforeEach(() => {
    mockSend.mockReset();
    region.value = 'us-east-1';
  });

  it('create returns the creation time CreateFunctionUrlConfig answered, with no added call', async () => {
    mockSend.mockResolvedValueOnce({
      FunctionUrl: 'https://abc.lambda-url.us-east-1.on.aws/',
      FunctionArn: FN,
      CreationTime: CREATED,
    });
    const result = await new LambdaUrlProvider().create('Url', TYPE, {
      TargetFunctionArn: FN,
      AuthType: 'AWS_IAM',
    });
    expect(result.copyIdentity).toBe('2026-01-02T03:04:05Z');
    expect(result.attributes).not.toHaveProperty('CreationTime');
    expect(sentNames()).toEqual([CreateFunctionUrlConfigCommand.name]);
  });

  it('recreatedCopyIdentity reads the same value back', async () => {
    mockSend.mockResolvedValueOnce({ FunctionArn: FN, CreationTime: CREATED });
    const live = await new LambdaUrlProvider().recreatedCopyIdentity(FN, TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBe('2026-01-02T03:04:05Z');
    expect(sentNames()).toEqual([GetFunctionUrlConfigCommand.name]);
  });

  it('recreatedCopyIdentity answers not-found when the URL is gone', async () => {
    mockSend.mockRejectedValueOnce(
      new ResourceNotFoundException({ message: 'gone', $metadata: {} })
    );
    const live = await new LambdaUrlProvider().recreatedCopyIdentity(FN, TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBe(RESOURCE_NOT_FOUND);
  });

  it('recreatedCopyIdentity cannot tell through a client in another region', async () => {
    region.value = 'eu-west-1';
    const live = await new LambdaUrlProvider().recreatedCopyIdentity(FN, TYPE, {
      expectedRegion: 'us-east-1',
    });
    expect(live).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });
});
