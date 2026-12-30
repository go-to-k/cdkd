import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
} from '@aws-sdk/client-s3';

// Mock AWS clients before importing the provider
const mockSend = vi.fn();
const mockEc2Send = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-ec2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-ec2')>();
  return {
    ...actual,
    EC2Client: vi.fn(() => ({
      send: mockEc2Send,
    })),
  };
});

// Mutable so a test can drive the client's region (issue #1815 partition
// derivation). Reset to `us-east-1` in `beforeEach`.
const clientRegion = vi.hoisted(() => ({ value: 'us-east-1' as string | undefined }));

// The create goes through its own S3Client (issue #4639); answer it with the
// same send double as the shared one.
vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>();
  return {
    ...actual,
    S3Client: vi.fn(() => ({
      send: (...args: unknown[]) => mockSend(...args),
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    s3: {
      send: mockSend,
      config: {
        region: () => Promise.resolve(clientRegion.value),
      },
    },
    sts: { send: mockSend },
  }),
}));

const logSpies = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn() }));

vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: logSpies.debug,
    info: logSpies.info,
    warn: vi.fn(),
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

import { isMarkedNonRetryable } from '../../../../src/deployment/retryable-errors.js';
import { S3DirectoryBucketProvider } from '../../../../src/provisioning/providers/s3-directory-bucket-provider.js';

