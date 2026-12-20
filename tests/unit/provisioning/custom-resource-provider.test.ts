import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// Mock AWS clients before importing the provider
const mockLambdaSend = vi.fn();
const mockSnsSend = vi.fn();
const mockS3Send = vi.fn();
/**
 * Stand-in for the STS client `getAccountInfo()` resolves the deploy account
 * through (issue #1866). A FIXED, non-empty `Account` — an empty / absent one
 * is what `getAccountInfo` flags `fabricated`, which is a different case with
 * its own arm.
 */
const mockStsSend = vi.fn(() => Promise.resolve({ Account: '123456789012' }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockLambdaSend },
    sns: { send: mockSnsSend },
    s3: { send: mockS3Send },
    // Issue #1866: the synthetic `StackId` is built from `getAccountInfo()`,
    // which resolves the account through THIS bag's STS client. Without a
    // stand-in it reaches for a real one, and — because `getAccountInfo`
    // swallows its own failure — the provider silently answers `fabricated`
    // and warns on every invocation. Answering here keeps the provider off
    // real AWS AND keeps the account a proven one, which is the state every
    // case in this file assumes.
    sts: { send: mockStsSend },
  }),
}));

// Hoisted so the issue-#804 delete fail-fast tests can assert on the
// provider's child-logger warn output.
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

