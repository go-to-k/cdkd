import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend, clientRegion, debugSpy, warnSpy, infoSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  clientRegion: { value: 'eu-west-1' },
  // Separate spies per level: AWS's wording may reach `debug` only, never the default `info`
  // level.
  debugSpy: vi.fn(),
  warnSpy: vi.fn(),
  infoSpy: vi.fn(),
}));

// CreateBucket goes through its own S3Client, so it is forwarded to the shared double.
vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3')>()),
  ...(await import('./s3-create-client-forward.js')).forwardedS3Client(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    s3: { send: mockSend, config: { region: () => Promise.resolve(clientRegion.value) } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: debugSpy,
    info: infoSpy,
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: debugSpy,
      info: infoSpy,
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});

import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';
import {
  hasRedactedCause,
  isIamPropagationError,
  isRetryableTransientError,
  markRedactedCause,
  retryClassificationText,
} from '../../../src/deployment/retryable-errors.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { withRetry } from '../../../src/deployment/retry.js';

const RESOURCE_TYPE = 'AWS::S3::Bucket';
const LOGICAL_ID = 'MyBucket';
const BUCKET = 'my-globally-unique-bucket';

const CALLER_ACCOUNT = '123456789012';
const CALLER_ROLE = 'cdkd-deploy-role';
const CALLER_SESSION = 'cdkd-session-8f21';
const CALLER_ARN = `arn:aws:sts::${CALLER_ACCOUNT}:assumed-role/${CALLER_ROLE}/${CALLER_SESSION}`;

