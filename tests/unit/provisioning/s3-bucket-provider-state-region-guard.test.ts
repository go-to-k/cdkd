import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend, clientRegion, warnSpy, debugSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  clientRegion: { value: 'us-east-1' },
  // Separate spies per level: the default level is `info`, so a `debug` line is invisible to the
  // operator and one spy cannot tell them apart.
  warnSpy: vi.fn(),
  debugSpy: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    s3: { send: mockSend, config: { region: () => Promise.resolve(clientRegion.value) } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: debugSpy,
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: debugSpy,
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});

import { NoSuchBucket } from '@aws-sdk/client-s3';
import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';
import {
  GUARD_READ_MAX_THROTTLE_RETRIES,
  guardReadRetryDelays,
} from '../../../src/deployment/guard-read-retry.js';

const RESOURCE_TYPE = 'AWS::S3::Bucket';
const BUCKET = 'my-globally-unique-bucket';

const sentCommands = (): string[] => mockSend.mock.calls.map((c) => c[0].constructor.name);

const location = (constraint: string | null): Record<string, unknown> => ({
  LocationConstraint: constraint,
});

function realNoSuchBucket(): Error {
  return new NoSuchBucket({
    message: 'The specified bucket does not exist',
    $metadata: { httpStatusCode: 404 },
  });
}

