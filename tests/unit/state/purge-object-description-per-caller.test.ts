import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => {
  const base = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return { getLogger: () => base };
});

vi.mock('../../../src/utils/bucket-region-client.js', () => ({
  rebuildClientForBucketRegion: vi.fn(async () => null),
}));
vi.mock('../../../src/utils/expected-bucket-owner.js', () => ({
  expectedOwnerParam: vi.fn(async () => ({})),
}));
vi.mock('../../../src/utils/aws-region-resolver.js', () => ({
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));

const s3DestroyMock = vi.hoisted(() => vi.fn());
/**
 * `DeleteObjects` reports per-key failures in `Errors` without throwing; that failure is what
 * makes the helper warn.
 */
const s3SendMock = vi.hoisted(() =>
  vi.fn(async (cmd: { _name?: string; constructor: { name: string }; input: Record<string, unknown> }) => {
    const name = cmd._name ?? cmd.constructor.name;
    if (name === 'ListObjectVersions' || name === 'ListObjectVersionsCommand') {
      return {
        Versions: [{ Key: cmd.input['Prefix'], VersionId: 'v-old', IsLatest: false }],
        IsTruncated: false,
      };
    }
    if (name === 'DeleteObjects' || name === 'DeleteObjectsCommand') {
      return { Errors: [{ Key: 'k', VersionId: 'v-old', Code: 'AccessDenied', Message: 'nope' }] };
    }
    return {};
  })
);

vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  // Spread the real module: the helper reads `constructor.name`, so the command constructors must
  // be genuine.
  const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>();
  return {
    ...actual,
    S3Client: vi.fn(() => ({ send: s3SendMock, destroy: s3DestroyMock })),
  };
});

import type { S3Client } from '@aws-sdk/client-s3';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { uploadCfnTemplate } from '../../../src/cli/upload-cfn-template.js';

const BUCKET = 'cdkd-state-123456789012';

const purgeWarnings = (): string[] =>
  warnSpy.mock.calls.map((c) => String(c[0])).filter((w) => w.includes('noncurrent versions'));

describe('the purge warning names the CALLER\'s object (issue #2346)', () => {
  beforeEach(() => {
    warnSpy.mockClear();
    s3SendMock.mockClear();
  });

  const journalWarning = async (): Promise<string> => {
    const backend = new S3StateBackend(
      { send: s3SendMock, destroy: s3DestroyMock } as unknown as S3Client,
      { bucket: BUCKET, prefix: 'cdkd' }
    );
    await backend.deleteRollbackJournal('S', 'us-east-1');
    const [w] = purgeWarnings();
    expect(w, 'the rollback-journal call site emitted no purge warning').toBeDefined();
    return w!;
  };

  const templateWarning = async (): Promise<string> => {
    const { cleanup } = await uploadCfnTemplate({
      bucket: BUCKET,
      body: 'x'.repeat(100),
      stackName: 'MyStack',
    });
    await cleanup();
    const [w] = purgeWarnings();
    expect(w, 'the transient-template call site emitted no purge warning').toBeDefined();
    return w!;
  };

  it('the rollback-journal site names the journal and its attempted properties', async () => {
    const w = await journalWarning();
    expect(w).toContain('the rollback journal');
    expect(w).toContain('failedOperations[].attemptedProperties');
    expect(w).not.toContain('cfn-response');
  });

  it('the transient-template site names the template body', async () => {
    const w = await templateWarning();
    expect(w).toContain('transient CloudFormation template body');
    expect(w).not.toContain('cfn-response');
    expect(w).not.toContain('rollback journal');
  });

  it('THE DISCRIMINATOR: the two sites produce DIFFERENT parentheticals', async () => {
    const journal = await journalWarning();
    warnSpy.mockClear();
    const template = await templateWarning();

    const parenthetical = (w: string): string =>
      w.slice(w.indexOf('VersionId (') + 'VersionId ('.length, w.indexOf('). Grant'));

    expect(parenthetical(journal)).not.toEqual(parenthetical(template));
    expect(parenthetical(journal)).toContain('rollback journal');
    expect(parenthetical(template)).toContain('template body');
  });

  it('the ACTIONABLE half is identical at both sites — only the object varies', async () => {
    const journal = await journalWarning();
    warnSpy.mockClear();
    const template = await templateWarning();

    for (const w of [journal, template]) {
      expect(w).toContain('Grant s3:ListBucketVersions and s3:DeleteObjectVersion on the state bucket');
      expect(w).toContain('or purge the key(s) by hand');
    }
  });
});
