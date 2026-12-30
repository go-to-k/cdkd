import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockLambdaSend = vi.fn();
const mockSnsSend = vi.fn();
const mockS3Send = vi.fn();
/** Account must stay non-empty: an empty one is flagged `fabricated`, a different case. */
const mockStsSend = vi.fn(() => Promise.resolve({ Account: '123456789012' }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockLambdaSend },
    sns: {
      send: (command: { constructor: { name: string } }) =>
        command.constructor.name === 'ListSubscriptionsByTopicCommand'
          ? Promise.resolve({ Subscriptions: [] })
          : mockSnsSend(command),
    },
    s3: { send: mockS3Send },
    sts: { send: mockStsSend },
  }),
}));

const childWarnSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: childWarnSpy,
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

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn(async () => 'https://s3.example.com/presigned-url'),
}));

// The once-per-process lifecycle check would consume this file's ordered S3
// `mockResolvedValueOnce` queue.
vi.mock('../../../src/state/state-bucket-lifecycle.js', () => ({
  ensureCustomResourceResponseExpirationOnce: () => Promise.resolve(),
}));

import {
  CustomResourceProvider,
  CR_BACKING_LAMBDA_GONE_SKIP_REASON,
} from '../../../src/provisioning/providers/custom-resource-provider.js';

