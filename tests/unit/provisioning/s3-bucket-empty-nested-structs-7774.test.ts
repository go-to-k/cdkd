import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { PutBucketEncryptionCommand, PutBucketLoggingCommand } from '@aws-sdk/client-s3';

/**
 * Two `AWS::S3::Bucket` nested structs whose EMPTY spelling (`{}`) cdkd
 * mishandled, each measured against CloudFormation (go-to-k/cdkd#7683):
 *
 * - go-to-k/cdkd#7774: `LoggingConfiguration.TargetObjectKeyFormat
 *   .PartitionedPrefix: {}` was dropped, so the bucket fell back to the FLAT
 *   log key format. CloudFormation forwards it and S3 reads it as the
 *   `EventTime` default; cdkd now forwards it by presence, like `SimplePrefix`.
 * - go-to-k/cdkd#7775: `BlockedEncryptionTypes: {}` (and `EncryptionType: []`)
 *   is refused by CloudFormation and by `PutBucketEncryption` ("must contain
 *   at least one encryption type"). cdkd left the member out, S3 kept the live
 *   block, and the deploy reported success. A template now refuses it before
 *   any AWS call; a state replay warns and leaves it out.
 */

const { mockSend, childLogger } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  childLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => childLogger),
  },
}));

// CreateBucket goes through its own S3Client (issue #4639); forward it to the
// shared double below, so every S3 call this file could reach is counted.
vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3')>()),
  ...(await import('./s3-create-client-forward.js')).forwardedS3Client(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    s3: { send: mockSend, config: { region: () => Promise.resolve('eu-west-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    child: () => childLogger,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';

const RESOURCE_TYPE = 'AWS::S3::Bucket';
const BUCKET = 'bucket-7774';

let provider: S3BucketProvider;

beforeEach(() => {
  vi.clearAllMocks();
  childLogger.child.mockReturnValue(childLogger);
  // update()'s region guard reads the bucket's location: keep it in the
  // stack's region.
  mockSend.mockImplementation((cmd: { constructor: { name: string } }) =>
    Promise.resolve(
      cmd.constructor.name === 'GetBucketLocationCommand' ? { LocationConstraint: 'eu-west-1' } : {}
    )
  );
  provider = new S3BucketProvider();
});

const sentOf = <T>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  commandType: new (...args: any[]) => T
): T[] => mockSend.mock.calls.map((c) => c[0]).filter((c): c is T => c instanceof commandType);

const sentNames = (): string[] =>
  mockSend.mock.calls.map(([c]) => (c as { constructor: { name: string } }).constructor.name);

describe('LoggingConfiguration PartitionedPrefix: {} is forwarded (go-to-k/cdkd#7774)', () => {
  const logging = {
    DestinationBucketName: 'logs-bucket',
    TargetObjectKeyFormat: { PartitionedPrefix: {} },
  };

  it('update sends the empty PartitionedPrefix instead of the flat default', async () => {
    await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      { BucketName: BUCKET, LoggingConfiguration: structuredClone(logging) },
      {
        BucketName: BUCKET,
        LoggingConfiguration: {
          DestinationBucketName: 'logs-bucket',
          TargetObjectKeyFormat: { PartitionedPrefix: { PartitionDateSource: 'DeliveryTime' } },
        },
      }
    );
    const [put] = sentOf(PutBucketLoggingCommand);
    expect(put!.input.BucketLoggingStatus?.LoggingEnabled?.TargetObjectKeyFormat).toEqual({
      PartitionedPrefix: {},
    });
  });

  it('create sends it too', async () => {
    await provider.create('B', RESOURCE_TYPE, {
      BucketName: BUCKET,
      LoggingConfiguration: structuredClone(logging),
    });
    const [put] = sentOf(PutBucketLoggingCommand);
    expect(put!.input.BucketLoggingStatus?.LoggingEnabled?.TargetObjectKeyFormat).toEqual({
      PartitionedPrefix: {},
    });
  });

  it('reads the empty block back as {}, so the declared {} reports no drift', async () => {
    mockSend.mockImplementation((cmd: { constructor: { name: string } }) =>
      Promise.resolve(
        cmd.constructor.name === 'GetBucketLoggingCommand'
          ? {
              LoggingEnabled: {
                TargetBucket: 'logs-bucket',
                TargetPrefix: '',
                TargetObjectKeyFormat: { PartitionedPrefix: {} },
              },
            }
          : {}
      )
    );
    const current = (await provider.readCurrentState(BUCKET, 'B', RESOURCE_TYPE)) as Record<
      string,
      Record<string, unknown>
    >;
    expect(current['LoggingConfiguration']!['TargetObjectKeyFormat']).toEqual({
      PartitionedPrefix: {},
    });
  });
});

describe('BucketEncryption BlockedEncryptionTypes naming no type is refused (go-to-k/cdkd#7775)', () => {
  const encryptionWith = (blocked: unknown): Record<string, unknown> => ({
    ServerSideEncryptionConfiguration: [
      {
        ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' },
        BlockedEncryptionTypes: blocked,
      },
    ],
  });
  const previous = {
    BucketName: BUCKET,
    BucketEncryption: encryptionWith({ EncryptionType: ['SSE-C'] }),
  };
  const SAYS =
    /ServerSideEncryptionConfiguration\[0\]\.BlockedEncryptionTypes must contain at least one EncryptionType/;

  /** GetBucketEncryption answers with this block on the one AES256 rule. */
  const liveEncryption = (blocked: unknown): void => {
    mockSend.mockImplementation((cmd: { constructor: { name: string } }) =>
      Promise.resolve(
        cmd.constructor.name === 'GetBucketLocationCommand'
          ? { LocationConstraint: 'eu-west-1' }
          : cmd.constructor.name === 'GetBucketEncryptionCommand'
            ? {
                ServerSideEncryptionConfiguration: {
                  Rules: [
                    {
                      ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' },
                      ...(blocked === undefined ? {} : { BlockedEncryptionTypes: blocked }),
                    },
                  ],
                },
              }
            : {}
      )
    );
  };

  describe.each([
    ['{}', {}],
    ['EncryptionType: []', { EncryptionType: [] }],
  ])('BlockedEncryptionTypes %s', (_label, blocked) => {
    it('a template-path update refuses with no AWS write', async () => {
      await expect(
        provider.update(
          'B',
          BUCKET,
          RESOURCE_TYPE,
          { BucketName: BUCKET, BucketEncryption: encryptionWith(structuredClone(blocked)) },
          structuredClone(previous)
        )
      ).rejects.toThrow(SAYS);
      expect(sentOf(PutBucketEncryptionCommand)).toEqual([]);
      expect(sentNames().filter((n) => n.startsWith('Put') || n.startsWith('Delete'))).toEqual(
        []
      );
    });

    it('a template-path create refuses before CreateBucket', async () => {
      await expect(
        provider.create('B', RESOURCE_TYPE, {
          BucketName: BUCKET,
          BucketEncryption: encryptionWith(structuredClone(blocked)),
        })
      ).rejects.toThrow(SAYS);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('a state-replay create warns, omits the block, and records what the bucket holds', async () => {
      liveEncryption({ EncryptionType: ['SSE-C'] });
      const result = await provider.create(
        'B',
        RESOURCE_TYPE,
        { BucketName: BUCKET, BucketEncryption: encryptionWith(structuredClone(blocked)) },
        { replayingState: true }
      );
      const [put] = sentOf(PutBucketEncryptionCommand);
      const rule = put!.input.ServerSideEncryptionConfiguration!.Rules![0]!;
      expect(rule.BlockedEncryptionTypes).toBeUndefined();
      expect(rule.ApplyServerSideEncryptionByDefault?.SSEAlgorithm).toBe('AES256');
      expect(childLogger.warn).toHaveBeenCalledWith(expect.stringMatching(SAYS));
      // Not the `{}` that would hide the live block from drift.
      expect(result.effectiveProperties?.['BucketEncryption']).toEqual(
        encryptionWith({ EncryptionType: ['SSE-C'] })
      );
    });

    it('a state-replay update records the LIVE block, not the previous record', async () => {
      // A failed-update rollback's previous side is what the update
      // ATTEMPTED: it claims SSE-C is blocked, the bucket blocks nothing.
      liveEncryption(undefined);
      const result = await provider.update(
        'B',
        BUCKET,
        RESOURCE_TYPE,
        { BucketName: BUCKET, BucketEncryption: encryptionWith(structuredClone(blocked)) },
        structuredClone(previous),
        { replayingState: true }
      );
      const [put] = sentOf(PutBucketEncryptionCommand);
      expect(put!.input.ServerSideEncryptionConfiguration!.Rules![0]!.BlockedEncryptionTypes).toBe(
        undefined
      );
      expect(childLogger.warn).toHaveBeenCalledWith(expect.stringMatching(SAYS));
      expect(result.effectiveProperties?.['BucketEncryption']).toEqual({
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
        ],
      });
    });
  });

  it('a state-replay update records the live block the bucket kept', async () => {
    liveEncryption({ EncryptionType: ['SSE-C'] });
    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      { BucketName: BUCKET, BucketEncryption: encryptionWith({}) },
      { BucketName: BUCKET, BucketEncryption: encryptionWith({ EncryptionType: ['NONE'] }) },
      { replayingState: true }
    );
    expect(result.effectiveProperties?.['BucketEncryption']).toEqual(
      encryptionWith({ EncryptionType: ['SSE-C'] })
    );
  });

  it('a failed read-back warns and records no block instead of failing the rollback', async () => {
    mockSend.mockImplementation((cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'GetBucketEncryptionCommand'
        ? Promise.reject(Object.assign(new Error('Rate exceeded'), { name: 'SlowDown' }))
        : Promise.resolve(
            cmd.constructor.name === 'GetBucketLocationCommand'
              ? { LocationConstraint: 'eu-west-1' }
              : {}
          )
    );
    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      { BucketName: BUCKET, BucketEncryption: encryptionWith({}) },
      structuredClone(previous),
      { replayingState: true }
    );
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/Could not read back the bucket's BlockedEncryptionTypes/)
    );
    expect(result.effectiveProperties?.['BucketEncryption']).toEqual({
      ServerSideEncryptionConfiguration: [
        { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
      ],
    });
  });

  it('a listed type is still sent (negative control)', async () => {
    const result = await provider.update(
      'B',
      BUCKET,
      RESOURCE_TYPE,
      { BucketName: BUCKET, BucketEncryption: encryptionWith({ EncryptionType: ['SSE-C'] }) },
      { BucketName: BUCKET }
    );
    const [put] = sentOf(PutBucketEncryptionCommand);
    expect(put!.input.ServerSideEncryptionConfiguration!.Rules![0]!.BlockedEncryptionTypes).toEqual(
      { EncryptionType: ['SSE-C'] }
    );
    expect(result.effectiveProperties?.['BucketEncryption']).toBeUndefined();
    // The read-back is reserved for the replay downgrade.
    expect(sentNames()).not.toContain('GetBucketEncryptionCommand');
  });
});
