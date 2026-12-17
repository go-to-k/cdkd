import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  HeadBucketCommand,
  GetBucketVersioningCommand,
  GetBucketEncryptionCommand,
  GetBucketOwnershipControlsCommand,
  GetPublicAccessBlockCommand,
  GetBucketTaggingCommand,
  GetBucketReplicationCommand,
  GetObjectLockConfigurationCommand,
  GetBucketLocationCommand,
  NoSuchBucket,
} from '@aws-sdk/client-s3';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    s3: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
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

import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { getLogger } from '../../../src/utils/logger.js';

const providerDebug = () => vi.mocked(getLogger().child('S3BucketProvider').debug);

/**
 * Convenience: build a "feature not configured" error matching the AWS error
 * shape that the SDK throws for the various GetBucket* calls. The provider
 * keys off `error.name`, so name-only objects are sufficient.
 */
function notConfigured(name: string): Error {
  const err = new Error(`${name}: not configured`);
  err.name = name;
  return err;
}

describe('S3BucketProvider.readCurrentState', () => {
  let provider: S3BucketProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new S3BucketProvider();
    mockSend.mockResolvedValue({});
  });

  it('returns CFn-shaped configuration when every feature is configured', async () => {
    // HeadBucket
    mockSend.mockResolvedValueOnce({});
    // GetBucketVersioning
    mockSend.mockResolvedValueOnce({ Status: 'Enabled' });
    // GetBucketEncryption
    mockSend.mockResolvedValueOnce({
      ServerSideEncryptionConfiguration: {
        Rules: [
          {
            ApplyServerSideEncryptionByDefault: {
              SSEAlgorithm: 'aws:kms',
              KMSMasterKeyID: 'arn:aws:kms:us-east-1:123:key/abc',
            },
            BucketKeyEnabled: true,
          },
        ],
      },
    });
    // GetBucketOwnershipControls
    mockSend.mockResolvedValueOnce({
      OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
    });
    // GetPublicAccessBlock
    mockSend.mockResolvedValueOnce({
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
    // GetBucketTagging
    mockSend.mockResolvedValueOnce({
      TagSet: [
        { Key: 'Project', Value: 'demo' },
        { Key: 'aws:cdk:path', Value: 'MyStack/MyBucket/Resource' },
      ],
    });

    const result = (await provider.readCurrentState('my-bucket', 'Logical', 'AWS::S3::Bucket')) as Record<string, unknown> | undefined;

    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(HeadBucketCommand);
    expect(mockSend.mock.calls[1]?.[0]).toBeInstanceOf(GetBucketVersioningCommand);
    expect(mockSend.mock.calls[2]?.[0]).toBeInstanceOf(GetBucketEncryptionCommand);
    // issue #1466 inserted the ownership-controls read here, shifting PAB/Tags.
    expect(mockSend.mock.calls[3]?.[0]).toBeInstanceOf(GetBucketOwnershipControlsCommand);
    expect(mockSend.mock.calls[4]?.[0]).toBeInstanceOf(GetPublicAccessBlockCommand);
    expect(mockSend.mock.calls[5]?.[0]).toBeInstanceOf(GetBucketTaggingCommand);

    expect(result).toMatchObject({
      BucketName: 'my-bucket',
      VersioningConfiguration: { Status: 'Enabled' },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          {
            ServerSideEncryptionByDefault: {
              SSEAlgorithm: 'aws:kms',
              KMSMasterKeyID: 'arn:aws:kms:us-east-1:123:key/abc',
            },
            BucketKeyEnabled: true,
          },
        ],
      },
      OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      Tags: [{ Key: 'Project', Value: 'demo' }],
    });
  });

  it('returns RESOURCE_NOT_FOUND when the bucket does not exist (go-to-k/cdkd#4283)', async () => {
    mockSend.mockRejectedValueOnce(new NoSuchBucket({ message: 'gone', $metadata: {} }));

    const result = await provider.readCurrentState('missing', 'Logical', 'AWS::S3::Bucket');

    expect(result).toBe(RESOURCE_NOT_FOUND);
  });

  it("returns RESOURCE_NOT_FOUND on HeadBucket's bodiless 404 (NotFound)", async () => {
    mockSend.mockRejectedValueOnce(
      Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } })
    );

    const result = await provider.readCurrentState('missing', 'Logical', 'AWS::S3::Bucket');

    expect(result).toBe(RESOURCE_NOT_FOUND);
  });

  it('returns RESOURCE_NOT_FOUND on a bare HTTP 404 whose error name the SDK could not map', async () => {
    mockSend.mockRejectedValueOnce(
      Object.assign(new Error('Unknown'), { name: 'Unknown', $metadata: { httpStatusCode: 404 } })
    );

    const result = await provider.readCurrentState('missing', 'Logical', 'AWS::S3::Bucket');

    expect(result).toBe(RESOURCE_NOT_FOUND);
  });

  describe('right after cdkd own write (go-to-k/cdkd#4969)', () => {
    const notFound = () =>
      Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });

    /**
     * HEADs answer from `heads` in order (then 200); `GetBucketLocation`
     * answers from `locations` in order (then 200). Every other call: `{}`.
     */
    const scripted = (heads: unknown[], locations: unknown[]) =>
      mockSend.mockImplementation((command: unknown) => {
        const queue =
          command instanceof HeadBucketCommand
            ? heads
            : command instanceof GetBucketLocationCommand
              ? locations
              : [];
        const next = queue.shift();
        return next === undefined ? Promise.resolve({}) : Promise.reject(next);
      });
    const sent = (ctor: new (...args: never[]) => unknown) =>
      mockSend.mock.calls.filter(([c]) => c instanceof ctor);
    const noSuchBucket = () =>
      Object.assign(new Error('NoSuchBucket'), {
        name: 'NoSuchBucket',
        $metadata: { httpStatusCode: 404 },
      });

    it('retries a lagging HeadBucket 404 and returns the readback', async () => {
      vi.useFakeTimers();
      try {
        scripted([notFound(), notFound()], [noSuchBucket(), noSuchBucket()]);

        const pending = provider.readCurrentState('b', 'Logical', 'AWS::S3::Bucket', {}, {
          afterOwnWrite: true,
        });
        await vi.runAllTimersAsync();
        const result = await pending;

        expect(result).not.toBe(RESOURCE_NOT_FOUND);
        expect(result).toMatchObject({ BucketName: 'b' });
        expect(sent(HeadBucketCommand)).toHaveLength(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it('still reports RESOURCE_NOT_FOUND once every attempt answers 404', async () => {
      vi.useFakeTimers();
      try {
        scripted(
          Array.from({ length: 5 }, notFound),
          Array.from({ length: 5 }, noSuchBucket)
        );

        const pending = provider.readCurrentState('b', 'Logical', 'AWS::S3::Bucket', {}, {
          afterOwnWrite: true,
        });
        await vi.runAllTimersAsync();

        expect(await pending).toBe(RESOURCE_NOT_FOUND);
        expect(sent(HeadBucketCommand)).toHaveLength(5);
        expect(providerDebug()).toHaveBeenCalledWith(
          expect.stringContaining('HeadBucket still answered 404 after 5 attempts')
        );
      } finally {
        vi.useRealTimers();
      }
    });

    // go-to-k/cdkd#8569: the pre-flight's 404 leaves the client's kept-alive
    // connection answering HEAD with 404 for the whole window while a GET
    // answers for the bucket (measured in us-east-1).
    it('takes the readback when HEAD keeps answering 404 but GetBucketLocation answers', async () => {
      vi.useFakeTimers();
      try {
        scripted(Array.from({ length: 5 }, notFound), []);

        const pending = provider.readCurrentState('b', 'Logical', 'AWS::S3::Bucket', {}, {
          afterOwnWrite: true,
        });
        await vi.runAllTimersAsync();
        const result = await pending;

        expect(result).not.toBe(RESOURCE_NOT_FOUND);
        expect(result).toMatchObject({ BucketName: 'b' });
        // No wait: the first GET settles it.
        expect(sent(HeadBucketCommand)).toHaveLength(1);
        expect(sent(GetBucketLocationCommand)).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the HEAD retry when GetBucketLocation is denied', async () => {
      vi.useFakeTimers();
      try {
        const denied = () => Object.assign(new Error('AccessDenied'), { name: 'AccessDenied' });
        scripted([notFound(), notFound()], [denied(), denied()]);

        const pending = provider.readCurrentState('b', 'Logical', 'AWS::S3::Bucket', {}, {
          afterOwnWrite: true,
        });
        await vi.runAllTimersAsync();

        expect(await pending).toMatchObject({ BucketName: 'b' });
        expect(sent(HeadBucketCommand)).toHaveLength(3);
        // Each 404 HEAD asked the GET, and its denial is named (by error name).
        expect(sent(GetBucketLocationCommand)).toHaveLength(2);
        expect(providerDebug()).toHaveBeenCalledWith(
          expect.stringContaining('GetBucketLocation could not confirm')
        );
        expect(providerDebug()).toHaveBeenCalledWith(expect.stringContaining('(AccessDenied)'));
      } finally {
        vi.useRealTimers();
      }
    });

    it('sends no GetBucketLocation when HEAD answers at once', async () => {
      scripted([], []);

      await provider.readCurrentState('b', 'Logical', 'AWS::S3::Bucket', {}, {
        afterOwnWrite: true,
      });

      expect(sent(GetBucketLocationCommand)).toHaveLength(0);
    });

    it('does not retry a 404 on a plain drift read', async () => {
      mockSend.mockRejectedValueOnce(notFound());

      const result = await provider.readCurrentState('b', 'Logical', 'AWS::S3::Bucket', {}, {});

      expect(result).toBe(RESOURCE_NOT_FOUND);
      const heads = mockSend.mock.calls.filter(([c]) => c instanceof HeadBucketCommand);
      expect(heads).toHaveLength(1);
      expect(
        mockSend.mock.calls.filter(([c]) => c instanceof GetBucketLocationCommand)
      ).toHaveLength(0);
      expect(providerDebug()).not.toHaveBeenCalledWith(
        expect.stringContaining('HeadBucket still answered 404')
      );
    });
  });

  it('rethrows a 403 HeadBucket rather than reporting the bucket gone', async () => {
    mockSend.mockRejectedValueOnce(
      Object.assign(new Error('Forbidden'), { name: 'Forbidden', $metadata: { httpStatusCode: 403 } })
    );

    await expect(
      provider.readCurrentState('b', 'Logical', 'AWS::S3::Bucket')
    ).rejects.toThrow('Forbidden');
  });

  it('emits placeholder per-feature keys when individual GetBucket* calls report "not configured"', async () => {
    // HeadBucket
    mockSend.mockResolvedValueOnce({});
    // GetBucketVersioning — bucket has never had versioning configured
    mockSend.mockResolvedValueOnce({});
    // GetBucketEncryption — feature absent
    mockSend.mockRejectedValueOnce(notConfigured('ServerSideEncryptionConfigurationNotFoundError'));
    // GetBucketOwnershipControls — feature absent
    mockSend.mockRejectedValueOnce(notConfigured('OwnershipControlsNotFoundError'));
    // GetPublicAccessBlock — feature absent
    mockSend.mockRejectedValueOnce(notConfigured('NoSuchPublicAccessBlockConfiguration'));
    // GetBucketTagging — no tags
    mockSend.mockRejectedValueOnce(notConfigured('NoSuchTagSet'));

    const result = (await provider.readCurrentState('my-bucket', 'Logical', 'AWS::S3::Bucket')) as Record<string, unknown> | undefined;

    expect(result).toMatchObject({
      BucketName: 'my-bucket',
      VersioningConfiguration: { Status: 'Suspended' },
      BucketEncryption: { ServerSideEncryptionConfiguration: [] },
      // issue #1466: ownership controls are read back so `cdkd drift` can see
      // them; an un-configured bucket emits the empty-Rules placeholder.
      OwnershipControls: { Rules: [] },
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: false,
        BlockPublicPolicy: false,
        IgnorePublicAcls: false,
        RestrictPublicBuckets: false,
      },
      Tags: [],
    });
  });

  // Structural regression test for the always-emit-placeholder convention
  // (docs/provider-rules.md#readcurrentstate-for-drift-detection). Ensures every user-controllable
  // top-level CFn key is present in the result even when AWS returns
  // the resource with all optional fields undefined / empty. A future
  // refactor that drops a placeholder for any of these keys must update
  // this test consciously — silent regression is structurally prevented.
  //
  // The `Tags` key MUST be in the minimum-response shape: a bucket with
  // no user tags must still expose `Tags: []` so a console-side tag ADD
  // on a previously untagged bucket is detectable as drift (the
  // comparator's top-level walk is state-keys-only — observed without a
  // `Tags` key would silently miss the change).
  it('emits placeholders for every user-controllable top-level key on AWS minimum response', async () => {
    // HeadBucket
    mockSend.mockResolvedValueOnce({});
    // GetBucketVersioning — never configured
    mockSend.mockResolvedValueOnce({});
    // GetBucketEncryption — feature absent
    mockSend.mockRejectedValueOnce(notConfigured('ServerSideEncryptionConfigurationNotFoundError'));
    // GetBucketOwnershipControls — feature absent
    mockSend.mockRejectedValueOnce(notConfigured('OwnershipControlsNotFoundError'));
    // GetPublicAccessBlock — feature absent
    mockSend.mockRejectedValueOnce(notConfigured('NoSuchPublicAccessBlockConfiguration'));
    // GetBucketTagging — no tag set
    mockSend.mockRejectedValueOnce(notConfigured('NoSuchTagSet'));

    const result = (await provider.readCurrentState('my-bucket', 'Logical', 'AWS::S3::Bucket')) as Record<string, unknown> | undefined;

    expect(Object.keys(result ?? {}).sort()).toEqual(
      [
        'AccelerateConfiguration',
        'AnalyticsConfigurations',
        'BucketEncryption',
        'BucketName',
        'CorsConfiguration',
        'IntelligentTieringConfigurations',
        'InventoryConfigurations',
        'LifecycleConfiguration',
        'LoggingConfiguration',
        'MetricsConfigurations',
        'NotificationConfiguration',
        'ObjectLockConfiguration',
        'OwnershipControls',
        'PublicAccessBlockConfiguration',
        'ReplicationConfiguration',
        'Tags',
        'VersioningConfiguration',
        'WebsiteConfiguration',
      ].sort()
    );
    expect(result?.VersioningConfiguration).toEqual({ Status: 'Suspended' });
    expect(result?.BucketEncryption).toEqual({ ServerSideEncryptionConfiguration: [] });
    expect(result?.PublicAccessBlockConfiguration).toEqual({
      BlockPublicAcls: false,
      BlockPublicPolicy: false,
      IgnorePublicAcls: false,
      RestrictPublicBuckets: false,
    });
    expect(result?.Tags).toEqual([]);
  });

  it('reads an And replication filter back into the CFn-canonical And shape', async () => {
    // Regression (bug-hunt 2026-06-29): the readback for a combined AWS replication
    // filter (`And { Prefix, Tags[] }`) previously collapsed to a top-level
    // `{ Prefix, TagFilter }` (not a valid CFn shape) and dropped every tag past
    // the first — which would surface as phantom drift against the template's
    // `Filter.And.TagFilters` and silently lose tags on round-trip. It must
    // round-trip to `{ And: { Prefix, TagFilters[] } }` (SDK `And.Tags` -> CFn
    // `And.TagFilters`), preserving all tags.
    mockSend.mockImplementation((cmd: unknown) => {
      if (cmd instanceof GetBucketReplicationCommand) {
        return Promise.resolve({
          ReplicationConfiguration: {
            Role: 'arn:aws:iam::1:role/repl',
            Rules: [
              {
                ID: 'r1',
                Status: 'Enabled',
                Priority: 1,
                Filter: {
                  And: {
                    Prefix: 'logs/',
                    Tags: [
                      { Key: 'replicate', Value: 'yes' },
                      { Key: 'tier', Value: 'gold' },
                    ],
                  },
                },
                DeleteMarkerReplication: { Status: 'Disabled' },
                Destination: { Bucket: 'arn:aws:s3:::dest-bucket' },
              },
            ],
          },
        });
      }
      // Every other GetBucket* / HeadBucket call: minimal "configured but empty".
      return Promise.resolve({});
    });

    const result = (await provider.readCurrentState('my-bucket', 'Logical', 'AWS::S3::Bucket')) as Record<string, unknown> | undefined;
    const repl = result?.ReplicationConfiguration as { Rules: any[] };
    expect(repl.Rules[0].Filter).toEqual({
      And: {
        Prefix: 'logs/',
        TagFilters: [
          { Key: 'replicate', Value: 'yes' },
          { Key: 'tier', Value: 'gold' },
        ],
      },
    });
  });

  it('reads DefaultEventHold back, and emits no key when AWS reports none', async () => {
    // `DefaultRetention.DefaultEventHold` arrived in the 2026-09-11 CFn schema
    // capture (PR #3002). The applier sends it, so the readback must report it
    // in the same CFn spelling -- a recorded key this read can never emit is
    // permanent phantom drift (`cdkd drift` reports it forever and `--revert`
    // re-issues the Put). The second half is the inverse: a bucket whose
    // retention carries no event hold must yield NO `DefaultEventHold` key,
    // or every plain Object Lock bucket gains a phantom empty block.
    let call = 0;
    mockSend.mockImplementation((cmd: unknown) => {
      if (cmd instanceof GetObjectLockConfigurationCommand) {
        call++;
        return Promise.resolve({
          ObjectLockConfiguration: {
            ObjectLockEnabled: 'Enabled',
            Rule: {
              DefaultRetention:
                call === 1
                  ? { Mode: 'GOVERNANCE', Days: 30, DefaultEventHold: { Days: 7 } }
                  : { Mode: 'GOVERNANCE', Days: 30 },
            },
          },
        });
      }
      return Promise.resolve({});
    });

    const withHold = (await provider.readCurrentState('my-bucket', 'Logical', 'AWS::S3::Bucket')) as Record<string, unknown> | undefined;
    expect(
      (withHold?.ObjectLockConfiguration as { Rule: { DefaultRetention: unknown } }).Rule
        .DefaultRetention
    ).toEqual({ Mode: 'GOVERNANCE', Days: 30, DefaultEventHold: { Days: 7 } });

    const withoutHold = (await provider.readCurrentState('my-bucket', 'Logical', 'AWS::S3::Bucket')) as Record<string, unknown> | undefined;
    expect(
      (withoutHold?.ObjectLockConfiguration as { Rule: { DefaultRetention: object } }).Rule
        .DefaultRetention
    ).not.toHaveProperty('DefaultEventHold');
  });

  it('reads a Years-valued DefaultEventHold back', async () => {
    // `Years` needs its OWN case: the applier sends both members, so a
    // readback that emits only `Days` leaves a `Years`-valued hold sent and
    // never read -- permanent phantom drift, with the whole unit suite AND
    // `audit:nested-key-coverage:check` green (measured: deleting the `Years`
    // readback line alone reddened nothing until this case existed). The
    // members are mutually exclusive in a real template, so a `Days`-only
    // fixture cannot exercise it.
    mockSend.mockImplementation((cmd: unknown) => {
      if (cmd instanceof GetObjectLockConfigurationCommand) {
        return Promise.resolve({
          ObjectLockConfiguration: {
            ObjectLockEnabled: 'Enabled',
            Rule: { DefaultRetention: { Mode: 'COMPLIANCE', Years: 2, DefaultEventHold: { Years: 1 } } },
          },
        });
      }
      return Promise.resolve({});
    });

    const result = (await provider.readCurrentState('my-bucket', 'Logical', 'AWS::S3::Bucket')) as Record<string, unknown> | undefined;
    expect(
      (result?.ObjectLockConfiguration as { Rule: { DefaultRetention: unknown } }).Rule
        .DefaultRetention
    ).toEqual({ Mode: 'COMPLIANCE', Years: 2, DefaultEventHold: { Years: 1 } });
  });

  it('reads standalone replication Prefix and Tag filters back into their CFn shapes', async () => {
    // The non-And readback arms: SDK `Tag` -> CFn `TagFilter`, and a standalone
    // `Prefix` passes through unchanged. Round-trips the write path's
    // `{ Prefix }` / `{ Tag }` outputs symmetrically.
    let call = 0;
    mockSend.mockImplementation((cmd: unknown) => {
      if (cmd instanceof GetBucketReplicationCommand) {
        call++;
        const filter =
          call === 1 ? { Prefix: 'logs/' } : { Tag: { Key: 'replicate', Value: 'yes' } };
        return Promise.resolve({
          ReplicationConfiguration: {
            Role: 'arn:aws:iam::1:role/repl',
            Rules: [
              {
                ID: 'r1',
                Status: 'Enabled',
                Priority: 1,
                Filter: filter,
                DeleteMarkerReplication: { Status: 'Disabled' },
                Destination: { Bucket: 'arn:aws:s3:::dest-bucket' },
              },
            ],
          },
        });
      }
      return Promise.resolve({});
    });

    const prefixResult = (await provider.readCurrentState('b', 'L', 'AWS::S3::Bucket')) as Record<string, unknown> | undefined;
    expect(
      (prefixResult?.ReplicationConfiguration as { Rules: any[] }).Rules[0].Filter
    ).toEqual({ Prefix: 'logs/' });

    const tagResult = (await provider.readCurrentState('b', 'L', 'AWS::S3::Bucket')) as Record<string, unknown> | undefined;
    expect((tagResult?.ReplicationConfiguration as { Rules: any[] }).Rules[0].Filter).toEqual({
      TagFilter: { Key: 'replicate', Value: 'yes' },
    });
  });
  it('readOwnershipControls rethrows a non-NotFound error (e.g. AccessDenied)', async () => {
    // Matches every sibling reader in this provider (readEncryption /
    // readTags both rethrow anything that is not their own "not configured"
    // signature). Pinned deliberately: this read ADDS a dependency on
    // s3:GetBucketOwnershipControls, so the failure mode on a missing
    // permission must be a loud error, not a silent wrong answer that would
    // report phantom drift on every bucket.
    //
    // Injected by COMMAND CLASS, not by call index: an index-keyed injection
    // silently retargets a DIFFERENT reader if the Promise.all order ever
    // changes, and since the siblings also rethrow the test would stay green
    // while testing nothing.
    mockSend.mockImplementation((cmd: unknown) => {
      if (cmd instanceof GetBucketOwnershipControlsCommand) {
        const err = new Error('AccessDenied: not authorized');
        err.name = 'AccessDenied';
        return Promise.reject(err);
      }
      return Promise.resolve({});
    });
    await expect(provider.readCurrentState('b', 'L', 'AWS::S3::Bucket')).rejects.toThrow(
      /AccessDenied/
    );
  });

  it('readOwnershipControls maps NotFound to the empty-Rules placeholder', async () => {
    // The other half of the contract the title above used to claim but never
    // asserted in the same test.
    mockSend.mockImplementation((cmd: unknown) => {
      if (cmd instanceof GetBucketOwnershipControlsCommand) {
        return Promise.reject(notConfigured('OwnershipControlsNotFoundError'));
      }
      return Promise.resolve({});
    });
    const result = (await provider.readCurrentState('b', 'L', 'AWS::S3::Bucket')) as Record<string, unknown> | undefined;
    expect(result?.OwnershipControls).toEqual({ Rules: [] });
  });
});
