import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { NoSuchBucket } from '@aws-sdk/client-s3';

const { mockSend, clientRegion, warnSpy, debugSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  clientRegion: { value: 'us-east-1' },
  // Separate spies per level: the default is `info`, so a `debug` line is not seen by the
  // operator.
  warnSpy: vi.fn(),
  debugSpy: vi.fn(),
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

import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';
import { createdBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';

const RESOURCE_TYPE = 'AWS::S3::Bucket';
const BUCKET = 'my-globally-unique-bucket';

const sentCommands = (): string[] => mockSend.mock.calls.map((c) => c[0].constructor.name);

function realNoSuchBucket(): Error {
  return new NoSuchBucket({ message: 'The specified bucket does not exist', $metadata: { httpStatusCode: 404 } });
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

function accessDenied(): Error {
  const e = new Error('Access Denied');
  Object.assign(e, { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
  return e;
}

function ownedElsewhere(region?: string): Error {
  const e = new Error('you already own it');
  e.name = 'BucketAlreadyOwnedByYou';
  Object.assign(e, {
    $metadata: { httpStatusCode: 409 },
    ...(region ? { $response: { headers: { 'x-amz-bucket-region': region } } } : {}),
  });
  return e;
}

const CREATE_PROPS = {
  BucketName: BUCKET,
  VersioningConfiguration: { Status: 'Enabled' },
};

/**
 * Generated name: the legacy 200 is adopted only for these; an explicit `BucketName` found by the
 * pre-flight is refused.
 */
const GENERATED_PROPS = { VersioningConfiguration: { Status: 'Enabled' } };

/**
 * In us-east-1 only, CreateBucket on a bucket you already own returns 200 (resetting its ACLs),
 * not BucketAlreadyOwnedByYou.
 */
describe('S3BucketProvider us-east-1 create pre-flight (issue #2241)', () => {
  let provider: S3BucketProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    clientRegion.value = 'us-east-1';
    provider = new S3BucketProvider();
  });

  describe('the bucket was already there: the legacy 200 must not license a delete', () => {
    it('does NOT delete a PRE-EXISTING us-east-1 bucket when a sub-config call then fails', async () => {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom'));

      await expect(provider.create('MyBucket', RESOURCE_TYPE, GENERATED_PROPS)).rejects.toThrow(
        'Failed to create S3 bucket'
      );

      const names = sentCommands();
      expect(names).not.toContain('DeleteBucketCommand');
      expect(names).toEqual([
        'GetBucketLocationCommand',
        'CreateBucketCommand',
        'GetBucketAbacCommand',
        'PutBucketVersioningCommand',
      ]);
    });

    it('warns that the bucket was ADOPTED and that its ACLs were reset', async () => {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValue({});

      const { physicalId } = await provider.create('MyBucket', RESOURCE_TYPE, GENERATED_PROPS);

      const message = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(message).toContain('already existed in us-east-1 and was ADOPTED, not created');
      expect(message).toContain('access control lists');
      expect(message).toContain(physicalId);
    });

    // A null or absent LocationConstraint means us-east-1, never "unknown".
    for (const [label, response] of [
      ['an absent field', {}],
      ['an empty string', { LocationConstraint: '' }],
      ['an explicit null', { LocationConstraint: null }],
    ] as const) {
      it(`reads ${label} as "already in us-east-1" and withholds the cleanup`, async () => {
        mockSend.mockResolvedValueOnce(response);
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom'));

        await expect(provider.create('MyBucket', RESOURCE_TYPE, GENERATED_PROPS)).rejects.toThrow(
          'Failed to create S3 bucket'
        );

        expect(sentCommands()).not.toContain('DeleteBucketCommand');
      });

      it(`reads ${label} as "already in us-east-1" and refuses an explicit name before the send`, async () => {
        mockSend.mockResolvedValueOnce(response);

        const error = await provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS).then(
          () => expect.fail('create resolved'),
          (e: unknown) => e as Error
        );

        expect(error.message).toContain(`Refusing to adopt S3 bucket ${BUCKET}`);
        expect(error.message).toContain('already exists in us-east-1');
        expect(sentCommands()).toEqual(['GetBucketLocationCommand']);
        expect(warnSpy).not.toHaveBeenCalled();
      });
    }
  });

  describe('the bucket was NOT there: issue #376 self-heal still works in us-east-1', () => {
    it('DOES delete the bucket it just created when a sub-config call fails', async () => {
      mockSend.mockRejectedValueOnce(realNoSuchBucket());
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom'));
      mockSend.mockResolvedValueOnce({});

      await expect(provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS)).rejects.toThrow(
        'Failed to create S3 bucket'
      );

      expect(sentCommands()).toEqual([
        'GetBucketLocationCommand',
        'CreateBucketCommand',
        'PutBucketVersioningCommand',
        'DeleteBucketCommand',
      ]);
      const deleteCall = mockSend.mock.calls.find(
        (c) => c[0].constructor.name === 'DeleteBucketCommand'
      );
      expect(deleteCall?.[0].input).toEqual({ Bucket: BUCKET });
    });

    for (const [label, build] of [
      ['the modeled NoSuchBucket class the client really produces', realNoSuchBucket],
      [
        'a bare error carrying only the wire CODE',
        () =>
          Object.assign(new Error('The specified bucket does not exist'), {
            name: 'NoSuchBucket',
          }),
      ],
    ] as const) {
      it(`reads ${label} as absence, so the self-heal still runs`, async () => {
        mockSend.mockRejectedValueOnce(build());
        mockSend.mockResolvedValueOnce({});
        mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom'));
        mockSend.mockResolvedValueOnce({});

        await expect(provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS)).rejects.toThrow(
          'Failed to create S3 bucket'
        );

        expect(sentCommands()).toContain('DeleteBucketCommand');
      });
    }

    it('does NOT read a bare HTTP 404 as absence, so a non-S3 404 cannot license the delete', async () => {
      mockSend.mockRejectedValueOnce(
        Object.assign(new Error('404 Not Found'), {
          name: 'S3ServiceException',
          $metadata: { httpStatusCode: 404 },
        })
      );
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom'));

      await expect(provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS)).rejects.toThrow(
        'Failed to create S3 bucket'
      );

      expect(sentCommands()).not.toContain('DeleteBucketCommand');
    });

    it('creates normally, with ONE probe and no warning, when nothing fails', async () => {
      mockSend.mockRejectedValueOnce(realNoSuchBucket());
      mockSend.mockResolvedValue({});

      const result = await provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS);

      expect(result.physicalId).toBe(BUCKET);
      const names = sentCommands();
      expect(names.filter((n) => n === 'GetBucketLocationCommand')).toHaveLength(1);
      expect(names).not.toContain('DeleteBucketCommand');
      expect(names).toContain('PutBucketVersioningCommand');
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  describe('an unanswered probe withholds the delete rather than guessing', () => {
    it('does NOT clean up when the probe failed for a reason other than absence', async () => {
      mockSend.mockRejectedValueOnce(accessDenied());
      mockSend.mockRejectedValueOnce(accessDenied());
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom'));

      await expect(provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS)).rejects.toThrow(
        'Failed to create S3 bucket'
      );

      expect(sentCommands()).not.toContain('DeleteBucketCommand');
    });

    it('names the manual cleanup, so the orphan it declines to delete is recoverable', async () => {
      mockSend.mockRejectedValueOnce(accessDenied());
      mockSend.mockRejectedValueOnce(accessDenied());
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom'));

      await expect(provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS)).rejects.toThrow(
        'Failed to create S3 bucket'
      );

      const message = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(message).toContain('Not cleaning up S3 bucket');
      // The trailing `\n` anchors the end of the command, so a name with anything appended does
      // not match.
      expect(`${message}\n`).toContain(`aws s3api delete-bucket --bucket ${BUCKET}\n`);
    });
  });

  describe('interaction with the issue #2227 adopt guard, in us-east-1', () => {
    it('REFUSES a foreign-region owned bucket, with the 409 header answering', async () => {
      mockSend.mockResolvedValueOnce({ LocationConstraint: 'us-west-2' });
      mockSend.mockRejectedValueOnce(ownedElsewhere('us-west-2'));

      await expect(provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS)).rejects.toThrow(
        /Refusing to adopt existing S3 bucket/
      );

      expect(sentCommands()).toEqual(['GetBucketLocationCommand', 'CreateBucketCommand']);
    });

    it('costs TWO location lookups when the 409 carries no region header', async () => {
      mockSend.mockResolvedValueOnce({ LocationConstraint: 'us-west-2' });
      mockSend.mockRejectedValueOnce(ownedElsewhere());
      mockSend.mockResolvedValueOnce({ LocationConstraint: 'us-west-2' });

      await expect(provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS)).rejects.toThrow(
        /lives in us-west-2, while this stack deploys to us-east-1/
      );

      expect(sentCommands()).toEqual([
        'GetBucketLocationCommand',
        'CreateBucketCommand',
        'GetBucketLocationCommand',
      ]);
    });

    it('REFUSES rather than warns if a 200 ever arrives over a foreign-region bucket', async () => {
      // Real AWS cannot produce this today (a foreign-region bucket answers 409); the guard is
      // fenced anyway.
      mockSend.mockResolvedValueOnce({ LocationConstraint: 'us-west-2' });
      mockSend.mockResolvedValueOnce({});

      await expect(provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS)).rejects.toThrow(
        /Refusing to adopt existing S3 bucket/
      );

      expect(sentCommands()).toEqual(['GetBucketLocationCommand', 'CreateBucketCommand']);
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  describe('the create catch cannot claim a cdkd refusal', () => {
    // Source-level on purpose: no input can currently tell whether the ProvisioningError
    // pass-through exists.
    it('re-throws a ProvisioningError before classifying, as the catch of last resort', async () => {
      const { readFileSync } = await import('node:fs');
      const src = readFileSync(
        new URL('../../../src/provisioning/providers/s3-bucket/create.ts', import.meta.url),
        'utf-8'
      );

      const catchIdx = src.indexOf('} catch (createError) {');
      expect(catchIdx, 'the create-path catch this fence is about no longer exists').toBeGreaterThan(
        -1
      );
      const passThrough = src.indexOf(
        'if (createError instanceof ProvisioningError) throw createError;',
        catchIdx
      );
      const classifier = src.indexOf("createError.name === 'BucketAlreadyOwnedByYou'", catchIdx);

      expect(passThrough, 'the typed pass-through is missing from the create catch').toBeGreaterThan(
        -1
      );
      expect(passThrough).toBeLessThan(classifier);
    });
  });

  describe('the create-path warnings name the error class, not the caller', () => {
    it('does NOT print the caller identity when it declines to clean up', async () => {
      mockSend.mockRejectedValueOnce(accessDeniedNamingTheCaller());
      mockSend.mockRejectedValueOnce(accessDeniedNamingTheCaller());
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom'));

      await expect(provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS)).rejects.toThrow(
        'Failed to create S3 bucket'
      );

      const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('Not cleaning up S3 bucket');
      expect(warned).toContain('AccessDenied');
      expect(warned).not.toContain('assumed-role');
      expect(warned).not.toContain('123456789012');
      expect(warned).not.toContain('cdkd-session');
      expect(warned).toContain('--verbose');
    });

    it('keeps AWS s own message for that arm, at debug', async () => {
      mockSend.mockRejectedValueOnce(accessDeniedNamingTheCaller());
      mockSend.mockRejectedValueOnce(accessDenied());
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom'));

      await expect(provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS)).rejects.toThrow(
        'Failed to create S3 bucket'
      );

      expect(debugSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('assumed-role');
    });

    it('does NOT print the caller identity when the cleanup DELETE itself fails', async () => {
      mockSend.mockRejectedValueOnce(realNoSuchBucket());
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom'));
      const denied = new Error(
        'User: arn:aws:sts::123456789012:assumed-role/deploy-role/cdkd-session is not authorized ' +
          'to perform: s3:DeleteBucket on resource: "arn:aws:s3:::my-globally-unique-bucket"'
      );
      Object.assign(denied, { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
      mockSend.mockRejectedValueOnce(denied);

      await expect(provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS)).rejects.toThrow(
        'applyConfiguration boom'
      );

      const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('Failed to clean up partially-created S3 bucket');
      expect(warned).toContain('AccessDenied');
      expect(warned).not.toContain('assumed-role');
      expect(warned).toContain('--verbose');
      // The trailing `\n` anchors the end of the command, so a name with anything appended does
      // not match.
      expect(`${warned}\n`).toContain(`aws s3api delete-bucket --bucket ${BUCKET}\n`);
      expect(debugSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('assumed-role');
    });
  });

  describe('the probe is charged to us-east-1 only', () => {
    it('issues NO pre-flight call in another region, where the 200 already proves the create', async () => {
      clientRegion.value = 'eu-west-1';
      mockSend.mockResolvedValue({});

      await provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS);

      const names = sentCommands();
      expect(names[0]).toBe('CreateBucketCommand');
      expect(names).not.toContain('GetBucketLocationCommand');
    });

    it('still deletes what it created in another region when a sub-config call fails', async () => {
      clientRegion.value = 'eu-west-1';
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom'));
      mockSend.mockResolvedValueOnce({});

      await expect(provider.create('MyBucket', RESOURCE_TYPE, CREATE_PROPS)).rejects.toThrow(
        'Failed to create S3 bucket'
      );

      expect(sentCommands()).toEqual([
        'CreateBucketCommand',
        'PutBucketVersioningCommand',
        'DeleteBucketCommand',
      ]);
    });

    it('recognises us-east-1 through a raw `--region US-EAST-1` spelling', async () => {
      clientRegion.value = 'US-EAST-1';
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom'));

      await expect(provider.create('MyBucket', RESOURCE_TYPE, GENERATED_PROPS)).rejects.toThrow(
        'Failed to create S3 bucket'
      );

      expect(sentCommands()[0]).toBe('GetBucketLocationCommand');
      expect(sentCommands()).not.toContain('DeleteBucketCommand');

      const created = mockSend.mock.calls.find(
        (c) => c[0].constructor.name === 'CreateBucketCommand'
      );
      expect(created?.[0].input).not.toHaveProperty('CreateBucketConfiguration');
    });
  });

  describe('createdBeforeFailure mark (go-to-k/cdkd#4583)', () => {
    async function failure(props: Record<string, unknown> = CREATE_PROPS): Promise<unknown> {
      return provider.create('MyBucket', RESOURCE_TYPE, props).then(
        () => expect.fail('create resolved'),
        (e: unknown) => e
      );
    }

    it('does not mark a pre-existing bucket adopted through the legacy 200', async () => {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom'));

      const error = await failure(GENERATED_PROPS);

      expect(sentCommands()).toEqual([
        'GetBucketLocationCommand',
        'CreateBucketCommand',
        'GetBucketAbacCommand',
        'PutBucketVersioningCommand',
      ]);
      expect(createdBeforeFailure(error, 'MyBucket', RESOURCE_TYPE)).toBeUndefined();
    });

    it('does not mark when the probe could not answer (cleanup withheld)', async () => {
      mockSend.mockRejectedValueOnce(accessDenied());
      mockSend.mockRejectedValueOnce(accessDenied());
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom'));

      const error = await failure();

      expect(sentCommands()).toEqual([
        'GetBucketLocationCommand',
        'ListBucketsCommand',
        'CreateBucketCommand',
        'GetBucketAbacCommand',
        'PutBucketVersioningCommand',
      ]);
      expect(createdBeforeFailure(error, 'MyBucket', RESOURCE_TYPE)).toBeUndefined();
    });

    it('marks the bucket it created when the cleanup delete fails', async () => {
      mockSend.mockRejectedValueOnce(realNoSuchBucket());
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom'));
      mockSend.mockRejectedValueOnce(new Error('DeleteBucket boom'));

      const error = await failure();

      expect(sentCommands()).toContain('DeleteBucketCommand');
      expect(createdBeforeFailure(error, 'MyBucket', RESOURCE_TYPE)).toBe(BUCKET);
    });

    it('does not mark the bucket it created when the cleanup delete succeeded', async () => {
      mockSend.mockRejectedValueOnce(realNoSuchBucket());
      mockSend.mockResolvedValueOnce({});
      mockSend.mockRejectedValueOnce(new Error('applyConfiguration boom'));
      mockSend.mockResolvedValueOnce({});

      const error = await failure();

      expect(sentCommands()).toContain('DeleteBucketCommand');
      expect(createdBeforeFailure(error, 'MyBucket', RESOURCE_TYPE)).toBeUndefined();
    });
  });
});