function accessDenied(): Error {
  const e = new Error('Access Denied');
  Object.assign(e, { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
  return e;
}

/**
 * S3's real wording, caller identity included, so assertions can tell printing the error class
 * from printing the message.
 */
function accessDeniedNamingTheCaller(): Error {
  const e = new Error(
    'User: arn:aws:sts::123456789012:assumed-role/deploy-role/cdkd-session is not authorized ' +
      'to perform: s3:GetBucketLocation on resource: "arn:aws:s3:::my-globally-unique-bucket"'
  );
  Object.assign(e, { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
  return e;
}

function bareRedirectStatus(region: string): Error {
  const e = new Error('Moved Permanently');
  Object.assign(e, {
    name: 'S3ServiceException',
    $response: { headers: { 'x-amz-bucket-region': region } },
    $metadata: { httpStatusCode: 301 },
  });
  return e;
}

/**
 * The SDK puts the wire code on `name`; a plain `new Error('ThrottlingException: ...')` would
 * render as `(Error)`.
 */
function throttled(): Error {
  const e = new Error('Rate exceeded');
  Object.assign(e, { name: 'ThrottlingException', $metadata: { httpStatusCode: 503 } });
  return e;
}

/** The probe retries throttles, so every attempt must be throttled for it to fail to answer. */
function throttleEveryProbeAttempt(): void {
  for (let i = 0; i <= GUARD_READ_MAX_THROTTLE_RETRIES; i++) mockSend.mockRejectedValueOnce(throttled());
}
const PROBE_ATTEMPTS = Array.from(
  { length: GUARD_READ_MAX_THROTTLE_RETRIES + 1 },
  () => 'GetBucketLocationCommand'
);

/** A 403's `x-amz-bucket-region` echoes the endpoint that answered, not the bucket's region. */
function accessDeniedCarryingEndpointRegion(region: string): Error {
  const e = new Error('Access Denied');
  Object.assign(e, {
    name: 'AccessDenied',
    $response: { headers: { 'x-amz-bucket-region': region } },
    $metadata: { httpStatusCode: 403 },
  });
  return e;
}

function redirectCarryingRegion(region: string): Error {
  const e = new Error('PermanentRedirect');
  Object.assign(e, {
    name: 'PermanentRedirect',
    $response: { headers: { 'x-amz-bucket-region': region } },
    $metadata: { httpStatusCode: 301 },
  });
  return e;
}

const UPDATE_PROPS = { BucketName: BUCKET, PublicAccessBlockConfiguration: { BlockPublicAcls: true } };

describe('S3BucketProvider state-record region guard (issue #2245)', () => {
  let provider: S3BucketProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    clientRegion.value = 'us-east-1';
    provider = new S3BucketProvider();
    guardReadRetryDelays.sleep = async () => {};
  });

  describe('update() refuses a recorded bucket that lives elsewhere', () => {
    it('stops BEFORE any configuration write', async () => {
      mockSend.mockResolvedValueOnce(location('us-west-2'));

      await expect(
        provider.update('MyBucket', BUCKET, RESOURCE_TYPE, UPDATE_PROPS, {})
      ).rejects.toThrow(/Refusing to update S3 bucket/);

      expect(sentCommands()).toEqual(['GetBucketLocationCommand']);
    });

    it('names both regions and the remedy, so the refusal is actionable', async () => {
      mockSend.mockResolvedValueOnce(location('us-west-2'));

      const error = await provider
        .update('MyBucket', BUCKET, RESOURCE_TYPE, UPDATE_PROPS, {})
        .then(
          () => undefined,
          (e: unknown) => e as Error
        );

      expect(error?.message).toContain('the bucket lives in us-west-2');
      expect(error?.message).toContain("this stack's state is for us-east-1");
      expect(error?.message).toContain(
        "drop this bucket's record with cdkd orphan '<StackPath>/<Path/To/Bucket>', which removes " +
          'only that record'
      );
      expect(error?.message).toContain(
        "first giving it a BucketName unique to that region if the template fixes this one"
      );
      expect(error?.message).not.toContain('cdkd state orphan');
    });

    it('marks the refusal NON-RETRYABLE, and is not re-labelled as an AWS failure', async () => {
      mockSend.mockResolvedValueOnce(location('us-west-2'));

      const error = await provider
        .update('MyBucket', BUCKET, RESOURCE_TYPE, UPDATE_PROPS, {})
        .then(
          () => undefined,
          (e: unknown) => e as Error
        );

      expect(error).toBeDefined();
      expect(isMarkedNonRetryable(error as Error)).toBe(true);
      expect((error as Error).message).not.toContain('Failed to update S3 bucket');
      expect((error as Error).message).toMatch(/^Refusing to update S3 bucket/);
      // `does not exist` matches a transient-error pattern, so a refusal containing it would be
      // retried.
      expect((error as Error).message).not.toContain('does not exist');
    });
  });

  describe('update() leaves the legitimate paths alone', () => {
    it('applies configuration normally when the bucket is in THIS region', async () => {
      mockSend.mockResolvedValueOnce(location(null));
      mockSend.mockResolvedValue({});

      const result = await provider.update('MyBucket', BUCKET, RESOURCE_TYPE, UPDATE_PROPS, {});

      expect(result).toMatchObject({ physicalId: BUCKET, wasReplaced: false });
      expect(sentCommands()).toContain('PutPublicAccessBlockCommand');
    });

    it("folds the legacy 'EU' alias rather than refusing on it", async () => {
      clientRegion.value = 'eu-west-1';
      mockSend.mockResolvedValueOnce(location('EU'));
      mockSend.mockResolvedValue({});

      await expect(
        provider.update('MyBucket', BUCKET, RESOURCE_TYPE, UPDATE_PROPS, {})
      ).resolves.toMatchObject({ physicalId: BUCKET });
    });

    it('compares case-insensitively on the DEPLOY side, where a raw spelling can arrive', async () => {
      clientRegion.value = 'EU-WEST-1';
      mockSend.mockResolvedValueOnce(location('eu-west-1'));
      mockSend.mockResolvedValue({});

      await expect(
        provider.update('MyBucket', BUCKET, RESOURCE_TYPE, UPDATE_PROPS, {})
      ).resolves.toMatchObject({ physicalId: BUCKET });
    });

    it('PROCEEDS when the probe says the bucket does not exist', async () => {
      mockSend.mockRejectedValueOnce(realNoSuchBucket());
      mockSend.mockResolvedValue({});

      await expect(
        provider.update('MyBucket', BUCKET, RESOURCE_TYPE, UPDATE_PROPS, {})
      ).resolves.toMatchObject({ physicalId: BUCKET });
      expect(sentCommands()).toContain('PutPublicAccessBlockCommand');
    });

    it('PROCEEDS when the probe could not answer at all', async () => {
      throttleEveryProbeAttempt();
      mockSend.mockResolvedValue({});

      await expect(
        provider.update('MyBucket', BUCKET, RESOURCE_TYPE, UPDATE_PROPS, {})
      ).resolves.toMatchObject({ physicalId: BUCKET });
    });

    it('does not probe at all when the update is a REPLACEMENT', async () => {
      const result = provider.update(
        'MyBucket',
        BUCKET,
        RESOURCE_TYPE,
        { BucketName: 'a-different-name' },
        {}
      );

      await expect(result).rejects.toBeInstanceOf(ResourceUpdateNotSupportedError);
      await expect(result).rejects.toThrow(/BucketName .*cannot be changed after creation/);
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('a failed probe that still names the region is an ANSWER, not a shrug', () => {
    it('REFUSES a delete when the probe FAILED but its headers name another region', async () => {
      mockSend.mockRejectedValueOnce(redirectCarryingRegion('us-west-2'));

      await expect(
        provider.delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, {
          expectedRegion: 'us-east-1',
        })
      ).rejects.toThrow(/Refusing to delete S3 bucket/);

      expect(sentCommands()).toEqual(['GetBucketLocationCommand']);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('PROCEEDS when those headers name THIS region', async () => {
      mockSend.mockRejectedValueOnce(redirectCarryingRegion('us-east-1'));
      mockSend.mockResolvedValue({});

      await provider.delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      });

      expect(sentCommands()).toEqual(['GetBucketLocationCommand', 'DeleteBucketCommand']);
      // The command sequence matches the `indeterminate` path's, so only the missing warning
      // proves the header was read.
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('does NOT read a 403 header as the bucket region, so the fail-open WARNS', async () => {
      mockSend.mockRejectedValueOnce(accessDeniedCarryingEndpointRegion('us-east-1'));
      mockSend.mockResolvedValue({});

      await provider.delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      });

      expect(warnSpy).toHaveBeenCalled();
      expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('did NOT run');
    });

    it('does NOT read a 403 header as a MISMATCH either -- it is not evidence at all', async () => {
      mockSend.mockRejectedValueOnce(accessDeniedCarryingEndpointRegion('us-west-2'));
      mockSend.mockResolvedValue({});

      await provider.delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      });

      expect(sentCommands()).toEqual(['GetBucketLocationCommand', 'DeleteBucketCommand']);
      expect(warnSpy).toHaveBeenCalled();
    });

    it('does NOT accept a bare 301 STATUS as evidence -- only the wire CODE counts', async () => {
      mockSend.mockRejectedValueOnce(bareRedirectStatus('us-east-1'));
      mockSend.mockResolvedValue({});

      await provider.delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      });

      expect(warnSpy).toHaveBeenCalled();
      expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('did NOT run');
    });

    it('lets ABSENCE win over a header describing the endpoint that was asked', async () => {
      const gone = realNoSuchBucket();
      Object.assign(gone, { $response: { headers: { 'x-amz-bucket-region': 'us-west-2' } } });
      mockSend.mockRejectedValueOnce(gone);
      mockSend.mockResolvedValue({});

      await provider.delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      });

      expect(sentCommands()).toEqual(['GetBucketLocationCommand', 'DeleteBucketCommand']);
    });
  });

  describe('delete() refuses a recorded bucket that lives elsewhere', () => {
    it('stops BEFORE the DeleteBucket that the redirect middleware would have completed', async () => {
      mockSend.mockResolvedValueOnce(location('us-west-2'));

      await expect(
        provider.delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, {
          expectedRegion: 'us-east-1',
        })
      ).rejects.toThrow(/Refusing to delete S3 bucket/);

      expect(sentCommands()).toEqual(['GetBucketLocationCommand']);
    });

    it('does not EMPTY the foreign bucket either, even with the auto-delete opt-in', async () => {
      mockSend.mockResolvedValueOnce(location('us-west-2'));

      await expect(
        provider.delete(
          'MyBucket',
          BUCKET,
          RESOURCE_TYPE,
          { Tags: [{ Key: 'aws-cdk:auto-delete-objects', Value: 'true' }] },
          { expectedRegion: 'us-east-1' }
        )
      ).rejects.toThrow(/Refusing to delete S3 bucket/);

      const names = sentCommands();
      expect(names).not.toContain('ListObjectVersionsCommand');
      expect(names).not.toContain('DeleteObjectsCommand');
      expect(names).not.toContain('DeleteBucketCommand');
    });

    it('marks the refusal NON-RETRYABLE and says the deletion cannot be undone', async () => {
      mockSend.mockResolvedValueOnce(location('us-west-2'));

      const error = await provider
        .delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, { expectedRegion: 'us-east-1' })
        .then(
          () => undefined,
          (e: unknown) => e as Error
        );

      expect(error).toBeDefined();
      expect(isMarkedNonRetryable(error as Error)).toBe(true);
      expect((error as Error).message).toContain('cannot be undone');
      expect((error as Error).message).not.toContain('does not exist');
    });

    it('gives the DELETE branch its own remedy, not the update one', async () => {
      mockSend.mockResolvedValueOnce(location('us-west-2'));

      const error = await provider
        .delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, { expectedRegion: 'us-east-1' })
        .then(
          () => undefined,
          (e: unknown) => e as Error
        );

      expect(error?.message).not.toContain('rerun this stack against');
      expect(error?.message).toContain("(<region> is this stack's region, not the bucket's)");
      expect(error?.message).toContain('delete it deliberately in us-west-2');
      expect(error?.message).toContain(
        "cdkd state orphan '<stack>' --stack-region '<region>' --resource MyBucket, which drops only this record"
      );
    });

    it('names the whole-stack drop only on a stack destroy (go-to-k/cdkd#4602)', async () => {
      mockSend.mockResolvedValueOnce(location('us-west-2'));

      const error = await provider
        .delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, {
          expectedRegion: 'us-east-1',
          stackDestroy: true,
        })
        .then(
          () => undefined,
          (e: unknown) => e as Error
        );

      expect(error?.message).toContain(
        "cdkd state orphan '<stack>' --stack-region '<region>', which drops every record the stack " +
          "still has in that region, not just this one (add '--resource MyBucket' to drop only this one)"
      );
    });
  });

  describe('a delete that proceeds unverified says so where the operator sees it', () => {
    it('WARNS -- not debug -- when the identity check could not run', async () => {
      mockSend.mockRejectedValueOnce(accessDenied());
      mockSend.mockResolvedValue({});

      await provider.delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      });

      expect(warnSpy).toHaveBeenCalled();
      const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('GetBucketLocation');
      expect(warned).toContain('did NOT run');
      expect(warned).toContain(BUCKET);
    });

    it('names the consequence and both ways out, so the warning is actionable', async () => {
      mockSend.mockRejectedValueOnce(accessDenied());
      mockSend.mockResolvedValue({});

      await provider.delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      });

      const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('delete THAT bucket');
      expect(warned).toContain('Re-run the destroy');
      expect(warned).toContain('s3:GetBucketLocation');
      expect(warned).toContain('bucket policy can Deny it');
    });

    it('carries the error class, so a throttle is distinguishable from a denial', async () => {
      throttleEveryProbeAttempt();
      mockSend.mockResolvedValue({});

      await provider.delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      });

      const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('ThrottlingException');
      expect(warned).not.toContain('AccessDenied');
    });

    it('names the error CLASS at default verbosity, never AWS s caller identity', async () => {
      mockSend.mockRejectedValueOnce(accessDeniedNamingTheCaller());
      mockSend.mockResolvedValue({});

      await provider.delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      });

      const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('AccessDenied');
      expect(warned).not.toContain('assumed-role');
      expect(warned).not.toContain('123456789012');
      expect(warned).not.toContain('cdkd-session');
      expect(warned).toContain('--verbose');
    });

    it('keeps AWS s own message, at debug', async () => {
      mockSend.mockRejectedValueOnce(accessDeniedNamingTheCaller());
      mockSend.mockResolvedValue({});

      await provider.delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      });

      expect(debugSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('assumed-role');
    });

    it('stays QUIET on the ordinary verified destroy', async () => {
      mockSend.mockResolvedValueOnce(location(null));
      mockSend.mockResolvedValue({});

      await provider.delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      });

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('keeps the UPDATE degrade at debug, where the failure is recoverable', async () => {
      mockSend.mockRejectedValueOnce(accessDenied());
      mockSend.mockResolvedValue({});

      await provider.update('MyBucket', BUCKET, RESOURCE_TYPE, UPDATE_PROPS, {});

      expect(warnSpy).not.toHaveBeenCalled();
      expect(debugSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('did NOT run');
    });
  });

  describe('delete() leaves the legitimate destroys alone', () => {
    it('deletes normally when the bucket is in the recorded region', async () => {
      mockSend.mockResolvedValueOnce(location(null));
      mockSend.mockResolvedValue({});

      await provider.delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      });

      expect(sentCommands()).toEqual(['GetBucketLocationCommand', 'DeleteBucketCommand']);
    });

    it('does not probe when the state record carries no region, but SAYS SO', async () => {
      mockSend.mockResolvedValue({});

      await provider.delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, {});

      expect(sentCommands()).toEqual(['DeleteBucketCommand']);
      const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('did NOT run');
      expect(warned).toContain('carries no region');
      expect(warned).toContain('delete THAT bucket');
    });

    it('points a no-region record at the fix that applies to IT, not at IAM', async () => {
      mockSend.mockResolvedValue({});

      await provider.delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, {});

      const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('Re-deploy the stack');
      expect(warned).not.toContain('grant s3:GetBucketLocation');
    });

    it('does not probe when no delete context is supplied, and SAYS SO', async () => {
      mockSend.mockResolvedValue({});

      await provider.delete('MyBucket', BUCKET, RESOURCE_TYPE);

      expect(sentCommands()).toEqual(['DeleteBucketCommand']);
      expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('carries no region');
    });

    it('keeps the already-gone destroy idempotent', async () => {
      mockSend.mockRejectedValueOnce(realNoSuchBucket());
      mockSend.mockRejectedValueOnce(realNoSuchBucket());

      await expect(
        provider.delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, {
          expectedRegion: 'us-east-1',
        })
      ).resolves.toBeUndefined();

      expect(sentCommands()).toEqual(['GetBucketLocationCommand', 'DeleteBucketCommand']);
    });

    it('PROCEEDS when the probe could not answer at all', async () => {
      throttleEveryProbeAttempt();
      mockSend.mockResolvedValue({});

      await provider.delete('MyBucket', BUCKET, RESOURCE_TYPE, undefined, {
        expectedRegion: 'us-east-1',
      });

      expect(sentCommands()).toEqual([...PROBE_ATTEMPTS, 'DeleteBucketCommand']);
    });

    it('still empties and deletes a non-empty in-region bucket that opted in', async () => {
      let emptied = false;
      mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        switch (cmd.constructor.name) {
          case 'GetBucketLocationCommand':
            return Promise.resolve(location(null));
          case 'DeleteBucketCommand':
            if (emptied) return Promise.resolve({});
            return Promise.reject(new Error('The bucket you tried to delete is not empty'));
          case 'ListObjectVersionsCommand':
            return Promise.resolve({ Versions: [{ Key: 'doc.txt', VersionId: 'v1' }] });
          case 'DeleteObjectsCommand':
            emptied = true;
            return Promise.resolve({});
          default:
            return Promise.resolve({});
        }
      });

      await provider.delete(
        'MyBucket',
        BUCKET,
        RESOURCE_TYPE,
        { Tags: [{ Key: 'aws-cdk:auto-delete-objects', Value: 'true' }] },
        { expectedRegion: 'us-east-1' }
      );

      expect(sentCommands()).toEqual([
        'GetBucketLocationCommand',
        'DeleteBucketCommand',
        'ListObjectVersionsCommand',
        'DeleteObjectsCommand',
        'DeleteBucketCommand',
      ]);
    });
  });
});
