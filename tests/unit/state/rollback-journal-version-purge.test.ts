import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { clearReplicationProbeCache } from '../../../src/state/s3-replication-purge-gap.js';

vi.mock('../../../src/utils/bucket-region-client.js', () => ({
  rebuildClientForBucketRegion: vi.fn(async () => null),
}));

vi.mock('../../../src/utils/expected-bucket-owner.js', () => ({
  expectedOwnerParam: vi.fn(async () => ({ ExpectedBucketOwner: '999999999999' })),
}));

const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => child,
      setLevel: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});

import { NoSuchKey, type S3Client } from '@aws-sdk/client-s3';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const OWNER = '999999999999';
const BUCKET = 'cdkd-state-999999999999';
const STACK = 'CdkdDeletionPolicySnapshotHeavyExample';
const REGION = 'us-east-1';
const JOURNAL_KEY = `cdkd/${STACK}/${REGION}/rollback-journal.json`;

const SURVIVING_VERSIONS = [
  { Key: JOURNAL_KEY, VersionId: 'v-1', IsLatest: false },
  { Key: JOURNAL_KEY, VersionId: 'v-2', IsLatest: false },
  { Key: JOURNAL_KEY, VersionId: 'v-3', IsLatest: false },
  { Key: JOURNAL_KEY, VersionId: 'v-4', IsLatest: false },
];

interface Sent {
  name: string;
  input: {
    Bucket?: string;
    Key?: string;
    Prefix?: string;
    ExpectedBucketOwner?: string;
    Delete?: { Objects?: { Key?: string; VersionId?: string }[] };
  };
}

