import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { clearReplicationProbeCache } from '../../../src/state/s3-replication-purge-gap.js';

const warnCalls = vi.hoisted(() => [] as string[]);
/**
 * throwEvery on: the fallback warn throws too. Off: only the helper's first warn throws, so the
 * fallback message is recorded.
 */
const warnBehavior = vi.hoisted(() => ({ throwEvery: true }));
const warnMock = vi.hoisted(() =>
  vi.fn((m: string) => {
    warnCalls.push(String(m));
    if (warnBehavior.throwEvery || warnCalls.length === 1) {
      throw new Error('logger transport down');
    }
  })
);
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnMock,
    error: vi.fn(),
  }),
}));

const s3DestroyMock = vi.hoisted(() => vi.fn());
const s3SendMock = vi.hoisted(() =>
  vi.fn(async (cmd: { _name: string; input?: Record<string, unknown> }) => {
    if (cmd._name === 'ListObjectVersions') {
      return {
        Versions: [{ Key: cmd.input?.['Prefix'], VersionId: 'v-old', IsLatest: false }],
        IsTruncated: false,
      };
    }
    // DeleteObjects reports per-key failures in `Errors` without throwing; that is what makes the
    // helper warn.
    if (cmd._name === 'DeleteObjects') {
      return { Errors: [{ Key: 'k', VersionId: 'v-old', Code: 'AccessDenied', Message: 'nope' }] };
    }
    return {};
  })
);

const s3Commands = vi.hoisted(() => {
  class FakeS3Command {
    constructor(
      public readonly _name: string,
      public readonly input: Record<string, unknown>
    ) {}
  }
  const make = (name: string) =>
    class extends FakeS3Command {
      constructor(input: Record<string, unknown>) {
        super(name, input);
      }
    };
  return {
    PutObjectCommand: make('PutObject'),
    DeleteObjectCommand: make('DeleteObject'),
    ListObjectVersionsCommand: make('ListObjectVersions'),
    DeleteObjectsCommand: make('DeleteObjects'),
    // Must be mocked: a missing export throws inside the probe's own try, so no probe call is ever
    // issued.
    GetBucketReplicationCommand: make('GetBucketReplication'),
  };
});

vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: vi.fn(() => ({ send: s3SendMock, destroy: s3DestroyMock })),
  PutObjectCommand: s3Commands.PutObjectCommand,
  DeleteObjectCommand: s3Commands.DeleteObjectCommand,
  ListObjectVersionsCommand: s3Commands.ListObjectVersionsCommand,
  DeleteObjectsCommand: s3Commands.DeleteObjectsCommand,
  GetBucketReplicationCommand: s3Commands.GetBucketReplicationCommand,
}));

vi.mock('../../../src/utils/aws-region-resolver.js', () => ({
  resolveBucketRegion: vi.fn(async () => 'eu-west-1'),
}));

import { uploadCfnTemplate } from '../../../src/cli/upload-cfn-template.js';

describe('uploadCfnTemplate cleanup destroys the client even when the purge arm blows up', () => {
  beforeEach(() => {
    // The replication probe is cached per bucket for the process lifetime; clear it to stay
    // order-independent.
    clearReplicationProbeCache();
    s3DestroyMock.mockClear();
    warnMock.mockClear();
    warnCalls.length = 0;
    warnBehavior.throwEvery = true;
  });

  it('destroys the S3 client when both the purge AND its warning throw', async () => {
    const { cleanup } = await uploadCfnTemplate({
      bucket: 'state-bucket',
      body: 'body',
      stackName: 'MyStack',
    });

    await expect(cleanup()).rejects.toThrow(/logger transport down/);
    expect(s3DestroyMock).toHaveBeenCalledTimes(1);
  });

  it('the fallback warning names the transient upload and its remedy', async () => {
    const { cleanup } = await uploadCfnTemplate({
      bucket: 'state-bucket',
      body: 'body',
      stackName: 'MyStack',
    });

    warnBehavior.throwEvery = false;

    await expect(cleanup()).resolves.toBeUndefined();
    expect(s3DestroyMock).toHaveBeenCalledTimes(1);

    expect(warnCalls).toHaveLength(2);
    const fallback = warnCalls[1]!;
    expect(fallback).toContain('Could not purge noncurrent versions of the transient template');
    expect(fallback).toContain('s3://state-bucket/cdkd-migrate-tmp/MyStack/');
    expect(fallback).toContain('readable via GetObject with a VersionId');
    expect(fallback).toContain('Grant s3:ListBucketVersions and s3:DeleteObjectVersion');
    expect(fallback).toContain('logger transport down');
  });
});