describe('S3DirectoryBucketProvider', () => {
  let provider: S3DirectoryBucketProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    clientRegion.value = 'us-east-1';
    // Default EC2 mock: resolve AZ name to AZ ID
    mockEc2Send.mockResolvedValue({
      AvailabilityZones: [{ ZoneId: 'use1-az4', ZoneName: 'us-east-1c' }],
    });
    provider = new S3DirectoryBucketProvider();
  });

  describe('create', () => {
    it('should create a directory bucket and return physicalId and Arn', async () => {
      // GetCallerIdentity for the ARN first (#4583), then CreateBucketCommand
      mockSend
        .mockResolvedValueOnce({ Account: '123456789012' }) // GetCallerIdentityCommand (resolved before CreateBucket, #4583)
        .mockResolvedValueOnce({}); // CreateBucketCommand

      const result = await provider.create(
        'DirectoryBucket',
        'AWS::S3Express::DirectoryBucket',
        {
          BucketName: 'my-bucket--use1-az4--x-s3',
          DataRedundancy: 'SingleAvailabilityZone',
          LocationName: 'us-east-1c--x-s3',
        }
      );

      expect(result.physicalId).toBe('my-bucket--use1-az4--x-s3');
      expect(result.attributes).toEqual({
        Arn: 'arn:aws:s3express:us-east-1:123456789012:bucket/my-bucket--use1-az4--x-s3',
      });

      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(mockSend.mock.calls[1][0]).toBeInstanceOf(CreateBucketCommand);
      expect(mockSend.mock.calls[1][0].input).toEqual({
        Bucket: 'my-bucket--use1-az4--x-s3',
        CreateBucketConfiguration: {
          Bucket: {
            Type: 'Directory',
            DataRedundancy: 'SingleAvailabilityZone',
          },
          Location: {
            Name: 'use1-az4',
            Type: 'AvailabilityZone',
          },
        },
      });
    });

    it('sends Location.Type LocalZone for SingleLocalZone, with the zone id unchanged (#5317)', async () => {
      mockEc2Send.mockRejectedValue(new Error('InvalidParameterValue'));
      mockSend.mockResolvedValueOnce({ Account: '123456789012' }).mockResolvedValueOnce({});

      await provider.create('DirectoryBucket', 'AWS::S3Express::DirectoryBucket', {
        BucketName: 'my-bucket--usw2-lax1-az1--x-s3',
        DataRedundancy: 'SingleLocalZone',
        LocationName: 'usw2-lax1-az1--x-s3',
      });

      expect(mockSend.mock.calls[1][0].input.CreateBucketConfiguration).toEqual({
        Bucket: { Type: 'Directory', DataRedundancy: 'SingleLocalZone' },
        Location: { Name: 'usw2-lax1-az1', Type: 'LocalZone' },
      });
    });

    it('sends Location.Type AvailabilityZone when DataRedundancy is absent (#5317)', async () => {
      mockSend.mockResolvedValueOnce({ Account: '123456789012' }).mockResolvedValueOnce({});

      await provider.create('DirectoryBucket', 'AWS::S3Express::DirectoryBucket', {
        BucketName: 'my-bucket--use1-az4--x-s3',
        LocationName: 'us-east-1c--x-s3',
      });

      expect(mockSend.mock.calls[1][0].input.CreateBucketConfiguration.Location.Type).toBe(
        'AvailabilityZone'
      );
    });

    it('should auto-generate bucket name when BucketName is not provided', async () => {
      mockSend
        .mockResolvedValueOnce({ Account: '123456789012' }) // GetCallerIdentityCommand (resolved before CreateBucket, #4583)
        .mockResolvedValueOnce({}); // CreateBucketCommand

      const result = await provider.create('DirectoryBucket', 'AWS::S3Express::DirectoryBucket', {
        DataRedundancy: 'SingleAvailabilityZone',
        LocationName: 'us-east-1c--x-s3',
      });

      expect(result.physicalId).toContain('--use1-az4--x-s3');
    });
  });

  describe('delete', () => {
    it('should delete an empty directory bucket without listing objects (no opt-in)', async () => {
      // Data guard (issue #1344): without an opt-in the proactive empty is
      // skipped entirely — DeleteBucket is the only call.
      mockSend.mockResolvedValueOnce({}); // DeleteBucketCommand

      await provider.delete(
        'DirectoryBucket',
        'my-bucket--use1-az4--x-s3',
        'AWS::S3Express::DirectoryBucket'
      );

      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(mockSend.mock.calls[0][0]).toBeInstanceOf(DeleteBucketCommand);
      expect(mockSend.mock.calls[0][0].input).toEqual({
        Bucket: 'my-bucket--use1-az4--x-s3',
      });
    });

    it('refuses to delete a non-empty bucket without an opt-in (CFn parity, issue #1344)', async () => {
      const notEmpty = new Error('The bucket you tried to delete is not empty');
      notEmpty.name = 'BucketNotEmpty';
      mockSend.mockRejectedValue(notEmpty); // the single DeleteBucketCommand attempt fails

      await expect(
        provider.delete(
          'DirectoryBucket',
          'my-bucket--use1-az4--x-s3',
          'AWS::S3Express::DirectoryBucket'
        )
      ).rejects.toThrow(/not empty.*aws s3 rm/s);

      // The guard must fire WITHOUT touching the data.
      const names = mockSend.mock.calls.map((c) => c[0].constructor.name);
      expect(names).not.toContain('ListObjectsV2Command');
      expect(names).not.toContain('DeleteObjectsCommand');
    });

    // go-to-k/cdkd#2007: the refusal names the bucket and offers a pasteable
    // command for it; a secret-derived name must reach neither.
    it.each([
      ['embeds the secret', 'acct-s3cr3tvalue--use1-az4--x-s3', 's3cr3tvalue'],
      ['IS the secret, below the substring floor', 'abc', 'abc'],
    ])(
      'masks a secret-derived bucket name the name %s, printing no command for it',
      async (_label, bucketName, secret) => {
        const notEmpty = new Error('The bucket you tried to delete is not empty');
        notEmpty.name = 'BucketNotEmpty';
        mockSend.mockRejectedValue(notEmpty);
        const maskSecrets = (text: string): string =>
          text === secret ? '***' : text.split(secret).join('***');

        const error = await provider
          .delete('DirectoryBucket', bucketName, 'AWS::S3Express::DirectoryBucket', undefined, {
            maskSecrets,
          })
          .then(
            () => undefined,
            (e: unknown) => e as Error
          );

        expect(error).toBeInstanceOf(Error);
        expect(error!.message).toContain('is not empty');
        expect(error!.message).toContain('derived from a secret');
        expect(error!.message).not.toContain(secret);
        expect(error!.message).not.toContain('aws s3 rm');
      }
    );

    // go-to-k/cdkd#2007: the opted-in auto-empty and every debug line name the
    // bucket too. A name that IS a short secret is caught only by the masker's
    // whole-value arm, i.e. only where the provider masks the bare name.
    it('masks a short secret bucket name on every line of an opted-in auto-empty delete', async () => {
      const notEmpty = new Error('The bucket you tried to delete is not empty');
      notEmpty.name = 'BucketNotEmpty';
      mockSend
        .mockRejectedValueOnce(notEmpty)
        .mockResolvedValueOnce({ Contents: [{ Key: 'k' }], IsTruncated: false })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});
      const maskSecrets = (text: string): string => (text === 'q7z' ? '***' : text);

      await provider.delete('DirectoryBucket', 'q7z', 'AWS::S3Express::DirectoryBucket', undefined, {
        forceDataDelete: true,
        maskSecrets,
      });

      const lines = [...logSpies.debug.mock.calls, ...logSpies.info.mock.calls].map((c) =>
        String(c[0])
      );
      expect(lines.some((l) => l.includes('not empty') && l.includes('***'))).toBe(true);
      expect(lines.some((l) => l.startsWith('Deleting S3 Express Directory Bucket'))).toBe(true);
      expect(lines.join('\n')).not.toContain('q7z');
    });

    it('masks a short secret bucket name on the already-gone line', async () => {
      const gone = new Error('The specified bucket does not exist');
      gone.name = 'NoSuchBucket';
      mockSend.mockRejectedValueOnce(gone);
      await provider.delete('DirectoryBucket', 'q7z', 'AWS::S3Express::DirectoryBucket', undefined, {
        maskSecrets: (text: string): string => (text === 'q7z' ? '***' : text),
      });
      const lines = logSpies.debug.mock.calls.map((c) => String(c[0]));
      expect(lines.some((l) => l.includes('does not exist'))).toBe(true);
      expect(lines.join('\n')).not.toContain('q7z');
    });

    it('keeps naming a bucket the caller masker leaves unchanged', async () => {
      const notEmpty = new Error('The bucket you tried to delete is not empty');
      notEmpty.name = 'BucketNotEmpty';
      mockSend.mockRejectedValue(notEmpty);

      await expect(
        provider.delete(
          'DirectoryBucket',
          'my-bucket--use1-az4--x-s3',
          'AWS::S3Express::DirectoryBucket',
          undefined,
          { maskSecrets: (text) => text.split('unrelated-secret').join('***') }
        )
      ).rejects.toThrow(/my-bucket--use1-az4--x-s3.*aws s3 rm s3:\/\/my-bucket--use1-az4--x-s3/s);
    });

    it('empties bucket with objects before deleting when forceDataDelete is set', async () => {
      // The ported empty-retry loop (#609): the first DeleteBucket attempt
      // surfaces not-empty, then the opt-in empties and retries.
      const notEmpty = new Error('The bucket you tried to delete is not empty');
      notEmpty.name = 'BucketNotEmpty';
      mockSend
        .mockRejectedValueOnce(notEmpty) // DeleteBucketCommand (attempt 1)
        .mockResolvedValueOnce({
          Contents: [{ Key: 'file1.txt' }, { Key: 'file2.txt' }],
          IsTruncated: false,
        }) // ListObjectsV2
        .mockResolvedValueOnce({}) // DeleteObjectsCommand
        .mockResolvedValueOnce({}); // DeleteBucketCommand (attempt 2)

      await provider.delete(
        'DirectoryBucket',
        'my-bucket--use1-az4--x-s3',
        'AWS::S3Express::DirectoryBucket',
        undefined,
        { forceDataDelete: true }
      );

      expect(mockSend).toHaveBeenCalledTimes(4);
      expect(mockSend.mock.calls[0][0]).toBeInstanceOf(DeleteBucketCommand);
      expect(mockSend.mock.calls[1][0]).toBeInstanceOf(ListObjectsV2Command);
      expect(mockSend.mock.calls[2][0]).toBeInstanceOf(DeleteObjectsCommand);
      expect(mockSend.mock.calls[2][0].input).toEqual({
        Bucket: 'my-bucket--use1-az4--x-s3',
        Delete: {
          Objects: [{ Key: 'file1.txt' }, { Key: 'file2.txt' }],
          Quiet: true,
        },
      });
      expect(mockSend.mock.calls[3][0]).toBeInstanceOf(DeleteBucketCommand);
    });

    it('re-empties and retries when a write races the opted-in auto-empty (bounded)', async () => {
      // An object written between the empty pass and the delete makes AWS
      // reject the retry as not-empty again; the loop re-empties (attempt 2)
      // and the third delete succeeds — the standard-bucket race loop, ported
      // per issue #609.
      const notEmpty = new Error('The bucket you tried to delete is not empty');
      notEmpty.name = 'BucketNotEmpty';
      mockSend
        .mockRejectedValueOnce(notEmpty) // DeleteBucket (attempt 1)
        .mockResolvedValueOnce({ Contents: [{ Key: 'a.txt' }], IsTruncated: false }) // List
        .mockResolvedValueOnce({}) // DeleteObjects
        .mockRejectedValueOnce(notEmpty) // DeleteBucket (attempt 2) — lost the race
        .mockResolvedValueOnce({ Contents: [{ Key: 'raced.txt' }], IsTruncated: false }) // List
        .mockResolvedValueOnce({}) // DeleteObjects
        .mockResolvedValueOnce({}); // DeleteBucket (attempt 3)

      await provider.delete(
        'DirectoryBucket',
        'my-bucket--use1-az4--x-s3',
        'AWS::S3Express::DirectoryBucket',
        undefined,
        { forceDataDelete: true }
      );

      const names = mockSend.mock.calls.map((c) => c[0].constructor.name);
      expect(names).toEqual([
        'DeleteBucketCommand',
        'ListObjectsV2Command',
        'DeleteObjectsCommand',
        'DeleteBucketCommand',
        'ListObjectsV2Command',
        'DeleteObjectsCommand',
        'DeleteBucketCommand',
      ]);
    });

    it('ignores an auto-delete tag whose value is not truthy', async () => {
      const notEmpty = new Error('The bucket you tried to delete is not empty');
      notEmpty.name = 'BucketNotEmpty';
      mockSend.mockRejectedValue(notEmpty);

      await expect(
        provider.delete(
          'DirectoryBucket',
          'my-bucket--use1-az4--x-s3',
          'AWS::S3Express::DirectoryBucket',
          { Tags: [{ Key: 'aws-cdk:auto-delete-objects', Value: 'false' }] },
          undefined
        )
      ).rejects.toThrow(/not empty/);

      const names = mockSend.mock.calls.map((c) => c[0].constructor.name);
      expect(names).not.toContain('ListObjectsV2Command');
      expect(names).not.toContain('DeleteObjectsCommand');
    });

    it('empties bucket before deleting when the aws-cdk:auto-delete-objects tag is present', async () => {
      const notEmpty = new Error('The bucket you tried to delete is not empty');
      notEmpty.name = 'BucketNotEmpty';
      mockSend
        .mockRejectedValueOnce(notEmpty) // DeleteBucketCommand (attempt 1)
        .mockResolvedValueOnce({ Contents: [{ Key: 'f.txt' }], IsTruncated: false }) // ListObjectsV2
        .mockResolvedValueOnce({}) // DeleteObjectsCommand
        .mockResolvedValueOnce({}); // DeleteBucketCommand (attempt 2)

      await provider.delete(
        'DirectoryBucket',
        'my-bucket--use1-az4--x-s3',
        'AWS::S3Express::DirectoryBucket',
        { Tags: [{ Key: 'aws-cdk:auto-delete-objects', Value: 'true' }] },
        undefined
      );

      expect(mockSend.mock.calls[0][0]).toBeInstanceOf(DeleteBucketCommand);
      expect(mockSend.mock.calls[1][0]).toBeInstanceOf(ListObjectsV2Command);
      expect(mockSend.mock.calls[2][0]).toBeInstanceOf(DeleteObjectsCommand);
      expect(mockSend.mock.calls[3][0]).toBeInstanceOf(DeleteBucketCommand);
    });

    it('takes the post-loop final delete after exhausting the in-loop attempts', async () => {
      // 3 in-loop delete attempts each lose the race and re-empty; the
      // post-loop final DeleteBucket succeeds (10 calls total).
      const notEmpty = new Error('The bucket you tried to delete is not empty');
      notEmpty.name = 'BucketNotEmpty';
      const emptyCycle = [
        { Contents: [{ Key: 'raced.txt' }], IsTruncated: false }, // ListObjectsV2
        {}, // DeleteObjects
      ];
      mockSend
        .mockRejectedValueOnce(notEmpty) // DeleteBucket (attempt 1)
        .mockResolvedValueOnce(emptyCycle[0])
        .mockResolvedValueOnce(emptyCycle[1])
        .mockRejectedValueOnce(notEmpty) // DeleteBucket (attempt 2)
        .mockResolvedValueOnce(emptyCycle[0])
        .mockResolvedValueOnce(emptyCycle[1])
        .mockRejectedValueOnce(notEmpty) // DeleteBucket (attempt 3)
        .mockResolvedValueOnce(emptyCycle[0])
        .mockResolvedValueOnce(emptyCycle[1])
        .mockResolvedValueOnce({}); // DeleteBucket (post-loop final attempt)

      await provider.delete(
        'DirectoryBucket',
        'my-bucket--use1-az4--x-s3',
        'AWS::S3Express::DirectoryBucket',
        undefined,
        { forceDataDelete: true }
      );

      const names = mockSend.mock.calls.map((c) => c[0].constructor.name);
      expect(names.filter((n) => n === 'DeleteBucketCommand')).toHaveLength(4);
      expect(names[names.length - 1]).toBe('DeleteBucketCommand');
    });

    it('surfaces the raw not-empty error (no guard remediation text) when even the final attempt fails', async () => {
      const notEmpty = new Error('The bucket you tried to delete is not empty');
      notEmpty.name = 'BucketNotEmpty';
      mockSend.mockImplementation((cmd) => {
        if (cmd.constructor.name === 'DeleteBucketCommand') return Promise.reject(notEmpty);
        if (cmd.constructor.name === 'ListObjectsV2Command') {
          return Promise.resolve({ Contents: [{ Key: 'r.txt' }], IsTruncated: false });
        }
        return Promise.resolve({});
      });

      const p = provider.delete(
        'DirectoryBucket',
        'my-bucket--use1-az4--x-s3',
        'AWS::S3Express::DirectoryBucket',
        undefined,
        { forceDataDelete: true }
      );
      await expect(p).rejects.toThrow(/not empty/);
      // The opted-in exhaustion is NOT the CFn-parity guard: no manual-empty
      // remediation text.
      await expect(p).rejects.not.toThrow(/Matching CloudFormation/);
      // ...and it is AWS's own answer, not a cdkd verdict: left unmarked.
      expect(isMarkedNonRetryable(await p.catch((e: unknown) => e))).toBe(false);
    });

    /**
     * Issue [#3270](https://github.com/go-to-k/cdkd/issues/3270): the refusal
     * used to paste the STATE-borne name BARE into
     * `aws s3 rm s3://<name> --recursive`. Both suppressing gates of the shared
     * renderer are pinned, plus the clean control — a fence satisfied by
     * "always suppress" would prove only half the rule:
     *
     *  - printable-ASCII shell metacharacters survive sanitizing, but a
     *    shell-active character in the assembled `s3://<name>` argument
     *    SUPPRESSES the whole command (go-to-k/cdkd#3950, `PASTE_ARG_UNSAFE`);
     *  - a control byte, a newline and a non-ASCII character CHANGE under
     *    sanitizing, so the whole command is SUPPRESSED (naming the sanitized
     *    value would empty a different bucket), and so is a name carrying `/`,
     *    which would re-target `s3://a/b` at bucket `a`.
     */
    describe('not-empty refusal renders the state-borne name safely (issue #3270)', () => {
      const refusalFor = async (bucketName: string): Promise<string> => {
        const notEmpty = new Error('The bucket you tried to delete is not empty');
        notEmpty.name = 'BucketNotEmpty';
        mockSend.mockRejectedValueOnce(notEmpty); // the single DeleteBucketCommand attempt
        const error = await provider
          .delete('DirectoryBucket', bucketName, 'AWS::S3Express::DirectoryBucket')
          .then(
            () => undefined,
            (e: unknown) => e
          );
        expect(error).toBeInstanceOf(Error);
        // A deterministic refusal: the mark (read through the wrapper's cause
        // chain) is what keeps the "already deleted" substring classifiers off
        // a message that carries the user-chosen logical id.
        expect(isMarkedNonRetryable(error)).toBe(true);
        // The guard fires on the FIRST not-empty answer, without touching data.
        expect(mockSend).toHaveBeenCalledTimes(1);
        return (error as Error).message;
      };

      it('renders a CLEAN name bare, byte-identical to the pre-fix message', async () => {
        expect(await refusalFor('my-bucket--use1-az4--x-s3')).toBe(
          'Failed to delete S3 Express Directory Bucket DirectoryBucket: ' +
            'bucket my-bucket--use1-az4--x-s3 is not empty. Matching CloudFormation, cdkd does ' +
            'not delete a non-empty directory bucket without an explicit opt-in. Delete all ' +
            'objects first (e.g. aws s3 rm s3://my-bucket--use1-az4--x-s3 --recursive) and ' +
            'destroy again.'
        );
      });

      it.each([
        ['a semicolon', 'x;rm -rf ~'],
        ['a backtick', 'x`id`'],
        ['a command substitution', 'x$(id)'],
        ['a space', 'x --include y'],
        ['a single quote', `x';id;'`],
      ])(
        'withholds the whole command for a name carrying %s (a shell-active character)',
        async (_label, name) => {
          const message = await refusalFor(name);
          expect(message).not.toContain('aws s3 rm');
          expect(message).not.toContain('s3://');
          expect(message).toContain('Delete all objects first, via the console');
          expect(message).toContain('cannot be reproduced safely on a command line');
        }
      );

      it.each([
        ['a control byte (ESC)', 'x\u001b[2Jy'],
        ['a newline', 'x\nrm -rf ~'],
        ['a carriage return', 'x\rrm -rf ~'],
        ['a non-ASCII character', 'bücket'],
        ['a C1 control byte', 'x\u009by'],
        ['a slash, which would re-target s3://a/b at bucket a', 'a/b'],
        ['surrounding whitespace, which sanitizing trims', ' x '],
        // The `s3://` prefix shields a LEADING space from the shared renderer's trim.
        ['leading whitespace only', ' x'],
      ])('SUPPRESSES the whole command for a name carrying %s', async (_label, name) => {
        const message = await refusalFor(name);
        expect(message).not.toContain('aws s3 rm');
        expect(message).not.toContain('s3://');
        expect(message).toContain('cannot be reproduced safely on a command line');
        // Still the CFn-parity guard, still classified by the same substring.
        expect(message).toContain('is not empty. Matching CloudFormation');
        // Persisted to `deployments/*.jsonl`: nothing outside printable ASCII
        // may survive ANYWHERE in the message, prose included.
        expect(message).toMatch(/^[ -~]*$/);
      });

      it('suppresses the command for an EMPTY name rather than pasting a bare s3://', async () => {
        const message = await refusalFor('');
        expect(message).not.toContain('s3://');
        expect(message).toContain('bucket <unrenderable> is not empty');
      });

      it('suppresses the command for a name that sanitizes to NOTHING', async () => {
        const message = await refusalFor('\n');
        expect(message).not.toContain('s3://');
        expect(message).toContain('bucket <unrenderable> is not empty');
        expect(message).toMatch(/^[ -~]*$/);
      });

      it('shows a shell-active name with a visible boundary in the prose', async () => {
        expect(await refusalFor('x;rm -rf ~')).toContain('bucket "x;rm -rf ~" is not empty.');
      });
    });

    it('should handle bucket not found (idempotent)', async () => {
      const error = new Error('NoSuchBucket');
      error.name = 'NoSuchBucket';
      mockSend.mockRejectedValueOnce(error);

      await expect(
        provider.delete(
          'DirectoryBucket',
          'my-bucket--use1-az4--x-s3',
          'AWS::S3Express::DirectoryBucket'
        )
      ).resolves.not.toThrow();

      expect(mockSend).toHaveBeenCalledTimes(1);
    });
  });

  describe('update', () => {
    it('should be a no-op and return existing physicalId', async () => {
      const result = await provider.update(
        'DirectoryBucket',
        'my-bucket--use1-az4--x-s3',
        'AWS::S3Express::DirectoryBucket',
        { BucketName: 'my-bucket--use1-az4--x-s3' },
        { BucketName: 'my-bucket--use1-az4--x-s3' }
      );

      expect(result).toEqual({
        physicalId: 'my-bucket--use1-az4--x-s3',
        wasReplaced: false,
      });
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('import', () => {
    function makeInput(overrides: Record<string, unknown> = {}) {
      return {
        logicalId: 'DirectoryBucket',
        resourceType: 'AWS::S3Express::DirectoryBucket',
        stackName: 'MyStack',
        region: 'us-east-1',
        properties: {} as Record<string, unknown>,
        ...overrides,
      };
    }

    it('verifies explicit BucketName property via HeadBucket', async () => {
      mockSend.mockResolvedValueOnce({}).mockResolvedValueOnce({ Account: '123456789012' });
      const result = await provider.import!(
        makeInput({ properties: { BucketName: 'my-bucket--use1-az4--x-s3' } })
      );
      expect(result).toEqual({
        physicalId: 'my-bucket--use1-az4--x-s3',
        attributes: { Arn: expect.stringMatching(/:bucket\/my-bucket--use1-az4--x-s3$/) },
      });
      expect(mockSend.mock.calls[0][0]).toBeInstanceOf(HeadBucketCommand);
    });

    it('takes the ARN HeadBucket reports without asking for the account', async () => {
      const arn = 'arn:aws:s3express:us-east-1:123456789012:bucket/my-bucket--use1-az4--x-s3';
      mockSend.mockResolvedValueOnce({ BucketArn: arn });
      const result = await provider.import!(
        makeInput({ knownPhysicalId: 'my-bucket--use1-az4--x-s3' })
      );
      expect(result?.attributes).toEqual({ Arn: arn });
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('returns null when explicit name does not exist', async () => {
      const err = new Error('NotFound') as Error & { name: string };
      err.name = 'NotFound';
      mockSend.mockRejectedValueOnce(err);
      const result = await provider.import!(makeInput({ knownPhysicalId: 'missing--az--x-s3' }));
      expect(result).toBeNull();
    });

    // Issue #1134: the aws:cdk:path tag walk is removed. AWS rejects
    // aws:-prefixed tag writes, so that tag never exists on a real resource and
    // the walk could not match. Without an explicit id/name, import() returns
    // null with no AWS call.
    it('returns null without any AWS call when no explicit id is given', async () => {
      const result = await provider.import!(makeInput());
      expect(result).toBeNull();
      expect(mockSend).not.toHaveBeenCalled();
    });
  });
  // Issue #1815: `buildBucketArn` hardcoded `arn:aws:`. That value is both
  // recorded into state as the bucket's `Arn` attribute AND handed to S3
  // Control as the `ResourceArn` of a tag mutation, so outside the commercial
  // partition it names no bucket at all.
  describe('ARN partition derivation (issue #1815)', () => {
    async function createInRegion(region: string, azId: string): Promise<unknown> {
      clientRegion.value = region;
      mockEc2Send.mockResolvedValue({
        AvailabilityZones: [{ ZoneId: azId, ZoneName: `${region}c` }],
      });
      mockSend
        .mockResolvedValueOnce({ Account: '123456789012' }) // GetCallerIdentityCommand (resolved before CreateBucket, #4583)
        .mockResolvedValueOnce({}); // CreateBucketCommand

      const result = await provider.create('DirectoryBucket', 'AWS::S3Express::DirectoryBucket', {
        BucketName: `my-bucket--${azId}--x-s3`,
        DataRedundancy: 'SingleAvailabilityZone',
        LocationName: `${region}c--x-s3`,
      });
      return (result.attributes as Record<string, unknown>)['Arn'];
    }

    it('uses the aws-cn partition for a cn- region', async () => {
      expect(await createInRegion('cn-north-1', 'cnn1-az1')).toBe(
        'arn:aws-cn:s3express:cn-north-1:123456789012:bucket/my-bucket--cnn1-az1--x-s3'
      );
    });

    it('uses the aws-us-gov partition for a us-gov- region', async () => {
      expect(await createInRegion('us-gov-west-1', 'usgw1-az1')).toBe(
        'arn:aws-us-gov:s3express:us-gov-west-1:123456789012:bucket/my-bucket--usgw1-az1--x-s3'
      );
    });

    // The safety half of the pair: without a non-commercial account to test
    // against, "commercial output is unchanged byte for byte" is what makes
    // the change provably non-breaking.
    it('leaves a commercial region byte-identical to the pre-fix output', async () => {
      expect(await createInRegion('ap-northeast-1', 'apne1-az1')).toBe(
        'arn:aws:s3express:ap-northeast-1:123456789012:bucket/my-bucket--apne1-az1--x-s3'
      );
    });
  });
});