// Issue #2353's once-per-process lifecycle check sends on the same S3 mock and
// would consume this file's ordered `mockResolvedValueOnce` queue. It has its
// own suite (custom-resource-provider-response-lifecycle.test.ts).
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
    // Explicit resets, redundant with `mockReset: true` in vite.config.ts,
    // which resets every mock before each test. (CR sendRequest now does
    // `waitUntilFunctionActiveV2` + `waitUntilFunctionUpdatedV2` before every
    // Lambda Invoke, so each test primes those waits itself.)
    mockLambdaSend.mockReset();
    mockSnsSend.mockReset();
    mockS3Send.mockReset();
    childWarnSpy.mockReset();
    provider = new CustomResourceProvider({
      responseBucket: 'test-bucket',
    });
  });

  // Helper: prepend the two GetFunction responses the SDK waiters consume
  // before every Lambda Invoke. Use this at the start of any Lambda-path
  // test so the post-PR-#121 follow-up `waitForBackingLambdaReady` resolves
  // immediately on the first poll.
  const mockLambdaReady = (): void => {
    mockLambdaSend
      .mockResolvedValueOnce({ Configuration: { State: 'Active' } })
      .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } });
  };

  describe('engine integration flags', () => {
    it('exposes disableOuterRetry=true so the deploy engine never re-invokes create()', () => {
      // CR's create derives a fresh pre-signed S3 URL + RequestId per call.
      // An outer retry would strand the first attempt's Lambda response at
      // an S3 key nobody polls. The flag is structural protection.
      expect(provider.disableOuterRetry).toBe(true);
    });

    it('self-reports the async polling cap as the per-resource min timeout', () => {
      // Default polling cap is 1 hour (matches CDK's `totalTimeout`).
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

    // Issue #1815: this predicate is the SNS-vs-Lambda ROUTING decision, so a
    // hardcoded `arn:aws:` prefix did not merely record a wrong string outside
    // the commercial partition — it sent an SNS-backed custom resource down
    // the Lambda Invoke path. A commercial-only test cannot see that, so every
    // partition gets a case, and the commercial cases above are the
    // byte-identical counter-cases proving nothing changed where it was right.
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

      // The service segment — not the partition — is what discriminates, so a
      // non-ARN string or an ARN of another service must stay Lambda-backed no
      // matter how `sns` appears elsewhere in it.
      it.each([
        ['a bare function name containing "sns"', 'my-sns-function'],
        ['an SQS queue ARN whose queue is named "sns"', 'arn:aws-cn:sqs:cn-north-1:123456789012:sns'],
        ['a non-AWS ARN-shaped string', 'arn:notaws:sns:cn-north-1:123456789012:my-topic'],
      ])('does not classify %s as SNS-backed', (_label, token) => {
        expect(provider.isSnsServiceToken(token)).toBe(false);
      });
    });
  });

  // Issue #1815, behavior level: the predicate above decides which AWS client
  // the provider talks to. Pin the actual routing for a non-commercial
  // partition, not just the boolean — a predicate test alone would pass even
  // if the call sites stopped consulting it.
  describe('issue #1815: SNS routing takes the SNS path outside the commercial partition', () => {
    it.each([
      ['aws-cn', 'arn:aws-cn:sns:cn-north-1:123456789012:my-topic'],
      ['aws-us-gov', 'arn:aws-us-gov:sns:us-gov-west-1:123456789012:my-topic'],
    ])('publishes to SNS (never invokes Lambda) for a %s topic ARN', async (_partition, arn) => {
      // S3 PutObject for the response placeholder.
      mockS3Send.mockResolvedValueOnce({});
      // SNS publish succeeds.
      mockSnsSend.mockResolvedValueOnce({ MessageId: 'msg-1815' });
      // S3 GetObject returns the handler response on the first poll.
      mockS3Send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({ Status: 'SUCCESS', PhysicalResourceId: 'sns-custom-id-1815' })
            ),
        },
      });
      // S3 DeleteObject for cleanup.
      mockS3Send.mockResolvedValueOnce({});

      const result = await provider.create('MySnsCustom', 'Custom::SnsResource', {
        ServiceToken: arn,
      });

      expect(result.physicalId).toBe('sns-custom-id-1815');
      expect(mockSnsSend).toHaveBeenCalledTimes(1);
      // Pre-fix this ARN was classified Lambda-backed, so the Lambda client
      // was the one that got called.
      expect(mockLambdaSend).not.toHaveBeenCalled();
    });
  });

  describe('create with Lambda ServiceToken', () => {
    it('should invoke Lambda and return result from direct payload', async () => {
      // S3 PutObject for placeholder
      mockS3Send.mockResolvedValueOnce({});

      // CR's sendRequest waits for the backing Lambda to be Active +
      // last-update-Successful before Invoke (post-PR-#121 follow-up:
      // wait moved out of LambdaFunctionProvider.create and gated to the
      // one consumer that breaks against Pending). Two GetFunction polls
      // are consumed before the Invoke.
      mockLambdaReady();

      // Lambda invoke returns direct response
      mockLambdaSend.mockResolvedValueOnce({
        Payload: Buffer.from(
          JSON.stringify({
            PhysicalResourceId: 'custom-phys-id-123',
            Data: { Attr1: 'value1' },
          })
        ),
      });

      // S3 DeleteObject for cleanup
      mockS3Send.mockResolvedValueOnce({});

      const result = await provider.create('MyCustom', 'Custom::MyResource', {
        ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:my-handler',
      });

      expect(result.physicalId).toBe('custom-phys-id-123');
      expect(result.attributes).toEqual({ Attr1: 'value1' });
      // 2 GetFunction (waiter) + 1 Invoke = 3 Lambda SDK calls.
      expect(mockLambdaSend).toHaveBeenCalledTimes(3);
      expect(mockSnsSend).not.toHaveBeenCalled();
    });

    it('waits for Configuration.State === Active before invoking the backing Lambda', async () => {
      // Reproduces PR #121's bug at the new layer: when the backing
      // Lambda is Pending (e.g. just CREATEd, ENI attaching), the SDK
      // waiter blocks until the GetFunction poll observes Active. Only
      // THEN does the Invoke fire.
      mockS3Send.mockResolvedValueOnce({}); // placeholder

      mockLambdaSend
        .mockResolvedValueOnce({ Configuration: { State: 'Pending' } })
        .mockResolvedValueOnce({ Configuration: { State: 'Active' } })
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({
          Payload: Buffer.from(
            JSON.stringify({ PhysicalResourceId: 'phys-after-wait', Data: {} })
          ),
        });

      mockS3Send.mockResolvedValueOnce({}); // cleanup

      const result = await provider.create('MyCustom', 'Custom::MyResource', {
        ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:not-yet-active',
      });

      expect(result.physicalId).toBe('phys-after-wait');
      // 2 GetFunction polls for Active waiter (Pending then Active),
      // 1 GetFunction poll for Updated waiter (Successful), 1 Invoke.
      expect(mockLambdaSend).toHaveBeenCalledTimes(4);
    });

    it('throws when the backing Lambda never becomes ready', async () => {
      mockS3Send.mockResolvedValueOnce({}); // placeholder

      // Active waiter sees Failed → SDK throws → wait helper rewraps as
      // a clear "Lambda backing custom resource ... did not reach a
      // ready state for Invoke" message.
      mockLambdaSend.mockResolvedValueOnce({ Configuration: { State: 'Failed' } });

      mockS3Send.mockResolvedValueOnce({}); // cleanup attempt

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

      // S3 PutObject for placeholder
      mockS3Send.mockResolvedValueOnce({});

      // SNS publish succeeds
      mockSnsSend.mockResolvedValueOnce({ MessageId: 'msg-123' });

      // S3 GetObject returns response on first poll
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

      // S3 DeleteObject for cleanup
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

      // S3 PutObject for placeholder
      mockS3Send.mockResolvedValueOnce({});

      // SNS publish succeeds
      mockSnsSend.mockResolvedValueOnce({ MessageId: 'msg-456' });

      // S3 GetObject returns FAILED response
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

      // S3 DeleteObject for cleanup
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

      // S3 PutObject for placeholder
      mockS3Send.mockResolvedValueOnce({});

      // SNS publish succeeds
      mockSnsSend.mockResolvedValueOnce({ MessageId: 'msg-789' });

      // S3 GetObject returns success response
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

      // S3 DeleteObject for cleanup
      mockS3Send.mockResolvedValueOnce({});

      await provider.delete('MySnsCustom', 'sns-custom-id-456', 'Custom::SnsResource', {
        ServiceToken: snsTopicArn,
      });

      expect(mockSnsSend).toHaveBeenCalledTimes(1);
      expect(mockLambdaSend).not.toHaveBeenCalled();
    });
  });

  // Regression tests for https://github.com/go-to-k/cdkd/issues/804
  //
  // After an interrupted / partially-failed destroy, the preserved state can
  // still list a Custom Resource whose backing Lambda was ALSO deleted in
  // the first run. On re-run, the delete used to enter
  // `waitForBackingLambdaReady`, whose SDK waiters classify
  // ResourceNotFoundException as RETRY and poll GetFunction for the full
  // 10-minute maxWaitTime. The fail-fast pre-check turns that stall into an
  // instant warn-and-continue.
  describe('issue #804: delete fail-fast when backing Lambda is already gone', () => {
    const lambdaToken = 'arn:aws:lambda:us-east-1:123456789012:function:deleted-handler';

    const resourceNotFound = (): Error =>
      Object.assign(new Error(`Function not found: ${lambdaToken}`), {
        name: 'ResourceNotFoundException',
      });

    it('reports a skip (issue #2115) without entering the waiters', async () => {
      // Single GetFunction pre-check rejects with ResourceNotFoundException.
      mockLambdaSend.mockRejectedValueOnce(resourceNotFound());

      const result = await provider.delete(
        'MyCustom',
        'cr-physical-id',
        'Custom::MyResource',
        { ServiceToken: lambdaToken },
        { stackDestroy: true }
      );

      // Not DELETED on a stack destroy: the handler can never run, so the
      // resource is unproven and the record must be kept.
      expect(result).toEqual({ outcome: 'skipped', reason: CR_BACKING_LAMBDA_GONE_SKIP_REASON });

      // Exactly ONE Lambda SDK call: the GetFunction pre-check. No waiter
      // polls (waitUntilFunctionActiveV2 would issue more GetFunction
      // calls) and no Invoke.
      expect(mockLambdaSend).toHaveBeenCalledTimes(1);
      expect(
        (mockLambdaSend.mock.calls[0]![0] as { constructor: { name: string } }).constructor.name
      ).toBe('GetFunctionCommand');
      // No pre-signed URL machinery either — the invocation is never prepared.
      expect(mockS3Send).not.toHaveBeenCalled();
      expect(mockSnsSend).not.toHaveBeenCalled();
      // ...and surfaced as a warning (warn-and-continue is the provider's
      // delete policy).
      expect(childWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('no longer exists')
      );
    });

    it('proceeds with the normal delete invoke when the backing Lambda exists', async () => {
      // GetFunction pre-check succeeds → normal path.
      mockLambdaSend.mockResolvedValueOnce({ Configuration: { State: 'Active' } });

      // S3 PutObject for placeholder
      mockS3Send.mockResolvedValueOnce({});

      // Backing-Lambda readiness waiters (2 GetFunction polls).
      mockLambdaReady();

      // Lambda invoke returns direct cfn-response
      mockLambdaSend.mockResolvedValueOnce({
        Payload: Buffer.from(
          JSON.stringify({ Status: 'SUCCESS', PhysicalResourceId: 'cr-physical-id' })
        ),
      });

      // S3 DeleteObject for cleanup, then the ListObjectVersions that purges
      // the key's noncurrent versions (issue #2340). The queue must cover
      // BOTH: an exhausted `mockResolvedValueOnce` chain resolves to
      // `undefined`, which the purge reports as a failure and warns about —
      // and this test asserts no warning at all.
      mockS3Send.mockResolvedValueOnce({});
      mockS3Send.mockResolvedValueOnce({ Versions: [], DeleteMarkers: [], IsTruncated: false });

      await provider.delete('MyCustom', 'cr-physical-id', 'Custom::MyResource', {
        ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:live-handler',
      });

      // 1 pre-check + 2 waiter polls + 1 Invoke = 4 Lambda SDK calls.
      expect(mockLambdaSend).toHaveBeenCalledTimes(4);
      expect(childWarnSpy).not.toHaveBeenCalled();
    });

    it('falls through to the normal delete path on an inconclusive pre-check error', async () => {
      // Pre-check fails with a throttle — NOT proof the function is gone.
      mockLambdaSend.mockRejectedValueOnce(
        Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })
      );

      // S3 PutObject for placeholder
      mockS3Send.mockResolvedValueOnce({});

      // Backing-Lambda readiness waiters.
      mockLambdaReady();

      // Lambda invoke returns direct cfn-response
      mockLambdaSend.mockResolvedValueOnce({
        Payload: Buffer.from(
          JSON.stringify({ Status: 'SUCCESS', PhysicalResourceId: 'cr-physical-id' })
        ),
      });

      // S3 DeleteObject for cleanup
      mockS3Send.mockResolvedValueOnce({});

      await provider.delete('MyCustom', 'cr-physical-id', 'Custom::MyResource', {
        ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:throttled-handler',
      });

      // 1 pre-check + 2 waiter polls + 1 Invoke = 4 Lambda SDK calls — the
      // delete still ran normally.
      expect(mockLambdaSend).toHaveBeenCalledTimes(4);
    });

    // Gap 1: only ResourceNotFoundException is "definitively gone". Every
    // other pre-check failure class (IAM AccessDenied, a generic 5xx) is
    // INCONCLUSIVE and must fall through to the normal invoke path — we
    // must never skip a real delete just because the probe couldn't read
    // the function.
    it.each([
      ['AccessDeniedException', 'User is not authorized to perform: lambda:GetFunction'],
      ['ServiceException', 'Internal server error'],
    ])(
      'falls through to the normal delete path on an inconclusive %s pre-check error',
      async (errorName, message) => {
        mockLambdaSend.mockRejectedValueOnce(
          Object.assign(new Error(message), { name: errorName })
        );

        // S3 PutObject for placeholder
        mockS3Send.mockResolvedValueOnce({});
        // Backing-Lambda readiness waiters.
        mockLambdaReady();
        // Lambda invoke returns direct cfn-response
        mockLambdaSend.mockResolvedValueOnce({
          Payload: Buffer.from(
            JSON.stringify({ Status: 'SUCCESS', PhysicalResourceId: 'cr-physical-id' })
          ),
        });
        // S3 DeleteObject for cleanup
        mockS3Send.mockResolvedValueOnce({});

        await provider.delete('MyCustom', 'cr-physical-id', 'Custom::MyResource', {
          ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:inconclusive-handler',
        });

        // 1 pre-check + 2 waiter polls + 1 Invoke = 4 Lambda SDK calls — the
        // delete still ran normally; the custom resource was NOT skipped.
        expect(mockLambdaSend).toHaveBeenCalledTimes(4);
        expect(childWarnSpy).not.toHaveBeenCalledWith(expect.stringContaining('no longer exists'));
      }
    );

    // Gap 2: an SNS-backed ServiceToken has no backing Lambda to probe —
    // the `!isSnsServiceToken` short-circuit must skip the GetFunction
    // pre-check entirely (issuing one against an SNS ARN would error
    // spuriously / waste a call). Regression guard for that short-circuit.
    //
    // Parametrized across partitions by issue #1815: this is the SECOND of the
    // three call sites the SNS-vs-Lambda predicate gates, and it was pinned
    // commercial-only. Pre-fix, a `aws-cn` / `aws-us-gov` SNS ServiceToken
    // classified Lambda-backed here, so the delete issued a GetFunction
    // pre-check against a TOPIC ARN — the predicate-level tests cannot see
    // that, because they never reach this branch.
    it.each([
      ['aws', 'arn:aws:sns:us-east-1:123456789012:my-topic'],
      ['aws-cn', 'arn:aws-cn:sns:cn-north-1:123456789012:my-topic'],
      ['aws-us-gov', 'arn:aws-us-gov:sns:us-gov-west-1:123456789012:my-topic'],
      ['aws-iso', 'arn:aws-iso:sns:us-iso-east-1:123456789012:my-topic'],
    ])('does NOT issue a GetFunction pre-check for a %s SNS ServiceToken', async (_p, arn) => {
      const snsTopicArn = arn;

      // S3 PutObject for placeholder
      mockS3Send.mockResolvedValueOnce({});
      // SNS publish succeeds
      mockSnsSend.mockResolvedValueOnce({ MessageId: 'msg-789' });
      // S3 GetObject returns success response
      mockS3Send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({ Status: 'SUCCESS', PhysicalResourceId: 'sns-custom-id-456' })
            ),
        },
      });
      // S3 DeleteObject for cleanup
      mockS3Send.mockResolvedValueOnce({});

      await provider.delete('MySnsCustom', 'sns-custom-id-456', 'Custom::SnsResource', {
        ServiceToken: snsTopicArn,
      });

      // The SNS delete path runs; the Lambda client is NEVER touched, so the
      // GetFunction pre-check did not fire.
      expect(mockSnsSend).toHaveBeenCalledTimes(1);
      expect(mockLambdaSend).not.toHaveBeenCalled();
    });
  });

  describe('update with SNS ServiceToken', () => {
    it('should publish update request to SNS topic', async () => {
      const snsTopicArn = 'arn:aws:sns:us-east-1:123456789012:my-topic';

      // S3 PutObject for placeholder
      mockS3Send.mockResolvedValueOnce({});

      // SNS publish succeeds
      mockSnsSend.mockResolvedValueOnce({ MessageId: 'msg-update' });

      // S3 GetObject returns success response with same physical ID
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

      // S3 DeleteObject for cleanup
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
      // go-to-k/cdkd#6117: no new id, nothing left for the cleanup phase.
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
      // Use a short async timeout for testing
      const asyncProvider = new CustomResourceProvider({
        responseBucket: 'test-bucket',
        asyncResponseTimeoutMs: 10_000,
      });

      // S3 PutObject for placeholder
      mockS3Send.mockResolvedValueOnce({});

      // Backing-Lambda readiness check (post-PR-#121 follow-up).
      mockLambdaReady();

      // Lambda invoke returns null (CDK Provider framework starts Step Functions and returns nothing)
      mockLambdaSend.mockResolvedValueOnce({
        Payload: Buffer.from('null'),
      });

      // S3 GetObject: first poll returns empty (Step Functions still running)
      mockS3Send.mockResolvedValueOnce({
        Body: {
          transformToString: () => Promise.resolve(''),
        },
      });

      // S3 GetObject: second poll returns the response (Step Functions completed)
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

      // S3 DeleteObject for cleanup
      mockS3Send.mockResolvedValueOnce({});

      const result = await asyncProvider.create('MyAsyncCustom', 'Custom::AsyncResource', {
        ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:provider-framework-onEvent',
      });

      expect(result.physicalId).toBe('async-resource-123');
      expect(result.attributes).toEqual({ AsyncResult: 'completed' });
      // 2 GetFunction (waiter readiness) + 1 Invoke = 3 Lambda SDK calls.
      expect(mockLambdaSend).toHaveBeenCalledTimes(3);
    });

    it('should detect async pattern when Lambda returns empty object', async () => {
      const asyncProvider = new CustomResourceProvider({
        responseBucket: 'test-bucket',
        asyncResponseTimeoutMs: 10_000,
      });

      // S3 PutObject for placeholder
      mockS3Send.mockResolvedValueOnce({});

      // Backing-Lambda readiness check (post-PR-#121 follow-up).
      mockLambdaReady();

      // Lambda invoke returns empty object (no PhysicalResourceId, no Status, no Data)
      mockLambdaSend.mockResolvedValueOnce({
        Payload: Buffer.from(JSON.stringify({})),
      });

      // S3 GetObject returns response immediately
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

      // S3 DeleteObject for cleanup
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

      // S3 PutObject for placeholder
      mockS3Send.mockResolvedValueOnce({});

      // Backing-Lambda readiness check (post-PR-#121 follow-up).
      mockLambdaReady();

      // Lambda invoke returns null (async pattern)
      mockLambdaSend.mockResolvedValueOnce({
        Payload: Buffer.from('null'),
      });

      // S3 GetObject returns FAILED (Step Functions timed out or isComplete failed)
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

      // S3 DeleteObject for cleanup
      mockS3Send.mockResolvedValueOnce({});

      await expect(
        asyncProvider.create('MyFailingAsync', 'Custom::AsyncResource', {
          ServiceToken:
            'arn:aws:lambda:us-east-1:123456789012:function:provider-framework-onEvent',
        })
      ).rejects.toThrow('Custom resource handler returned FAILED: Operation timed out');
    });

    it('should use configurable async timeout', async () => {
      // Very short timeout to trigger timeout quickly
      const asyncProvider = new CustomResourceProvider({
        responseBucket: 'test-bucket',
        asyncResponseTimeoutMs: 100,
      });

      // S3 PutObject for placeholder
      mockS3Send.mockResolvedValueOnce({});

      // Backing-Lambda readiness check (post-PR-#121 follow-up).
      mockLambdaReady();

      // Lambda invoke returns null (async pattern)
      mockLambdaSend.mockResolvedValueOnce({
        Payload: Buffer.from('null'),
      });

      // S3 GetObject keeps returning empty (Step Functions never completes)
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
        /Timeout waiting for custom resource response.*Provider framework with isCompleteHandler/
      );
    });

    it('should handle update with async Provider framework', async () => {
      const asyncProvider = new CustomResourceProvider({
        responseBucket: 'test-bucket',
        asyncResponseTimeoutMs: 10_000,
      });

      // S3 PutObject for placeholder
      mockS3Send.mockResolvedValueOnce({});

      // Backing-Lambda readiness check (post-PR-#121 follow-up).
      mockLambdaReady();

      // Lambda invoke returns null (async pattern)
      mockLambdaSend.mockResolvedValueOnce({
        Payload: Buffer.from('null'),
      });

      // S3 GetObject returns success response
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

      // S3 DeleteObject for cleanup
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

  // Regression test for https://github.com/go-to-k/cdkd/issues/90
  //
  // The S3 key used to sign the pre-signed ResponseURL given to the Lambda
  // MUST match the S3 key cdkd polls afterwards. If the two are generated
  // separately, the Lambda writes its cfn-response to one key while cdkd
  // polls a different one and the deploy hangs for up to 1 hour (the
  // polling timeout).
  describe('issue #90: ResponseURL key consistency', () => {
    it('uses the same S3 key for the placeholder put, the request payload, and the polling read', async () => {
      // Async pattern — Lambda returns null so cdkd falls into the S3 polling loop.
      const asyncProvider = new CustomResourceProvider({
        responseBucket: 'test-bucket',
        asyncResponseTimeoutMs: 10_000,
      });

      // Capture every S3 command in order so we can compare keys across
      // the placeholder PutObject, the polling GetObject, and the cleanup
      // DeleteObject.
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

      // Backing-Lambda readiness check (post-PR-#121 follow-up): the SDK
      // waiters consume two GetFunction polls before sendRequest reaches
      // the actual Invoke. mockImplementationOnce is queued — these run
      // BEFORE the Invoke handler below.
      mockLambdaReady();

      // Capture the Lambda invocation so we can extract the RequestId
      // baked into the payload — the polling key must derive from it.
      let invokedRequestId: string | undefined;
      mockLambdaSend.mockImplementationOnce((cmd: { input: { Payload: Uint8Array } }) => {
        const payload = JSON.parse(Buffer.from(cmd.input.Payload).toString()) as {
          RequestId: string;
          ResponseURL: string;
        };
        invokedRequestId = payload.RequestId;
        // null payload triggers the async polling path.
        return Promise.resolve({ Payload: Buffer.from('null') });
      });

      const result = await asyncProvider.create('MyCustom', 'Custom::MyResource', {
        ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:my-handler',
      });

      expect(result.physicalId).toBe('cr-physical-id');

      // S3 command sequence: PutObject (placeholder) -> GetObject (poll) -> DeleteObject (cleanup).
      const putKey = s3Commands.find((c) => c.name === 'PutObjectCommand')?.key;
      const getKey = s3Commands.find((c) => c.name === 'GetObjectCommand')?.key;
      const deleteKey = s3Commands.find((c) => c.name === 'DeleteObjectCommand')?.key;

      expect(putKey).toBeDefined();
      expect(getKey).toBeDefined();
      expect(deleteKey).toBeDefined();

      // The load-bearing assertion: the URL the Lambda was handed (via the
      // placeholder put) and the key cdkd polls must be the same key.
      expect(getKey).toBe(putKey);
      expect(deleteKey).toBe(putKey);

      // And the Lambda's RequestId must be the one embedded in that key.
      expect(invokedRequestId).toBeDefined();
      expect(getKey).toContain(invokedRequestId!);
    });
  });

  describe('ServiceToken type guard (defensive against unresolved intrinsics)', () => {
    // Companion to the cdkd-import intrinsic-resolution fix (separate PR).
    // Even if a raw {Fn::GetAtt: [...]} object ever leaks into state.properties
    // (corrupted state, partial migration, pre-fix import), each entrypoint
    // must surface a typed ProvisioningError naming the problem, NOT the
    // unhelpful "TypeError: serviceToken.startsWith is not a function".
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
      // None of these may name the stack-wide `cdkd state orphan`, which on a
      // deployed stack drops the record of every live resource.
      const message = await run().then(
        () => '',
        (e: unknown) => String((e as Error).message)
      );
      expect(message).not.toContain("cdkd state orphan '<stack>' --stack-region '<region>',");
      if (label === 'create') {
        // A create reads the template (or, on a rollback, the journal's
        // recorded value): no record to repair, and on a first deploy no
        // deployed stack, so no state-orphan sentence at all.
        expect(message).not.toContain('cdkd state orphan');
        expect(message).not.toContain('cdkd import');
        expect(message).toContain('This indicates an unresolved value in the template');
        expect(message).toContain('Check that the template resolves ServiceToken');
        expect(message).toContain('restore the template and re-deploy');
        return;
      }
      expect(message.split('cdkd state orphan').length - 1).toBe(1);
      if (label === 'update') {
        // go-to-k/cdkd#4602: the template still declares the resource, so no
        // drop at all — not even the single-record one.
        expect(message).toContain(
          "Do not drop this record with 'cdkd state orphan', with or without --resource"
        );
        expect(message).not.toContain('--resource MyCustomResource');
        // A deploy update reads the NEW template-resolved bag and a rollback
        // the journal's record; `cdkd drift --revert` skips custom resources
        // (#323), so no caller is helped by a re-import.
        expect(message).toContain('This indicates an unresolved value in the template');
        expect(message).not.toContain('state was written by a pre-fix cdkd import');
        expect(message).toContain('Check that the template resolves ServiceToken');
        expect(message).not.toContain('cdkd import');
        expect(message).not.toContain('drift');
      } else {
        expect(message).toContain('back as ServiceToken in state.json');
        // go-to-k/cdkd#4602: only the single-record drop, scoped to a
        // template removal, never the bare form.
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
        // Region-scoped (go-to-k/cdkd#3996), and quoted rather than
        // backticked, which would run the command when pasted.
        "re-run 'cdkd import', or drop the record with cdkd state orphan '<stack>' --stack-region " +
          "'<region>', which drops every record the stack still has in that region, not just this " +
          "one (add '--resource MyCustomResource' to drop only this one), and never without " +
          "--resource while this destroy keeps a resource it printed as 'not deleted': that drops " +
          'the kept record too and leaves it in AWS untracked, to recover.'
      );
    });
  });
});