describe('deleteRollbackJournal purges noncurrent versions (issue #2346 site 4)', () => {
  let sent: Sent[];
  let deleteBehaviour: () => Promise<unknown>;
  let journalBody: string | undefined;

  const client = (): S3Client =>
    ({
      send: (cmd: unknown): Promise<unknown> => {
        const c = cmd as { constructor: { name: string }; input: Sent['input'] };
        sent.push({ name: c.constructor.name, input: c.input });
        if (c.constructor.name === 'DeleteObjectCommand') return deleteBehaviour();
        if (c.constructor.name === 'GetObjectCommand' && journalBody !== undefined) {
          return Promise.resolve({ Body: { transformToString: async () => journalBody } });
        }
        if (c.constructor.name === 'ListObjectVersionsCommand') {
          return Promise.resolve({
            Versions: SURVIVING_VERSIONS,
            DeleteMarkers: [{ Key: JOURNAL_KEY, VersionId: 'dm-latest', IsLatest: true }],
            IsTruncated: false,
          });
        }
        return Promise.resolve({});
      },
      destroy: vi.fn(),
    }) as unknown as S3Client;

  const backend = (): S3StateBackend =>
    new S3StateBackend(client(), { bucket: BUCKET, prefix: 'cdkd' });

  const names = (): string[] => sent.map((s) => s.name);

  beforeEach(() => {
    clearReplicationProbeCache();
    sent = [];
    warnSpy.mockReset();
    deleteBehaviour = (): Promise<unknown> => Promise.resolve({});
    journalBody = undefined;
  });

  it('emits the version listing + version delete the bare DeleteObject never did', async () => {
    await backend().deleteRollbackJournal(STACK, REGION);

    // The GET reads the journal's Retain-kept access keys before the delete drops them.
    expect(names()).toEqual([
      'GetObjectCommand',
      'DeleteObjectCommand',
      'ListObjectVersionsCommand',
      'DeleteObjectsCommand',
      'GetBucketReplicationCommand',
    ]);
  });

  it('a delete after this process read the journal reads it from memory, with no second GET', async () => {
    journalBody = JSON.stringify({ journalVersion: 1, segments: [{ timestamp: 1, reason: 'nested-pending-parent', initialDeploy: false, operations: [] }] });
    const b = backend();
    expect(await b.loadRollbackJournal(STACK, REGION)).not.toBeNull();
    sent = [];
    await b.deleteRollbackJournal(STACK, REGION);
    expect(names()).not.toContain('GetObjectCommand');
    expect(names()[0]).toBe('DeleteObjectCommand');
  });

  it('removes every noncurrent body and LEAVES the current delete marker', async () => {
    await backend().deleteRollbackJournal(STACK, REGION);

    const purge = sent.find((s) => s.name === 'DeleteObjectsCommand');
    expect(purge?.input.Delete?.Objects).toEqual([
      { Key: JOURNAL_KEY, VersionId: 'v-1' },
      { Key: JOURNAL_KEY, VersionId: 'v-2' },
      { Key: JOURNAL_KEY, VersionId: 'v-3' },
      { Key: JOURNAL_KEY, VersionId: 'v-4' },
    ]);
  });

  it('scopes the purge to the journal key, never to the stack prefix', async () => {
    await backend().deleteRollbackJournal(STACK, REGION);

    const list = sent.find((s) => s.name === 'ListObjectVersionsCommand');
    expect(list?.input.Prefix).toBe(JOURNAL_KEY);
    expect(list?.input.Bucket).toBe(BUCKET);
  });

  it('carries ExpectedBucketOwner on the purge calls, like every state-bucket call', async () => {
    await backend().deleteRollbackJournal(STACK, REGION);

    // The length pin stops the `for` loop from passing vacuously when the purge calls are missing.
    expect(sent).toHaveLength(5);
    for (const call of sent) {
      expect(call.input.ExpectedBucketOwner).toBe(OWNER);
    }
  });

  it('still purges when the delete reports NoSuchKey', async () => {
    deleteBehaviour = (): Promise<unknown> =>
      Promise.reject(new NoSuchKey({ message: 'nope', $metadata: {} }));

    await expect(backend().deleteRollbackJournal(STACK, REGION)).resolves.toBe(true);

    expect(names()).toContain('ListObjectVersionsCommand');
    expect(names()).toContain('DeleteObjectsCommand');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('still purges when the delete FAILS outright, and keeps warning about the delete', async () => {
    deleteBehaviour = (): Promise<unknown> =>
      Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDenied' }));

    await expect(backend().deleteRollbackJournal(STACK, REGION)).resolves.toBe(false);

    // The GET reads the journal's Retain-kept access keys before the delete drops them.
    expect(names()).toEqual([
      'GetObjectCommand',
      'DeleteObjectCommand',
      'ListObjectVersionsCommand',
      'DeleteObjectsCommand',
      'GetBucketReplicationCommand',
    ]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to delete rollback journal'));
  });

  it('deleteState purges the journal even when the STATE delete throws', async () => {
    const failing = (cmd: unknown): Promise<unknown> => {
      const c = cmd as { constructor: { name: string }; input: Sent['input'] };
      sent.push({ name: c.constructor.name, input: c.input });
      if (c.constructor.name === 'DeleteObjectCommand' && c.input.Key?.endsWith('state.json')) {
        return Promise.reject(Object.assign(new Error('SlowDown'), { name: 'SlowDown' }));
      }
      if (c.constructor.name === 'ListObjectVersionsCommand') {
        return Promise.resolve({ Versions: SURVIVING_VERSIONS, IsTruncated: false });
      }
      return Promise.resolve({});
    };
    const failingBackend = new S3StateBackend(
      { send: failing, destroy: vi.fn() } as unknown as S3Client,
      { bucket: BUCKET, prefix: 'cdkd' }
    );

    await expect(failingBackend.deleteState(STACK, REGION)).rejects.toThrow(/SlowDown/);

    expect(names()).toContain('ListObjectVersionsCommand');
    expect(names()).toContain('DeleteObjectsCommand');
    const purge = sent.find((x) => x.name === 'DeleteObjectsCommand');
    expect(purge?.input.Delete?.Objects?.map((o) => o.VersionId)).toEqual([
      'v-1',
      'v-2',
      'v-3',
      'v-4',
    ]);
  });

  it('purges AFTER the delete, so the live body is noncurrent by then', async () => {
    await backend().deleteRollbackJournal(STACK, REGION);

    expect(names().indexOf('DeleteObjectCommand')).toBeLessThan(
      names().indexOf('ListObjectVersionsCommand')
    );
  });
});

describe('a journal read ABSENT is remembered until the key is touched (#4837)', () => {
  let sent: Sent[];
  let releaseGet: (() => void) | undefined;
  let holdGet = false;

  const client = (): S3Client =>
    ({
      send: (cmd: unknown): Promise<unknown> => {
        const c = cmd as { constructor: { name: string }; input: Sent['input'] };
        sent.push({ name: c.constructor.name, input: c.input });
        if (c.constructor.name === 'GetObjectCommand') {
          const miss = (): never => {
            throw new NoSuchKey({ message: 'The specified key does not exist.', $metadata: {} });
          };
          if (!holdGet) return Promise.resolve().then(miss);
          return new Promise((resolve) => {
            releaseGet = () => resolve(undefined);
          }).then(miss);
        }
        if (c.constructor.name === 'ListObjectVersionsCommand') {
          return Promise.resolve({
            Versions: SURVIVING_VERSIONS,
            DeleteMarkers: [{ Key: JOURNAL_KEY, VersionId: 'dm-latest', IsLatest: true }],
            IsTruncated: false,
          });
        }
        return Promise.resolve({});
      },
      destroy: vi.fn(),
    }) as unknown as S3Client;

  const backend = (): S3StateBackend =>
    new S3StateBackend(client(), { bucket: BUCKET, prefix: 'cdkd' });

  beforeEach(() => {
    clearReplicationProbeCache();
    sent = [];
    holdGet = false;
    releaseGet = undefined;
  });

  it('answers true after an absent read, and false before any read', async () => {
    const b = backend();
    expect(b.rollbackJournalReadAbsent(STACK, REGION)).toBe(false);
    expect(await b.loadRollbackJournal(STACK, REGION)).toBeNull();
    expect(b.rollbackJournalReadAbsent(STACK, REGION)).toBe(true);
    expect(b.rollbackJournalReadAbsent('Other', REGION)).toBe(false);
  });

  it('forgets it once a writer touches the key', async () => {
    const b = backend();
    await b.loadRollbackJournal(STACK, REGION);
    await b.markRollbackJournalSuperseded(STACK, REGION, ['A']);
    expect(b.rollbackJournalReadAbsent(STACK, REGION)).toBe(true);
    await b.appendRollbackJournalSegment(STACK, REGION, {
      startedAt: 0,
      reason: 'deploy-failed',
      operations: [],
    } as never);
    expect(sent.map((x) => x.name)).toContain('PutObjectCommand');
    expect(b.rollbackJournalReadAbsent(STACK, REGION)).toBe(false);
  });

  it('does not learn it when a writer touched the key while the read was in flight', async () => {
    const b = backend();
    holdGet = true;
    const reading = b.loadRollbackJournal(STACK, REGION);
    await new Promise((resolve) => setImmediate(resolve));
    holdGet = false;
    const deleting = b.deleteRollbackJournal(STACK, REGION);
    releaseGet?.();
    expect(await reading).toBeNull();
    await deleting;
    expect(b.rollbackJournalReadAbsent(STACK, REGION)).toBe(false);
  });

  it('purges the absent key without writing a new delete marker', async () => {
    await backend().purgeRollbackJournalVersions(STACK, REGION);

    expect(sent.map((s) => s.name)).not.toContain('DeleteObjectCommand');
    const purged = sent.find((s) => s.name === 'DeleteObjectsCommand');
    expect(purged?.input.Delete?.Objects).toEqual(
      SURVIVING_VERSIONS.map(({ Key, VersionId }) => ({ Key, VersionId }))
    );
  });
});

describe('S3StateBackend.warmConnections (#4837)', () => {
  it('sends `count` concurrent HeadObjects on the state key, and never throws', async () => {
    const sent: Sent[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let n = 0;
    const client = {
      send: async (cmd: unknown): Promise<unknown> => {
        const c = cmd as { constructor: { name: string }; input: Sent['input'] };
        sent.push({ name: c.constructor.name, input: c.input });
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 2));
        inFlight--;
        if (++n === 1) throw Object.assign(new Error('Forbidden'), { name: 'Forbidden' });
        throw new NoSuchKey({ message: 'Not Found', $metadata: {} });
      },
      destroy: vi.fn(),
    } as unknown as S3Client;
    const b = new S3StateBackend(client, { bucket: BUCKET, prefix: 'cdkd' });

    await expect(b.warmConnections(STACK, REGION, 3)).resolves.toBeUndefined();

    expect(sent.map((s) => s.name)).toEqual(Array(3).fill('HeadObjectCommand'));
    expect(maxInFlight).toBe(3);
    for (const s of sent) {
      expect(s.input).toEqual({
        Bucket: BUCKET,
        Key: `cdkd/${STACK}/${REGION}/state.json`,
        ExpectedBucketOwner: OWNER,
      });
    }
  });
});