function accessDeniedNamingTheCaller(action: string): Error {
  const e = new Error(
    `User: ${CALLER_ARN} is not authorized to perform: ${action} on resource: ` +
      `"arn:aws:s3:::${BUCKET}" because no identity-based policy allows the ${action} action`
  );
  return Object.assign(e, { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
}

function throttled(): Error {
  const e = new Error('Please reduce your request rate.');
  return Object.assign(e, { name: 'ThrottlingException', $metadata: { httpStatusCode: 503 } });
}

const cmd = (call: unknown[]): string => (call[0] as { constructor: { name: string } }).constructor.name;
const sentCommands = (): string[] => mockSend.mock.calls.map(cmd);
const debugText = (): string => debugSpy.mock.calls.map((c) => String(c[0])).join('\n');
const defaultLevelText = (): string =>
  [...infoSpy.mock.calls, ...warnSpy.mock.calls].map((c) => String(c[0])).join('\n');

function rejectAllExceptRegionProbe(err: Error): void {
  mockSend.mockImplementation((command: { constructor: { name: string } }) => {
    if (command.constructor.name === 'GetBucketLocationCommand') {
      return Promise.resolve({ LocationConstraint: clientRegion.value });
    }
    return Promise.reject(err);
  });
}

/**
 * `PublicAccessBlockConfiguration` is needed: a bag with only `BucketName` makes no AWS call on
 * update.
 */
function runUpdate(): Promise<unknown> {
  return new S3BucketProvider().update(
    LOGICAL_ID,
    BUCKET,
    RESOURCE_TYPE,
    { BucketName: BUCKET, PublicAccessBlockConfiguration: { BlockPublicAcls: true } },
    { BucketName: BUCKET }
  );
}

async function capture(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the operation to throw, but it resolved');
}

function expectNoCallerIdentity(text: string): void {
  expect(text).not.toContain(CALLER_ARN);
  expect(text).not.toContain(CALLER_ACCOUNT);
  expect(text).not.toContain(CALLER_ROLE);
  expect(text).not.toContain(CALLER_SESSION);
  expect(text).not.toContain('assumed-role');
  expect(text).not.toContain('is not authorized to perform');
}

describe('S3BucketProvider thrown-failure identity redaction (issue #2302)', () => {
  let provider: S3BucketProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    clientRegion.value = 'eu-west-1';
    provider = new S3BucketProvider();
  });

  describe('create()', () => {
    it('names the CLASS and withholds the caller identity from the thrown message', async () => {
      mockSend.mockRejectedValue(accessDeniedNamingTheCaller('s3:CreateBucket'));

      const thrown = await capture(() =>
        provider.create(LOGICAL_ID, RESOURCE_TYPE, { BucketName: BUCKET })
      );

      expect(thrown.name).toBe('ProvisioningError');
      expect(thrown.message).toContain(`Failed to create S3 bucket ${LOGICAL_ID}: AccessDenied`);
      expect(thrown.message).toContain('--verbose');
      expectNoCallerIdentity(thrown.message);
    });

    it("keeps AWS's own message at logger.debug, and nowhere at default level", async () => {
      mockSend.mockRejectedValue(accessDeniedNamingTheCaller('s3:CreateBucket'));

      await capture(() => provider.create(LOGICAL_ID, RESOURCE_TYPE, { BucketName: BUCKET }));

      expect(debugText()).toContain('no identity-based policy allows');
      expect(debugText()).toContain(CALLER_ARN);
      expect(defaultLevelText()).not.toContain(CALLER_ARN);
    });

    it("keeps a TRANSPORT failure's wording, which the retry stamp used to delete (issue #3297)", async () => {
      // The SDK retry middleware adds `$metadata` even to socket errors, so its presence does not
      // mean AWS authored the message.
      mockSend.mockRejectedValue(
        Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), {
          code: 'ECONNREFUSED',
          $metadata: { attempts: 3, totalRetryDelay: 58 },
        })
      );

      const thrown = await capture(() =>
        provider.create(LOGICAL_ID, RESOURCE_TYPE, { BucketName: BUCKET })
      );

      expect(thrown.message).toContain('connect ECONNREFUSED 10.0.0.1:443');
      expect(thrown.message).not.toContain('--verbose');
      expect(hasRedactedCause(thrown)).toBe(false);
    });

    it('WITHHOLDS a credential-resolution failure, which used to pass through verbatim (issue #3297)', async () => {
      mockSend.mockRejectedValue(
        Object.assign(
          new Error("Command failed: /bin/sh -c 'vault read aws'\nvault: token hvs.SECRET rejected"),
          { name: 'CredentialsProviderError' }
        )
      );

      const thrown = await capture(() =>
        provider.create(LOGICAL_ID, RESOURCE_TYPE, { BucketName: BUCKET })
      );

      expect(thrown.message).toContain('CredentialsProviderError');
      expect(thrown.message).not.toContain('hvs.SECRET');
      expect(thrown.message).not.toContain('/bin/sh');
      expect(debugText()).toContain('hvs.SECRET');
      expect(defaultLevelText()).not.toContain('hvs.SECRET');
      expect(defaultLevelText()).not.toContain('/bin/sh');
    });

    it('NEGATIVE CONTROL: a cdkd-authored refusal inside the same try passes through VERBATIM', async () => {
      mockSend.mockResolvedValue({});

      const thrown = await capture(() =>
        provider.create(LOGICAL_ID, RESOURCE_TYPE, {
          BucketName: BUCKET,
          OwnershipControls: { Rules: 'BucketOwnerEnforced' },
        })
      );

      expect(thrown.message).toContain('OwnershipControls.Rules must be an array');
      expect(thrown.message).toContain('check for an unresolved intrinsic');
      expect(thrown.message).not.toContain('--verbose');
      expect(debugText()).not.toContain('OwnershipControls.Rules must be an array');
    });
  });

  describe('the redaction must not disarm the RETRY classifiers', () => {
    it('keeps an IAM-propagation AccessDenied retryable, on the dense cadence', async () => {
      mockSend.mockRejectedValue(accessDeniedNamingTheCaller('s3:CreateBucket'));

      const thrown = await capture(() =>
        provider.create(LOGICAL_ID, RESOURCE_TYPE, { BucketName: BUCKET })
      );

      expect(thrown.message).not.toContain('is not authorized to perform');

      const classify = retryClassificationText(thrown);
      expect(isRetryableTransientError(thrown, classify)).toBe(true);
      expect(isIamPropagationError(classify)).toBe(true);
      expect(classify).not.toBe(thrown.message);
    });

    it('keeps S3 OperationAborted retryable', async () => {
      mockSend.mockRejectedValue(
        Object.assign(
          new Error('A conflicting conditional operation is currently in progress against this resource.'),
          { name: 'OperationAborted', $metadata: { httpStatusCode: 409 } }
        )
      );

      const thrown = await capture(() =>
        provider.delete(LOGICAL_ID, BUCKET, RESOURCE_TYPE, {})
      );

      expect(thrown.message).not.toContain('conflicting conditional operation');
      expect(isRetryableTransientError(thrown, retryClassificationText(thrown))).toBe(true);
    });

    it('and withRetry ITSELF re-attempts the redacted wrap', async () => {
      mockSend.mockRejectedValue(accessDeniedNamingTheCaller('s3:CreateBucket'));
      const attempts: unknown[] = [];
      const logLines: string[] = [];

      await expect(
        withRetry(
          async () => {
            attempts.push(1);
            return provider.create(LOGICAL_ID, RESOURCE_TYPE, { BucketName: BUCKET });
          },
          LOGICAL_ID,
          {
            maxRetries: 2,
            sleep: async () => {},
            logger: {
              debug: (line: string) => logLines.push(line),
              warn: (line: string) => logLines.push(line),
            },
          }
        )
      ).rejects.toThrow(/AccessDenied/);

      expect(attempts).toHaveLength(3);
      expect(logLines.join('\n')).not.toContain(CALLER_ARN);
      expect(logLines.join('\n')).not.toContain('assumed-role');
    });

    it('NEGATIVE CONTROL: an UNSTAMPED wrap over a RETRYABLE cause stays terminal', async () => {
      const cause = Object.assign(
        new Error(
          'A conflicting conditional operation is currently in progress against this resource.'
        ),
        { name: 'OperationAborted', $metadata: { httpStatusCode: 409 } }
      );
      const unstamped = new ProvisioningError(
        'Failed to delete resource MyBucket',
        RESOURCE_TYPE,
        LOGICAL_ID,
        BUCKET,
        cause
      );

      expect(isRetryableTransientError(cause, cause.message)).toBe(true);
      expect(retryClassificationText(unstamped)).toBe(unstamped.message);
      expect(isRetryableTransientError(unstamped, retryClassificationText(unstamped))).toBe(false);

      expect(
        isRetryableTransientError(
          markRedactedCause(unstamped),
          retryClassificationText(unstamped)
        )
      ).toBe(true);
    });

    it('NEGATIVE CONTROL: a cdkd refusal with no retryable cause stays NON-retryable', async () => {
      mockSend.mockRejectedValue(
        Object.assign(new Error('The bucket you tried to delete is not empty'), {
          name: 'BucketNotEmpty',
          $metadata: { httpStatusCode: 409 },
        })
      );

      const thrown = await capture(() =>
        provider.delete(LOGICAL_ID, BUCKET, RESOURCE_TYPE, {})
      );

      expect(isRetryableTransientError(thrown, retryClassificationText(thrown))).toBe(false);
    });
  });

  describe('update()', () => {
    it('names the CLASS and withholds the caller identity from the thrown message', async () => {
      rejectAllExceptRegionProbe(accessDeniedNamingTheCaller('s3:PutBucketPublicAccessBlock'));

      const thrown = await capture(() => runUpdate());

      expect(thrown.name).toBe('ProvisioningError');
      expect(thrown.message).toContain(`Failed to update S3 bucket ${LOGICAL_ID}: AccessDenied`);
      expectNoCallerIdentity(thrown.message);
      expect(debugText()).toContain(CALLER_ARN);
      expect(defaultLevelText()).not.toContain(CALLER_ARN);
    });

    it('prints the ACTUAL class, not a hardcoded AccessDenied', async () => {
      rejectAllExceptRegionProbe(throttled());

      const thrown = await capture(() => runUpdate());

      expect(thrown.message).toContain(
        `Failed to update S3 bucket ${LOGICAL_ID}: ThrottlingException`
      );
      expect(thrown.message).not.toContain('Please reduce your request rate');
      expect(debugText()).toContain('Please reduce your request rate');
    });
  });

  describe('delete()', () => {
    it('names the CLASS and withholds the caller identity from the thrown message', async () => {
      mockSend.mockRejectedValue(accessDeniedNamingTheCaller('s3:DeleteBucket'));

      const thrown = await capture(() =>
        provider.delete(LOGICAL_ID, BUCKET, RESOURCE_TYPE, {})
      );

      expect(thrown.name).toBe('ProvisioningError');
      expect(thrown.message).toContain(`Failed to delete S3 bucket ${LOGICAL_ID}: AccessDenied`);
      expect(thrown.message).toContain('--verbose');
      expectNoCallerIdentity(thrown.message);
      expect(debugText()).toContain(CALLER_ARN);
      expect(defaultLevelText()).not.toContain(CALLER_ARN);
      expect(sentCommands()).toContain('DeleteBucketCommand');
    });

    it('NEGATIVE CONTROL: the non-empty-bucket refusal keeps its full CFn-parity remedy', async () => {
      mockSend.mockRejectedValue(
        Object.assign(new Error('The bucket you tried to delete is not empty'), {
          name: 'BucketNotEmpty',
          $metadata: { httpStatusCode: 409 },
        })
      );

      const thrown = await capture(() =>
        provider.delete(LOGICAL_ID, BUCKET, RESOURCE_TYPE, {})
      );

      expect(thrown.message).toContain(`bucket ${BUCKET} is not empty`);
      expect(thrown.message).toContain('Matching CloudFormation');
      expect(thrown.message).toContain('autoDeleteObjects: true');
      expect(thrown.message).not.toContain('--verbose');
    });
  });
});