describe('CustomResourceProvider', () => {
  let provider: CustomResourceProvider;

  beforeEach(() => {
    mockLambdaSend.mockReset();
    mockSnsSend.mockReset();
    mockS3Send.mockReset();
    childWarnSpy.mockReset();
    provider = new CustomResourceProvider({
      responseBucket: 'test-bucket',
    });
  });

  // The SDK waiters consume two GetFunction responses before every Invoke, so queue these first.
  const mockLambdaReady = (): void => {
    mockLambdaSend
      .mockResolvedValueOnce({ Configuration: { State: 'Active' } })
      .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } });
  };

  describe('engine integration flags', () => {
    it('exposes disableOuterRetry=true so the deploy engine never re-invokes create()', () => {
      expect(provider.disableOuterRetry).toBe(true);
    });

    it('self-reports the async polling cap as the per-resource min timeout', () => {
      expect(provider.getMinResourceTimeoutMs()).toBe(3_600_000);
    });

    it('honours a custom asyncResponseTimeoutMs in the self-report', () => {
      const custom = new CustomResourceProvider({
        responseBucket: 'test-bucket',
        asyncResponseTimeoutMs: 90 * 60_000,
      });
      expect(custom.getMinResourceTimeoutMs()).toBe(90 * 60_000);
    });
  });

  describe('isSnsServiceToken', () => {
    it('should return true for SNS topic ARNs', () => {
      expect(
        provider.isSnsServiceToken('arn:aws:sns:us-east-1:123456789012:my-topic')
      ).toBe(true);
    });

    it('should return true for SNS ARNs in different regions', () => {
      expect(
        provider.isSnsServiceToken('arn:aws:sns:ap-northeast-1:123456789012:custom-resource-topic')
      ).toBe(true);
    });

    it('should return false for Lambda function ARNs', () => {
      expect(
        provider.isSnsServiceToken(
          'arn:aws:lambda:us-east-1:123456789012:function:my-function'
        )
      ).toBe(false);
    });

    it('should return false for Lambda function names', () => {
      expect(provider.isSnsServiceToken('my-function-name')).toBe(false);
    });

    it('should return false for partial Lambda ARNs', () => {
      expect(
        provider.isSnsServiceToken('arn:aws:lambda:us-east-1:123456789012:function:handler')
      ).toBe(false);
    });

    describe('issue #1815: partition-independent SNS routing', () => {
      it.each([
        ['aws-cn', 'arn:aws-cn:sns:cn-north-1:123456789012:my-topic'],
        ['aws-us-gov', 'arn:aws-us-gov:sns:us-gov-west-1:123456789012:my-topic'],
        ['aws-iso', 'arn:aws-iso:sns:us-iso-east-1:123456789012:my-topic'],
        ['aws-iso-b', 'arn:aws-iso-b:sns:us-isob-east-1:123456789012:my-topic'],
        ['aws-eusc', 'arn:aws-eusc:sns:eusc-de-east-1:123456789012:my-topic'],
      ])('classifies an SNS topic ARN in the %s partition as SNS-backed', (_partition, arn) => {
        expect(provider.isSnsServiceToken(arn)).toBe(true);
      });

      it.each([
        ['aws-cn', 'arn:aws-cn:lambda:cn-north-1:123456789012:function:handler'],
        ['aws-us-gov', 'arn:aws-us-gov:lambda:us-gov-west-1:123456789012:function:handler'],
      ])(
        'still classifies a Lambda function ARN in the %s partition as Lambda-backed',
        (_partition, arn) => {
          expect(provider.isSnsServiceToken(arn)).toBe(false);
        }
      );

      it.each([
        ['a bare function name containing "sns"', 'my-sns-function'],
        ['an SQS queue ARN whose queue is named "sns"', 'arn:aws-cn:sqs:cn-north-1:123456789012:sns'],
        ['a non-AWS ARN-shaped string', 'arn:notaws:sns:cn-north-1:123456789012:my-topic'],
      ])('does not classify %s as SNS-backed', (_label, token) => {
        expect(provider.isSnsServiceToken(token)).toBe(false);
      });
    });
  });

  describe('issue #1815: SNS routing takes the SNS path outside the commercial partition', () => {
    it.each([
      ['aws-cn', 'arn:aws-cn:sns:cn-north-1:123456789012:my-topic'],
      ['aws-us-gov', 'arn:aws-us-gov:sns:us-gov-west-1:123456789012:my-topic'],
    ])('publishes to SNS (never invokes Lambda) for a %s topic ARN', async (_partition, arn) => {
      mockS3Send.mockResolvedValueOnce({});
      mockSnsSend.mockResolvedValueOnce({ MessageId: 'msg-1815' });
      mockS3Send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({ Status: 'SUCCESS', PhysicalResourceId: 'sns-custom-id-1815' })
            ),
        },
      });
      mockS3Send.mockResolvedValueOnce({});

      const result = await provider.create('MySnsCustom', 'Custom::SnsResource', {
        ServiceToken: arn,
      });

      expect(result.physicalId).toBe('sns-custom-id-1815');
      expect(mockSnsSend).toHaveBeenCalledTimes(1);
      expect(mockLambdaSend).not.toHaveBeenCalled();
    });
  });

  describe('create with Lambda ServiceToken', () => {
    it('should invoke Lambda and return result from direct payload', async () => {
      mockS3Send.mockResolvedValueOnce({});

      mockLambdaReady();

      mockLambdaSend.mockResolvedValueOnce({
        Payload: Buffer.from(
          JSON.stringify({
            PhysicalResourceId: 'custom-phys-id-123',
            Data: { Attr1: 'value1' },
          })
        ),
      });

      mockS3Send.mockResolvedValueOnce({});

      const result = await provider.create('MyCustom', 'Custom::MyResource', {
        ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:my-handler',
      });

      expect(result.physicalId).toBe('custom-phys-id-123');
      expect(result.attributes).toEqual({ Attr1: 'value1' });
      expect(mockLambdaSend).toHaveBeenCalledTimes(3);
      expect(mockSnsSend).not.toHaveBeenCalled();
    });

    it('waits for Configuration.State === Active before invoking the backing Lambda', async () => {
      mockS3Send.mockResolvedValueOnce({});

      mockLambdaSend
        .mockResolvedValueOnce({ Configuration: { State: 'Pending' } })
        .mockResolvedValueOnce({ Configuration: { State: 'Active' } })
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({
          Payload: Buffer.from(
            JSON.stringify({ PhysicalResourceId: 'phys-after-wait', Data: {} })
          ),
        });

      mockS3Send.mockResolvedValueOnce({});

      const result = await provider.create('MyCustom', 'Custom::MyResource', {
        ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:not-yet-active',
      });

      expect(result.physicalId).toBe('phys-after-wait');
      expect(mockLambdaSend).toHaveBeenCalledTimes(4);
    });

    it('throws when the backing Lambda never becomes ready', async () => {
      mockS3Send.mockResolvedValueOnce({});

      mockLambdaSend.mockResolvedValueOnce({ Configuration: { State: 'Failed' } });

      mockS3Send.mockResolvedValueOnce({});

      await expect(
        provider.create('MyCustom', 'Custom::MyResource', {
          ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:doomed',
        })
      ).rejects.toThrow(/did not reach a ready state for Invoke/);
    });
  });

  describe('create with SNS ServiceToken', () => {
    it('should publish to SNS topic and poll S3 for response', async () => {
      const snsTopicArn = 'arn:aws:sns:us-east-1:123456789012:my-custom-resource-topic';

      mockS3Send.mockResolvedValueOnce({});

      mockSnsSend.mockResolvedValueOnce({ MessageId: 'msg-123' });

      mockS3Send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({
                Status: 'SUCCESS',
                PhysicalResourceId: 'sns-custom-id-456',
                Data: { Output1: 'result' },
              })
            ),
        },
      });

      mockS3Send.mockResolvedValueOnce({});

      const result = await provider.create('MySnsCustom', 'Custom::SnsResource', {
        ServiceToken: snsTopicArn,
      });

      expect(result.physicalId).toBe('sns-custom-id-456');
      expect(result.attributes).toEqual({ Output1: 'result' });
      expect(mockSnsSend).toHaveBeenCalledTimes(1);
      expect(mockLambdaSend).not.toHaveBeenCalled();
    });

    it('should throw ProvisioningError when SNS-backed custom resource fails', async () => {
      const snsTopicArn = 'arn:aws:sns:us-east-1:123456789012:my-topic';

      mockS3Send.mockResolvedValueOnce({});

      mockSnsSend.mockResolvedValueOnce({ MessageId: 'msg-456' });

      mockS3Send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({
                Status: 'FAILED',
                Reason: 'Something went wrong',
              })
            ),
        },
      });

      mockS3Send.mockResolvedValueOnce({});

      await expect(
        provider.create('MyFailingSns', 'Custom::SnsResource', {
          ServiceToken: snsTopicArn,
        })
      ).rejects.toThrow('Failed to create custom resource MyFailingSns');
    });
  });

  describe('delete with SNS ServiceToken', () => {
    it('should publish delete request to SNS topic', async () => {
      const snsTopicArn = 'arn:aws:sns:us-east-1:123456789012:my-topic';

      mockS3Send.mockResolvedValueOnce({});

      mockSnsSend.mockResolvedValueOnce({ MessageId: 'msg-789' });

      mockS3Send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({
                Status: 'SUCCESS',
                PhysicalResourceId: 'sns-custom-id-456',
              })
            ),
        },
      });

      mockS3Send.mockResolvedValueOnce({});

      await provider.delete('MySnsCustom', 'sns-custom-id-456', 'Custom::SnsResource', {
        ServiceToken: snsTopicArn,
      });

      expect(mockSnsSend).toHaveBeenCalledTimes(1);
      expect(mockLambdaSend).not.toHaveBeenCalled();
    });
  });

  describe('issue #804: delete fail-fast when backing Lambda is already gone', () => {
    const lambdaToken = 'arn:aws:lambda:us-east-1:123456789012:function:deleted-handler';

    const resourceNotFound = (): Error =>
      Object.assign(new Error(`Function not found: ${lambdaToken}`), {
        name: 'ResourceNotFoundException',
      });

    it('reports a skip (issue #2115) without entering the waiters', async () => {
      mockLambdaSend.mockRejectedValueOnce(resourceNotFound());

      const result = await provider.delete(
        'MyCustom',
        'cr-physical-id',
        'Custom::MyResource',
        { ServiceToken: lambdaToken },
        { stackDestroy: true }
      );

      expect(result).toEqual({ outcome: 'skipped', reason: CR_BACKING_LAMBDA_GONE_SKIP_REASON });

      expect(mockLambdaSend).toHaveBeenCalledTimes(1);
      expect(
        (mockLambdaSend.mock.calls[0]![0] as { constructor: { name: string } }).constructor.name
      ).toBe('GetFunctionCommand');
      expect(mockS3Send).not.toHaveBeenCalled();
      expect(mockSnsSend).not.toHaveBeenCalled();
      expect(childWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('no longer exists')
      );
    });

    it('proceeds with the normal delete invoke when the backing Lambda exists', async () => {
      mockLambdaSend.mockResolvedValueOnce({ Configuration: { State: 'Active' } });

      mockS3Send.mockResolvedValueOnce({});

      mockLambdaReady();

      mockLambdaSend.mockResolvedValueOnce({
        Payload: Buffer.from(
          JSON.stringify({ Status: 'SUCCESS', PhysicalResourceId: 'cr-physical-id' })
        ),
      });

      // Queue DeleteObject and ListObjectVersions: an exhausted `Once` chain resolves `undefined`,
      // which makes the purge warn.
      mockS3Send.mockResolvedValueOnce({});
      mockS3Send.mockResolvedValueOnce({ Versions: [], DeleteMarkers: [], IsTruncated: false });

      await provider.delete('MyCustom', 'cr-physical-id', 'Custom::MyResource', {
        ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:live-handler',
      });

      expect(mockLambdaSend).toHaveBeenCalledTimes(4);
      expect(childWarnSpy).not.toHaveBeenCalled();
    });

    it('falls through to the normal delete path on an inconclusive pre-check error', async () => {
      mockLambdaSend.mockRejectedValueOnce(
        Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })
      );

      mockS3Send.mockResolvedValueOnce({});

      mockLambdaReady();

      mockLambdaSend.mockResolvedValueOnce({
        Payload: Buffer.from(
          JSON.stringify({ Status: 'SUCCESS', PhysicalResourceId: 'cr-physical-id' })
        ),
      });

      mockS3Send.mockResolvedValueOnce({});

      await provider.delete('MyCustom', 'cr-physical-id', 'Custom::MyResource', {
        ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:throttled-handler',
      });

      expect(mockLambdaSend).toHaveBeenCalledTimes(4);
    });

    it.each([
      ['AccessDeniedException', 'User is not authorized to perform: lambda:GetFunction'],
      ['ServiceException', 'Internal server error'],
    ])(
      'falls through to the normal delete path on an inconclusive %s pre-check error',
      async (errorName, message) => {
        mockLambdaSend.mockRejectedValueOnce(
          Object.assign(new Error(message), { name: errorName })
        );

        mockS3Send.mockResolvedValueOnce({});
        mockLambdaReady();
        mockLambdaSend.mockResolvedValueOnce({
          Payload: Buffer.from(
            JSON.stringify({ Status: 'SUCCESS', PhysicalResourceId: 'cr-physical-id' })
          ),
        });
        mockS3Send.mockResolvedValueOnce({});

        await provider.delete('MyCustom', 'cr-physical-id', 'Custom::MyResource', {
          ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:inconclusive-handler',
        });

        expect(mockLambdaSend).toHaveBeenCalledTimes(4);
        expect(childWarnSpy).not.toHaveBeenCalledWith(expect.stringContaining('no longer exists'));
      }
    );

    it.each([
      ['aws', 'arn:aws:sns:us-east-1:123456789012:my-topic'],
      ['aws-cn', 'arn:aws-cn:sns:cn-north-1:123456789012:my-topic'],
      ['aws-us-gov', 'arn:aws-us-gov:sns:us-gov-west-1:123456789012:my-topic'],
      ['aws-iso', 'arn:aws-iso:sns:us-iso-east-1:123456789012:my-topic'],
    ])('does NOT issue a GetFunction pre-check for a %s SNS ServiceToken', async (_p, arn) => {
      const snsTopicArn = arn;

      mockS3Send.mockResolvedValueOnce({});
      mockSnsSend.mockResolvedValueOnce({ MessageId: 'msg-789' });
      mockS3Send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({ Status: 'SUCCESS', PhysicalResourceId: 'sns-custom-id-456' })
            ),
        },
      });
      mockS3Send.mockResolvedValueOnce({});

      await provider.delete('MySnsCustom', 'sns-custom-id-456', 'Custom::SnsResource', {
        ServiceToken: snsTopicArn,
      });

      expect(mockSnsSend).toHaveBeenCalledTimes(1);
      expect(mockLambdaSend).not.toHaveBeenCalled();
    });
  });

  describe('update with SNS ServiceToken', () => {
    it('should publish update request to SNS topic', async () => {
      const snsTopicArn = 'arn:aws:sns:us-east-1:123456789012:my-topic';

      mockS3Send.mockResolvedValueOnce({});

      mockSnsSend.mockResolvedValueOnce({ MessageId: 'msg-update' });

      mockS3Send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({
                Status: 'SUCCESS',
                PhysicalResourceId: 'sns-custom-id-456',
                Data: { UpdatedAttr: 'new-value' },
              })
            ),
        },
      });

      mockS3Send.mockResolvedValueOnce({});

      const result = await provider.update(
        'MySnsCustom',
        'sns-custom-id-456',
        'Custom::SnsResource',
        { ServiceToken: snsTopicArn, Prop1: 'new' },
        { ServiceToken: snsTopicArn, Prop1: 'old' }
      );

      expect(result.physicalId).toBe('sns-custom-id-456');
      expect(result.wasReplaced).toBe(false);
      expect(result.oldPhysicalIdLeftForCleanup).toBeUndefined();
      expect(result.attributes).toEqual({ UpdatedAttr: 'new-value' });
      expect(mockSnsSend).toHaveBeenCalledTimes(1);
      expect(mockLambdaSend).not.toHaveBeenCalled();
    });

    it('leaves the old id for the cleanup phase when the handler answers a new one (#6117)', async () => {
      const snsTopicArn = 'arn:aws:sns:us-east-1:123456789012:my-topic';
      mockS3Send.mockResolvedValueOnce({});
      mockSnsSend.mockResolvedValueOnce({ MessageId: 'msg-update' });
      mockS3Send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(JSON.stringify({ Status: 'SUCCESS', PhysicalResourceId: 'name-2' })),
        },
      });
      mockS3Send.mockResolvedValueOnce({});

      const result = await provider.update(
        'MySnsCustom',
        'name-1',
        'Custom::SnsResource',
        { ServiceToken: snsTopicArn, Name: 'name-2' },
        { ServiceToken: snsTopicArn, Name: 'name-1' }
      );

      expect(result.physicalId).toBe('name-2');
      expect(result.wasReplaced).toBe(true);
      expect(result.oldPhysicalIdLeftForCleanup).toBe(true);
    });
  });

  describe('async Provider framework (isCompleteHandler pattern)', () => {
    it('should detect async pattern when Lambda returns null payload and poll S3 with longer timeout', async () => {
      const asyncProvider = new CustomResourceProvider({
        responseBucket: 'test-bucket',
        asyncResponseTimeoutMs: 10_000,
      });

      mockS3Send.mockResolvedValueOnce({});

      mockLambdaReady();

      mockLambdaSend.mockResolvedValueOnce({
        Payload: Buffer.from('null'),
      });

      mockS3Send.mockResolvedValueOnce({
        Body: {
          transformToString: () => Promise.resolve(''),
        },
      });

      mockS3Send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({
                Status: 'SUCCESS',
                PhysicalResourceId: 'async-resource-123',
                Data: { AsyncResult: 'completed' },
              })
            ),
        },
      });

      mockS3Send.mockResolvedValueOnce({});

      const result = await asyncProvider.create('MyAsyncCustom', 'Custom::AsyncResource', {
        ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:provider-framework-onEvent',
      });

      expect(result.physicalId).toBe('async-resource-123');
      expect(result.attributes).toEqual({ AsyncResult: 'completed' });
      expect(mockLambdaSend).toHaveBeenCalledTimes(3);
    });

    it('should detect async pattern when Lambda returns empty object', async () => {
      const asyncProvider = new CustomResourceProvider({
        responseBucket: 'test-bucket',
        asyncResponseTimeoutMs: 10_000,
      });

      mockS3Send.mockResolvedValueOnce({});

      mockLambdaReady();

      mockLambdaSend.mockResolvedValueOnce({
        Payload: Buffer.from(JSON.stringify({})),
      });

      mockS3Send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({
                Status: 'SUCCESS',
                PhysicalResourceId: 'async-resource-456',
                Data: { Output: 'done' },
              })
            ),
        },
      });

      mockS3Send.mockResolvedValueOnce({});

      const result = await asyncProvider.create('MyAsyncCustom2', 'Custom::AsyncResource', {
        ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:provider-framework-onEvent',
      });

      expect(result.physicalId).toBe('async-resource-456');
      expect(result.attributes).toEqual({ Output: 'done' });
    });

    it('should handle async FAILED response from Step Functions', async () => {
      const asyncProvider = new CustomResourceProvider({
        responseBucket: 'test-bucket',
        asyncResponseTimeoutMs: 10_000,
      });

      mockS3Send.mockResolvedValueOnce({});

      mockLambdaReady();

      mockLambdaSend.mockResolvedValueOnce({
        Payload: Buffer.from('null'),
      });

      mockS3Send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({
                Status: 'FAILED',
                Reason: 'Operation timed out',
              })
            ),
        },
      });

      mockS3Send.mockResolvedValueOnce({});

      await expect(
        asyncProvider.create('MyFailingAsync', 'Custom::AsyncResource', {
          ServiceToken:
            'arn:aws:lambda:us-east-1:123456789012:function:provider-framework-onEvent',
        })
      ).rejects.toThrow('Custom resource handler returned FAILED: Operation timed out');
    });

    it('should use configurable async timeout', async () => {
      const asyncProvider = new CustomResourceProvider({
        responseBucket: 'test-bucket',
        asyncResponseTimeoutMs: 100,
      });

      mockS3Send.mockResolvedValueOnce({});

      mockLambdaReady();

      mockLambdaSend.mockResolvedValueOnce({
        Payload: Buffer.from('null'),
      });

      mockS3Send.mockImplementation(() =>
        Promise.resolve({
          Body: {
            transformToString: () => Promise.resolve(''),
          },
        })
      );

      await expect(
        asyncProvider.create('MyTimedOutAsync', 'Custom::AsyncResource', {
          ServiceToken:
            'arn:aws:lambda:us-east-1:123456789012:function:provider-framework-onEvent',
        })
      ).rejects.toThrow(
        /Timeout waiting for custom resource response.*sent no answer within the timeout/
      );
    });

    it.each([
      [true, 60_000],
      [false, 60_000],
      // The timeout is longer than the provider's own limit.
      [true, 1_000],
      [false, 1_000],
    ])(
      "a delete whose wait the deadline cuts short: an old copy's (%s) fails, a row's is skipped (own limit %d ms)",
      async (supersededCopy, asyncResponseTimeoutMs) => {
        const type = 'Custom::AsyncResource';
        const asyncProvider = new CustomResourceProvider({
          responseBucket: 'test-bucket',
          asyncResponseTimeoutMs,
        });
        mockLambdaReady();
        mockLambdaSend.mockResolvedValue({ Payload: Buffer.from('null') });
        mockS3Send.mockImplementation(() =>
          Promise.resolve({ Body: { transformToString: () => Promise.resolve('') } })
        );
        Object.assign(asyncProvider, { INITIAL_POLL_INTERVAL_MS: 50, MAX_POLL_INTERVAL_MS: 50 });
        vi.spyOn(asyncProvider, 'isBackingLambdaGone').mockResolvedValue(false);
        setResolvedResourceTimeouts({ perTypeMs: { [type]: 2_000 } });
        const done = withResourceDeadline(
          () =>
            asyncProvider.delete(
              'Old',
              'old-id',
              type,
              { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:provider-framework-onEvent' },
              { supersededCopy }
            ),
          { warnAfterMs: 1_000, timeoutMs: 2_000, onTimeout: () => new Error('timed out') }
        ).finally(() => clearResolvedResourceTimeouts());
        if (supersededCopy) {
          const error = await done.then(() => undefined, (e: unknown) => e);
          expect(String(error)).toMatch(/Timeout waiting for custom resource/);
          expect(isMarkedNotGone(error)).toBe(true);
        } else await expect(done).resolves.toMatchObject({ outcome: 'skipped' });
      }
    );

    it('should handle update with async Provider framework', async () => {
      const asyncProvider = new CustomResourceProvider({
        responseBucket: 'test-bucket',
        asyncResponseTimeoutMs: 10_000,
      });

      mockS3Send.mockResolvedValueOnce({});

      mockLambdaReady();

      mockLambdaSend.mockResolvedValueOnce({
        Payload: Buffer.from('null'),
      });

      mockS3Send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({
                Status: 'SUCCESS',
                PhysicalResourceId: 'async-resource-123',
                Data: { UpdatedOutput: 'new-value' },
              })
            ),
        },
      });

      mockS3Send.mockResolvedValueOnce({});

      const result = await asyncProvider.update(
        'MyAsyncCustom',
        'async-resource-123',
        'Custom::AsyncResource',
        {
          ServiceToken:
            'arn:aws:lambda:us-east-1:123456789012:function:provider-framework-onEvent',
          Prop: 'new',
        },
        {
          ServiceToken:
            'arn:aws:lambda:us-east-1:123456789012:function:provider-framework-onEvent',
          Prop: 'old',
        }
      );

      expect(result.physicalId).toBe('async-resource-123');
      expect(result.wasReplaced).toBe(false);
      expect(result.attributes).toEqual({ UpdatedOutput: 'new-value' });
    });
  });

  describe('import (explicit-override only)', () => {
    function makeInput(overrides: Partial<{ knownPhysicalId: string }> = {}) {
      return {
        logicalId: 'MyCustom',
        resourceType: 'Custom::MyResource',
        stackName: 'MyStack',
        region: 'us-east-1',
        properties: {
          ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:my-handler',
        },
        ...overrides,
      };
    }

    it('returns physicalId when knownPhysicalId is supplied (no AWS calls)', async () => {
      const result = await provider.import(
        makeInput({ knownPhysicalId: 'cr-physical-id-42' })
      );

      expect(result).toEqual({ physicalId: 'cr-physical-id-42', attributes: {} });
      expect(mockLambdaSend).not.toHaveBeenCalled();
      expect(mockSnsSend).not.toHaveBeenCalled();
      expect(mockS3Send).not.toHaveBeenCalled();
    });

    it('returns null when knownPhysicalId is not supplied (no auto lookup)', async () => {
      const result = await provider.import(makeInput());

      expect(result).toBeNull();
      expect(mockLambdaSend).not.toHaveBeenCalled();
      expect(mockSnsSend).not.toHaveBeenCalled();
      expect(mockS3Send).not.toHaveBeenCalled();
    });
  });

  describe('issue #90: ResponseURL key consistency', () => {
    it('uses the same S3 key for the placeholder put, the request payload, and the polling read', async () => {
      const asyncProvider = new CustomResourceProvider({
        responseBucket: 'test-bucket',
        asyncResponseTimeoutMs: 10_000,
      });

      const s3Commands: Array<{ name: string; key: string | undefined }> = [];
      mockS3Send.mockImplementation((cmd: { constructor: { name: string }; input: { Key?: string } }) => {
        s3Commands.push({ name: cmd.constructor.name, key: cmd.input.Key });
        if (cmd.constructor.name === 'GetObjectCommand') {
          return Promise.resolve({
            Body: {
              transformToString: () =>
                Promise.resolve(
                  JSON.stringify({
                    Status: 'SUCCESS',
                    PhysicalResourceId: 'cr-physical-id',
                  })
                ),
            },
          });
        }
        return Promise.resolve({});
      });

      mockLambdaReady();

      let invokedRequestId: string | undefined;
      mockLambdaSend.mockImplementationOnce((cmd: { input: { Payload: Uint8Array } }) => {
        const payload = JSON.parse(Buffer.from(cmd.input.Payload).toString()) as {
          RequestId: string;
          ResponseURL: string;
        };
        invokedRequestId = payload.RequestId;
        return Promise.resolve({ Payload: Buffer.from('null') });
      });

      const result = await asyncProvider.create('MyCustom', 'Custom::MyResource', {
        ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:my-handler',
      });

      expect(result.physicalId).toBe('cr-physical-id');

      const putKey = s3Commands.find((c) => c.name === 'PutObjectCommand')?.key;
      const getKey = s3Commands.find((c) => c.name === 'GetObjectCommand')?.key;
      const deleteKey = s3Commands.find((c) => c.name === 'DeleteObjectCommand')?.key;

      expect(putKey).toBeDefined();
      expect(getKey).toBeDefined();
      expect(deleteKey).toBeDefined();

      expect(getKey).toBe(putKey);
      expect(deleteKey).toBe(putKey);

      expect(invokedRequestId).toBeDefined();
      expect(getKey).toContain(invokedRequestId!);
    });
  });

  describe('ServiceToken type guard (defensive against unresolved intrinsics)', () => {
    const rawIntrinsic = { 'Fn::GetAtt': ['MyHandlerFn', 'Arn'] };

    it('create() rejects an object-shaped ServiceToken with a typed error', async () => {
      await expect(
        provider.create('MyCustomResource', 'Custom::MyType', {
          ServiceToken: rawIntrinsic,
        })
      ).rejects.toThrow(/Custom Resource MyCustomResource: ServiceToken is not a resolved string ARN \(got object\)/);
    });

    it('update() rejects an object-shaped ServiceToken with a typed error', async () => {
      await expect(
        provider.update(
          'MyCustomResource',
          'existing-physical-id',
          'Custom::MyType',
          { ServiceToken: rawIntrinsic },
          { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:old' }
        )
      ).rejects.toThrow(/Custom Resource MyCustomResource: ServiceToken is not a resolved string ARN \(got object\)/);
    });

    it('delete() rejects an object-shaped ServiceToken with a typed error', async () => {
      await expect(
        provider.delete(
          'MyCustomResource',
          'existing-physical-id',
          'Custom::MyType',
          { ServiceToken: rawIntrinsic }
        )
      ).rejects.toThrow(/Custom Resource MyCustomResource: ServiceToken is not a resolved string ARN \(got object\)/);
    });

    it.each([
      [
        'create',
        () => provider.create('MyCustomResource', 'Custom::MyType', { ServiceToken: rawIntrinsic }),
      ],
      [
        'update',
        () =>
          provider.update(
            'MyCustomResource',
            'existing-physical-id',
            'Custom::MyType',
            { ServiceToken: rawIntrinsic },
            { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:old' }
          ),
      ],
      [
        'delete outside a stack destroy',
        () =>
          provider.delete('MyCustomResource', 'physical-id', 'Custom::MyType', {
            ServiceToken: rawIntrinsic,
          }),
      ],
    ])('%s: names a recovery that never offers cdkd state orphan (go-to-k/cdkd#4596)', async (label, run) => {
      const message = await run().then(
        () => '',
        (e: unknown) => String((e as Error).message)
      );
      expect(message).not.toContain("cdkd state orphan '<stack>' --stack-region '<region>',");
      if (label === 'create') {
        expect(message).not.toContain('cdkd state orphan');
        expect(message).not.toContain('cdkd import');
        expect(message).toContain('This indicates an unresolved value in the template');
        expect(message).toContain('Check that the template resolves ServiceToken');
        expect(message).toContain('restore the template and re-deploy');
        return;
      }
      expect(message.split('cdkd state orphan').length - 1).toBe(1);
      if (label === 'update') {
        expect(message).toContain(
          "Do not drop this record with 'cdkd state orphan', with or without --resource"
        );
        expect(message).not.toContain('--resource MyCustomResource');
        expect(message).toContain('This indicates an unresolved value in the template');
        expect(message).not.toContain('state was written by a pre-fix cdkd import');
        expect(message).toContain('Check that the template resolves ServiceToken');
        expect(message).not.toContain('cdkd import');
        expect(message).not.toContain('drift');
      } else {
        expect(message).toContain('back as ServiceToken in state.json');
        expect(message).toContain(
          'For a resource removed from the template, to give up on the delete and stop tracking ' +
            "it, drop the record with cdkd state orphan '<stack>' --stack-region '<region>' --resource " +
            "MyCustomResource, which drops only this record — never run it without --resource"
        );
      }
    });

    it('delete on a stack destroy keeps the cdkd import / cdkd state orphan recovery', async () => {
      await expect(
        provider.delete(
          'MyCustomResource',
          'physical-id',
          'Custom::MyType',
          { ServiceToken: rawIntrinsic },
          { stackDestroy: true }
        )
      ).rejects.toThrow(
        // Quoted, not backticked: backticks would run the command when pasted.
        "re-run 'cdkd import', or drop the record with cdkd state orphan '<stack>' --stack-region " +
          "'<region>', which drops every record the stack still has in that region, not just this " +
          "one (add '--resource MyCustomResource' to drop only this one), and never without " +
          "--resource while this destroy keeps a resource it printed as 'not deleted': that drops " +
          'the kept record too and leaves it in AWS untracked, to recover.'
      );
    });
  });
});
