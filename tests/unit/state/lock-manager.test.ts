import { describe, it, expect, beforeEach, vi } from 'vite-plus/test';
import { clearReplicationProbeCache } from '../../../src/state/s3-replication-purge-gap.js';
import { S3Client, S3ServiceException, NoSuchKey } from '@aws-sdk/client-s3';
import { LockManager, abandonedRunHorizon } from '../../../src/state/lock-manager.js';
import type { LockInfo } from '../../../src/types/state.js';
import type { StateBackendConfig } from '../../../src/types/config.js';
import { LockError, formatError } from '../../../src/utils/error-handler.js';
import {
  LEAK_BODY,
  LEAK_BODY_BYTES,
  LEAK_TOKEN,
  causeChainText,
  expectLeakTokenOnlyAtDebug,
  expectV8QuotesLeakToken,
} from '../_json-parse-leak.js';

// STS must be mocked: the client doubles pass the bucket-owner guard and would call
// GetCallerIdentity live.
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({
    send: vi.fn().mockResolvedValue({ Account: '111111111111' }),
    destroy: vi.fn(),
  })),
  GetCallerIdentityCommand: vi.fn((input) => ({ ...input })),
}));

vi.mock('@aws-sdk/client-s3', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-s3')>('@aws-sdk/client-s3');
  return {
    ...actual,
    S3Client: vi.fn(() => ({
      send: vi.fn(),
    })),
  };
});

vi.mock('../../../src/utils/aws-region-resolver.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/utils/aws-region-resolver.js')>(
    '../../../src/utils/aws-region-resolver.js'
  );
  return {
    ...actual,
    resolveBucketRegion: vi.fn(),
  };
});

// Must be one stable child logger: the manager takes it once, so a per-call object hides its debug
// lines.
const childLoggerMock = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    child: () => childLoggerMock,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

function makeFakeClient(region: string): {
  send: ReturnType<typeof vi.fn>;
  config: {
    region: () => Promise<string>;
    credentials: () => Promise<{ accessKeyId: string; secretAccessKey: string }>;
  };
} {
  return {
    // Answer the post-delete ListObjectVersions with an empty listing, else the purge silently
    // runs its error path.
    send: vi.fn((command: unknown) => {
      if ((command as { constructor: { name: string } }).constructor.name === 'ListObjectVersionsCommand') {
        return Promise.resolve({ IsTruncated: false });
      }
      return undefined;
    }),
    config: {
      region: () => Promise.resolve(region),
      credentials: () =>
        Promise.resolve({ accessKeyId: 'AKIAFAKE', secretAccessKey: 'fake-secret' }),
    },
  };
}

describe('LockManager', () => {
  let s3Client: ReturnType<typeof makeFakeClient>;
  let lockManager: LockManager;
  const config: StateBackendConfig = {
    bucket: 'test-bucket',
    prefix: 'stacks',
  };

  beforeEach(async () => {
    // The replication probe is cached per bucket for the process; clear it so tests are
    // order-independent.
    clearReplicationProbeCache();
    vi.clearAllMocks();
    const { resolveBucketRegion } = await import('../../../src/utils/aws-region-resolver.js');
    vi.mocked(resolveBucketRegion).mockResolvedValue('us-east-1');
    s3Client = makeFakeClient('us-east-1');
    lockManager = new LockManager(s3Client as unknown as S3Client, config);
  });

  // Other primers return no ETag, which real S3 never does; keep this case so the ETag branch is
  // covered.
  describe('realistic acquire (S3 always returns an ETag)', () => {
    it('releases conditionally on the ETag S3 assigned', async () => {
      s3Client.send.mockResolvedValueOnce({ ETag: '"real-etag"' });
      expect(await lockManager.acquireLock('test-stack', 'us-east-1')).toBe(true);

      s3Client.send.mockResolvedValueOnce({});
      await lockManager.releaseLock('test-stack', 'us-east-1');

      const del = s3Client.send.mock.calls[1][0];
      expect(del.input.Key).toBe('stacks/test-stack/us-east-1/lock.json');
      expect(del.input.IfMatch).toBe('"real-etag"');
    });
  });

  describe('constructor with TTL options', () => {
    it('should use default TTL of 30 minutes', async () => {
      const manager = new LockManager(s3Client as unknown as S3Client, config);

      s3Client.send.mockResolvedValueOnce({});

      const now = Date.parse('2026-09-14T12:00:00.000Z');
      vi.useFakeTimers();
      vi.setSystemTime(now);
      try {
        await manager.acquireLock('test-stack', 'us-east-1');
      } finally {
        vi.useRealTimers();
      }

      const putCall = s3Client.send.mock.calls[0][0];
      expect(putCall.input.ExpectedBucketOwner).toBe('111111111111');
      const lockBody = JSON.parse(putCall.input.Body) as LockInfo;
      expect(lockBody.expiresAt).toBe(now + 30 * 60 * 1000);
    });

    it('should use custom TTL when specified', async () => {
      const manager = new LockManager(s3Client as unknown as S3Client, config, {
        ttlMinutes: 10,
      });

      s3Client.send.mockResolvedValueOnce({});

      const now = Date.parse('2026-09-14T12:00:00.000Z');
      vi.useFakeTimers();
      vi.setSystemTime(now);
      try {
        await manager.acquireLock('test-stack', 'us-east-1');
      } finally {
        vi.useRealTimers();
      }

      const putCall = s3Client.send.mock.calls[0][0];
      const lockBody = JSON.parse(putCall.input.Body) as LockInfo;
      expect(lockBody.expiresAt).toBe(now + 10 * 60 * 1000);
    });
  });

  describe('acquireLock', () => {
    it('should acquire lock successfully with expiresAt at the region-scoped key', async () => {
      s3Client.send.mockResolvedValueOnce({});

      const result = await lockManager.acquireLock(
        'test-stack',
        'us-west-2',
        'test-owner',
        'deploy'
      );

      expect(result).toBe(true);

      const putCall = s3Client.send.mock.calls[0][0];
      expect(putCall.input.Bucket).toBe('test-bucket');
      expect(putCall.input.Key).toBe('stacks/test-stack/us-west-2/lock.json');
      expect(putCall.input.IfNoneMatch).toBe('*');

      const lockBody = JSON.parse(putCall.input.Body) as LockInfo;
      expect(lockBody.owner).toBe('test-owner');
      expect(lockBody.operation).toBe('deploy');
      expect(lockBody.timestamp).toBeDefined();
      expect(lockBody.expiresAt).toBeDefined();
      expect(lockBody.expiresAt).toBeGreaterThan(lockBody.timestamp);
    });

    it('should return false when lock exists and is not expired', async () => {
      const preconditionError = new S3ServiceException({ name: 'PreconditionFailed', $fault: 'client', $metadata: {} });
      s3Client.send.mockRejectedValueOnce(preconditionError);

      const existingLock: LockInfo = {
        owner: 'other-user@host:123',
        timestamp: Date.now(),
        expiresAt: Date.now() + 30 * 60 * 1000,
        operation: 'deploy',
      };
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve(JSON.stringify(existingLock)) },
      });

      const result = await lockManager.acquireLock('test-stack', 'us-east-1', 'my-user');

      expect(result).toBe(false);
    });

    it('should clean up expired lock and re-acquire', async () => {
      const preconditionError = new S3ServiceException({ name: 'PreconditionFailed', $fault: 'client', $metadata: {} });
      s3Client.send.mockRejectedValueOnce(preconditionError);

      const expiredLock: LockInfo = {
        owner: 'old-user@host:123',
        timestamp: Date.now() - 60 * 60 * 1000,
        expiresAt: Date.now() - 30 * 60 * 1000,
        operation: 'deploy',
      };
      s3Client.send.mockResolvedValueOnce({
        // The takeover delete is conditional on the ETag; without one it refuses.
        ETag: '"expired-etag"',
        Body: { transformToString: () => Promise.resolve(JSON.stringify(expiredLock)) },
      });

      s3Client.send.mockResolvedValueOnce({});

      s3Client.send.mockResolvedValueOnce({});

      const result = await lockManager.acquireLock('test-stack', 'us-east-1', 'new-user');

      expect(result).toBe(true);
      // The purge listing must come after the re-acquiring PUT, or it widens the takeover
      // contention window.
      expect(s3Client.send).toHaveBeenCalledTimes(5);
      expect(
        s3Client.send.mock.calls.map(
          (c: unknown[]) => (c[0] as { constructor: { name: string } }).constructor.name
        )
      ).toEqual([
        'PutObjectCommand',
        'GetObjectCommand',
        'DeleteObjectCommand',
        'PutObjectCommand',
        'ListObjectVersionsCommand',
      ]);
    });

    it('records the taken-over lock LastModified as the abandoned run bound (issue #4705)', async () => {
      const preconditionError = new S3ServiceException({ name: 'PreconditionFailed', $fault: 'client', $metadata: {} });
      const lastRenewed = new Date(Date.now() - 31 * 60 * 1000);
      s3Client.send
        .mockRejectedValueOnce(preconditionError)
        .mockResolvedValueOnce({
          ETag: '"expired-etag"',
          LastModified: lastRenewed,
          Body: {
            transformToString: () =>
              Promise.resolve(
                JSON.stringify({
                  owner: 'old-user@host:123',
                  timestamp: Date.now() - 60 * 60 * 1000,
                  expiresAt: lastRenewed.getTime() + 30 * 60 * 1000,
                  operation: 'deploy',
                })
              ),
          },
        })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

      expect(lockManager.abandonedRunEndedBy('test-stack', 'us-east-1')).toBeUndefined();
      expect(await lockManager.acquireLock('test-stack', 'us-east-1', 'new-user')).toBe(true);
      expect(lockManager.abandonedRunEndedBy('test-stack', 'us-east-1')).toBe(
        lastRenewed.getTime() + 120_000
      );
      expect(lockManager.abandonedRunEndedBy('other-stack', 'us-east-1')).toBeUndefined();
    });

    it('records no abandoned run bound when the lock is acquired without a takeover', async () => {
      s3Client.send.mockResolvedValueOnce({});
      expect(await lockManager.acquireLock('test-stack', 'us-east-1', 'new-user')).toBe(true);
      expect(lockManager.abandonedRunEndedBy('test-stack', 'us-east-1')).toBeUndefined();
    });

    it('should return false if another process acquires lock during expired lock cleanup', async () => {
      const preconditionError1 = new S3ServiceException({ name: 'PreconditionFailed', $fault: 'client', $metadata: {} });
      s3Client.send.mockRejectedValueOnce(preconditionError1);

      const expiredLock: LockInfo = {
        owner: 'old-user@host:123',
        timestamp: Date.now() - 60 * 60 * 1000,
        expiresAt: Date.now() - 30 * 60 * 1000,
      };
      s3Client.send.mockResolvedValueOnce({
        ETag: '"expired-etag"',
        Body: { transformToString: () => Promise.resolve(JSON.stringify(expiredLock)) },
      });

      s3Client.send.mockResolvedValueOnce({});

      const preconditionError2 = new S3ServiceException({ name: 'PreconditionFailed', $fault: 'client', $metadata: {} });
      s3Client.send.mockRejectedValueOnce(preconditionError2);

      const result = await lockManager.acquireLock('test-stack', 'us-east-1', 'my-user');

      expect(result).toBe(false);
    });

    it('should throw LockError on unexpected S3 error', async () => {
      const s3Error = new Error('Access Denied');
      s3Error.name = 'AccessDenied';
      s3Client.send.mockRejectedValueOnce(s3Error);

      await expect(lockManager.acquireLock('test-stack', 'us-east-1')).rejects.toThrow(LockError);
    });

    it('cannot forge a line with the S3 error text it quotes (issue #3003)', async () => {
      // The zero-width space is deliberate: a control byte alone cannot tell the allowlist from
      // the denylist.
      const s3Error = new Error('AccessDenied\n  Owner: nob\u200body');
      s3Error.name = 'AccessDenied';
      s3Client.send.mockRejectedValueOnce(s3Error);

      const caught = await lockManager
        .acquireLock('test-stack', 'us-east-1')
        .catch((e: unknown) => e);
      const message = (caught as Error).message;

      expect(message.split('\n')).toHaveLength(1);
      expect(message).toContain('Owner: nob ody');
      expect(message).not.toMatch(/[\u200b-\u200f\ufeff]/);
    });
  });

  describe('getLockInfo', () => {
    it('should return lock info when lock exists', async () => {
      const lockInfo: LockInfo = {
        owner: 'user@host:123',
        timestamp: Date.now(),
        expiresAt: Date.now() + 30 * 60 * 1000,
        operation: 'deploy',
      };

      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve(JSON.stringify(lockInfo)) },
      });

      const result = await lockManager.getLockInfo('test-stack', 'us-east-1');

      expect(result).toEqual(lockInfo);
    });

    it('sanitizes owner / operation at the SOURCE so every reader inherits it', async () => {
      s3Client.send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({
                owner: 'alice@host:1\r\u001b[2KFORGED: run rm -rf /',
                operation: 'deploy\u2028also-forged',
                expiresAt: Date.now() + 60_000,
              })
            ),
        },
      });

      const result = await lockManager.getLockInfo('test-stack', 'us-east-1');

      expect(result?.owner).not.toContain('\r');
      expect(result?.owner).not.toContain('\u001b');
      expect(result?.operation).not.toContain('\u2028');
      expect(result?.owner).toContain('alice@host:1');
      expect(result?.operation).toContain('deploy');
    });

    it('renders an ABSENT owner as empty rather than the word "undefined"', async () => {
      s3Client.send.mockResolvedValueOnce({
        Body: {
          transformToString: () => Promise.resolve(JSON.stringify({ expiresAt: Date.now() })),
        },
      });

      const result = await lockManager.getLockInfo('test-stack', 'us-east-1');

      expect(result?.owner).toBe('');
    });

    it('reads a `null` lock body as ABSENT, not as a hard failure', async () => {
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve('null') },
      });

      const result = await lockManager.getLockInfo('test-stack', 'us-east-1');

      expect(result).toBeNull();
    });

    it('reports a null-bodied lock as UNLOCKED, matching pre-change behaviour', async () => {
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve('null') },
      });

      expect(await lockManager.isLocked('test-stack', 'us-east-1')).toBe(false);
    });

    it('should return null when no lock exists', async () => {
      const noSuchKeyError = new NoSuchKey({ message: 'NoSuchKey', $metadata: {} });
      s3Client.send.mockRejectedValueOnce(noSuchKeyError);

      const result = await lockManager.getLockInfo('test-stack', 'us-east-1');

      expect(result).toBeNull();
    });

    it('uses the ASCII ALLOWLIST for the error detail, not the denylist (issue #3003)', async () => {
      s3Client.send.mockRejectedValueOnce(new Error('Denied\u200b\u200e at key'));

      const caught = await lockManager
        .getLockInfo('test-stack', 'us-east-1')
        .catch((e: unknown) => e);
      const message = (caught as Error).message;

      expect(message).not.toMatch(/[\u200b-\u200f\ufeff]/);
      expect(message).toContain('Denied');
      expect(message).toContain('at key');
    });

    it('sanitizes the STACK NAME in all four of its DEBUG lines (issue #3003)', async () => {
      const hostile = 'Ghost\n  PhysicalID: arn:forged';
      const clean = (calls: string[]): void => {
        for (const call of calls) {
          expect(call, call).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
        }
      };
      const debugCalls = (): string[] =>
        childLoggerMock.debug.mock.calls.map((c: unknown[]) => String(c[0]));

      childLoggerMock.debug.mockClear();
      s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'NoSuchKey', $metadata: {} }));
      expect(await lockManager.getLockInfo(hostile, 'us-east-1')).toBeNull();
      let calls = debugCalls();
      clean(calls);
      expect(calls.find((c) => c.includes('Getting lock info'))).toContain('PhysicalID: arn:forged');
      expect(calls.find((c) => c.includes('No lock exists'))).toContain('PhysicalID: arn:forged');

      childLoggerMock.debug.mockClear();
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve('null') },
      });
      expect(await lockManager.getLockInfo(hostile, 'us-east-1')).toBeNull();
      calls = debugCalls();
      clean(calls);
      expect(calls.find((c) => c.includes('is not an object'))).toContain('PhysicalID: arn:forged');

      childLoggerMock.debug.mockClear();
      s3Client.send.mockResolvedValueOnce({
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({ owner: 'u@h:1', timestamp: 1, expiresAt: Date.now() + 1000 })
            ),
        },
      });
      expect(await lockManager.getLockInfo(hostile, 'us-east-1')).not.toBeNull();
      calls = debugCalls();
      clean(calls);
      expect(calls.find((c) => c.includes('Lock info for stack:'))).toContain(
        'PhysicalID: arn:forged'
      );

      // The record must stay an extra argument: only extra args are sanitized, never the message
      // string.
      const infoCall = childLoggerMock.debug.mock.calls.find((c: unknown[]) =>
        String(c[0]).includes('Lock info for stack:')
      );
      expect(infoCall?.[1]).toEqual(expect.objectContaining({ owner: 'u@h:1' }));
    });

    it('uses the ASCII ALLOWLIST in `safeSegment`, not the denylist (issue #3003)', async () => {
      s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'NoSuchKey', $metadata: {} }));
      childLoggerMock.debug.mockClear();

      expect(await lockManager.getLockInfo('Gho\u200bst', 'us-east-1')).toBeNull();

      const line = childLoggerMock.debug.mock.calls
        .map((c: unknown[]) => String(c[0]))
        .find((c) => c.includes('Getting lock info'));
      expect(line).not.toMatch(/[\u200b-\u200f\ufeff]/);
      expect(line).toContain('Gho st');
    });

    it('a malformed lock body cannot forge a row through the thrown message (issue #3003)', async () => {
      // Keep the array-opener shape: V8 quotes the input for it, not for a truncated object.
      s3Client.send.mockResolvedValueOnce({
        Body: {
          transformToString: () => Promise.resolve('[1,2,\n  PhysicalID: arn:forged]'),
        },
      });

      childLoggerMock.debug.mockClear();
      const caught = await lockManager
        .getLockInfo('test-stack', 'us-east-1')
        .catch((e: unknown) => e);
      const message = (caught as Error).message;

      expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect(message.split('\n').some((l) => l.startsWith('  PhysicalID:'))).toBe(false);
      expect(message).toContain('Failed to get lock info');
      expect(message).not.toContain('PhysicalID');
      const line = childLoggerMock.debug.mock.calls
        .map((c: unknown[]) => String(c[0]))
        .find((m: string) => m.startsWith('Lock file for stack test-stack failed to parse:'));
      expect(line).toContain('PhysicalID');
      expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    });

    it('names no byte of an unparseable lock body in the refusal, its cause chain or warn (issue #5254)', async () => {
      expectV8QuotesLeakToken();
      for (const fn of Object.values(childLoggerMock)) fn.mockClear();
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve(LEAK_BODY) },
      });

      const caught = await lockManager
        .getLockInfo('test-stack', 'us-east-1')
        .catch((e: unknown) => e);

      expect(caught).toBeInstanceOf(LockError);
      expect((caught as Error).message).toBe(
        `Failed to get lock info for stack test-stack: invalid JSON; ${LEAK_BODY_BYTES} byte(s) read`
      );
      expect(causeChainText(caught)).not.toContain(LEAK_TOKEN);
      expect(formatError(caught)).not.toContain(LEAK_TOKEN);
      expectLeakTokenOnlyAtDebug(childLoggerMock);
    });

    it('sanitizes the has-no-body refusal, which the catch rethrows UNCHANGED (issue #3003)', async () => {
      s3Client.send.mockResolvedValueOnce({});

      const caught = await lockManager
        .getLockInfo('Ghost\n  PhysicalID: arn:forged', 'us-east-1')
        .catch((e: unknown) => e);
      const message = (caught as Error).message;

      expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect(message).toContain('has no body');
      expect(message).toContain('PhysicalID: arn:forged');
    });

    it('sanitizes the STACK NAME in the lock-read failure (issue #3003)', async () => {
      s3Client.send.mockResolvedValueOnce({
        Body: {
          transformToString: () => Promise.resolve('[1,2,\n  PhysicalID: arn:forged]'),
        },
      });

      const caught = await lockManager
        .getLockInfo('Ghost\n  PhysicalID: arn:forged', 'us-east-1')
        .catch((e: unknown) => e);
      const message = (caught as Error).message;

      expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect(message).toContain('Ghost');
    });
  });

  describe('isLocked', () => {
    it('returns true when a lock file exists', async () => {
      const lockInfo: LockInfo = {
        owner: 'user@host:1',
        timestamp: Date.now(),
        expiresAt: Date.now() + 30 * 60 * 1000,
        operation: 'deploy',
      };
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve(JSON.stringify(lockInfo)) },
      });

      await expect(lockManager.isLocked('test-stack', 'us-east-1')).resolves.toBe(true);
    });

    it('returns true even when the existing lock is expired', async () => {
      const expired: LockInfo = {
        owner: 'old@host:1',
        timestamp: Date.now() - 60 * 60 * 1000,
        expiresAt: Date.now() - 30 * 60 * 1000,
      };
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve(JSON.stringify(expired)) },
      });

      await expect(lockManager.isLocked('test-stack', 'us-east-1')).resolves.toBe(true);
    });

    it('returns false when no lock file exists', async () => {
      const noSuchKeyError = new NoSuchKey({ message: 'NoSuchKey', $metadata: {} });
      s3Client.send.mockRejectedValueOnce(noSuchKeyError);

      await expect(lockManager.isLocked('test-stack', 'us-east-1')).resolves.toBe(false);
    });

    it('falls back to the legacy lock key when region is undefined', async () => {
      const noSuchKeyError = new NoSuchKey({ message: 'NoSuchKey', $metadata: {} });
      s3Client.send.mockRejectedValueOnce(noSuchKeyError);

      await expect(lockManager.isLocked('test-stack', undefined)).resolves.toBe(false);

      const get = s3Client.send.mock.calls[0][0];
      expect(get.input.Key).toBe('stacks/test-stack/lock.json');
    });
  });

  describe('releaseLock', () => {
    it('should delete the region-scoped lock file', async () => {
      s3Client.send.mockResolvedValueOnce({});

      await lockManager.releaseLock('test-stack', 'us-west-2');

      const deleteCall = s3Client.send.mock.calls[0][0];
      expect(deleteCall.input.Bucket).toBe('test-bucket');
      expect(deleteCall.input.Key).toBe('stacks/test-stack/us-west-2/lock.json');
    });

    it('should throw LockError on failure', async () => {
      s3Client.send.mockRejectedValueOnce(new Error('Network error'));

      await expect(lockManager.releaseLock('test-stack', 'us-east-1')).rejects.toThrow(LockError);
    });
  });

  describe('forceReleaseLock', () => {
    it('should release lock regardless of expiry status', async () => {
      const freshLock: LockInfo = {
        owner: 'other-user@host:456',
        timestamp: Date.now(),
        expiresAt: Date.now() + 30 * 60 * 1000,
        operation: 'deploy',
      };

      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve(JSON.stringify(freshLock)) },
      });

      s3Client.send.mockResolvedValueOnce({});

      await lockManager.forceReleaseLock('test-stack', 'us-east-1');

      expect(s3Client.send).toHaveBeenCalledTimes(3);
    });

    it("returns the released lock's lease horizon (issue #4705)", async () => {
      const lastRenewed = new Date(Date.now() - 5 * 60 * 1000);
      s3Client.send
        .mockResolvedValueOnce({
          ETag: '"e"',
          LastModified: lastRenewed,
          Body: {
            transformToString: () =>
              Promise.resolve(
                JSON.stringify({
                  owner: 'other-user@host:456',
                  timestamp: Date.now(),
                  expiresAt: Date.now() + 30 * 60 * 1000,
                  operation: 'deploy',
                })
              ),
          },
        })
        .mockResolvedValueOnce({});

      expect(await lockManager.forceReleaseLock('test-stack', 'us-east-1')).toBe(
        lastRenewed.getTime() + 120_000
      );
    });

    it('(d) hands the horizon over BEFORE the delete, and deletes even when that rejects (issue #4705)', async () => {
      const lastRenewed = new Date(Date.now() - 5 * 60 * 1000);
      const lockBody = () => ({
        ETag: '"e"',
        LastModified: lastRenewed,
        Body: {
          transformToString: () =>
            Promise.resolve(
              JSON.stringify({ owner: 'o@h:1', timestamp: Date.now(), expiresAt: Date.now() + 30 * 60 * 1000 })
            ),
        },
      });
      const order: string[] = [];
      s3Client.send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
        order.push(cmd.constructor.name);
        if (cmd.constructor.name === 'GetObjectCommand') return lockBody();
        return {};
      });
      await lockManager.forceReleaseLock('test-stack', 'us-east-1', async (horizon) => {
        order.push(`beforeDelete:${horizon - lastRenewed.getTime()}`);
      });
      expect(order.slice(0, 3)).toEqual(['GetObjectCommand', 'beforeDelete:120000', 'DeleteObjectCommand']);

      order.length = 0;
      await lockManager.forceReleaseLock('test-stack', 'us-east-1', async () => {
        throw new Error('ledger down');
      });
      expect(order).toContain('DeleteObjectCommand');
    });

    it('deletes a lock whose body cdkd cannot read (issue #2170)', async () => {
      s3Client.send
        .mockResolvedValueOnce({ Body: { transformToString: () => Promise.resolve('42') } })
        .mockResolvedValueOnce({});

      await lockManager.forceReleaseLock('test-stack', 'us-east-1');

      const deletes = s3Client.send.mock.calls.filter(
        (c: unknown[]) =>
          (c[0] as { constructor: { name: string } }).constructor.name === 'DeleteObjectCommand'
      );
      expect(deletes, 'an unreadable lock body must still be deleted').toHaveLength(1);
    });

    it('should release expired lock', async () => {
      const expiredLock: LockInfo = {
        owner: 'old-user@host:789',
        timestamp: Date.now() - 60 * 60 * 1000,
        expiresAt: Date.now() - 30 * 60 * 1000,
        operation: 'destroy',
      };

      s3Client.send.mockResolvedValueOnce({
        ETag: '"expired-etag"',
        Body: { transformToString: () => Promise.resolve(JSON.stringify(expiredLock)) },
      });
      s3Client.send.mockResolvedValueOnce({});

      await lockManager.forceReleaseLock('test-stack', 'us-east-1');

      expect(s3Client.send).toHaveBeenCalledTimes(3);
    });

    it('still issues the DELETE when no lock exists (issue #2170)', async () => {
      const noSuchKeyError = new NoSuchKey({ message: 'NoSuchKey', $metadata: {} });
      s3Client.send.mockRejectedValueOnce(noSuchKeyError);

      await lockManager.forceReleaseLock('test-stack', 'us-east-1');

      expect(s3Client.send).toHaveBeenCalledTimes(3);
    });
  });

  describe('acquireLockWithRetry', () => {
    it('should acquire on first attempt', async () => {
      s3Client.send.mockResolvedValueOnce({});

      await lockManager.acquireLockWithRetry('test-stack', 'us-east-1', 'user', 'deploy');

      expect(s3Client.send).toHaveBeenCalledTimes(1);
    });

    it('should retry and succeed on second attempt', async () => {
      const preconditionError = new S3ServiceException({ name: 'PreconditionFailed', $fault: 'client', $metadata: {} });
      s3Client.send.mockRejectedValueOnce(preconditionError);

      const activeLock: LockInfo = {
        owner: 'other@host:100',
        timestamp: Date.now(),
        expiresAt: Date.now() + 30 * 60 * 1000,
        operation: 'deploy',
      };
      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve(JSON.stringify(activeLock)) },
      });

      s3Client.send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve(JSON.stringify(activeLock)) },
      });

      s3Client.send.mockResolvedValueOnce({});

      await lockManager.acquireLockWithRetry('test-stack', 'us-east-1', 'user', 'deploy', 3, 10);
    });

    it('should clean up expired lock during retry and acquire', async () => {
      const preconditionError = new S3ServiceException({ name: 'PreconditionFailed', $fault: 'client', $metadata: {} });
      s3Client.send.mockRejectedValueOnce(preconditionError);

      const expiredLock: LockInfo = {
        owner: 'dead-process@host:999',
        timestamp: Date.now() - 60 * 60 * 1000,
        expiresAt: Date.now() - 30 * 60 * 1000,
      };
      s3Client.send.mockResolvedValueOnce({
        ETag: '"expired-etag"',
        Body: { transformToString: () => Promise.resolve(JSON.stringify(expiredLock)) },
      });

      s3Client.send.mockResolvedValueOnce({});

      s3Client.send.mockResolvedValueOnce({});

      await lockManager.acquireLockWithRetry('test-stack', 'us-east-1', 'user', 'deploy', 3, 10);
    });

    it('should throw LockError after all retries exhausted', async () => {
      const activeLock: LockInfo = {
        owner: 'busy-user@host:200',
        timestamp: Date.now(),
        expiresAt: Date.now() + 30 * 60 * 1000,
        operation: 'deploy',
      };

      for (let i = 0; i < 20; i++) {
        const err = new Error('PreconditionFailed');
        err.name = 'PreconditionFailed';
        s3Client.send.mockRejectedValueOnce(err);
        s3Client.send.mockResolvedValueOnce({
          Body: { transformToString: () => Promise.resolve(JSON.stringify(activeLock)) },
        });
        s3Client.send.mockResolvedValueOnce({
          Body: { transformToString: () => Promise.resolve(JSON.stringify(activeLock)) },
        });
      }

      await expect(
        lockManager.acquireLockWithRetry('test-stack', 'us-east-1', 'user', 'deploy', 3, 10)
      ).rejects.toThrow(LockError);
    });

    it('should throw LockError with helpful message after retries exhausted', async () => {
      const err = new Error('PreconditionFailed');
      err.name = 'PreconditionFailed';
      s3Client.send.mockRejectedValue(err);

      try {
        await lockManager.acquireLockWithRetry('test-stack', 'us-east-1', 'user', 'deploy', 1, 10);
        expect.unreachable('Should have thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(LockError);
        const lockError = error as LockError;
        expect(lockError.message).toContain('test-stack');
      }
    });
  });

  describe('lock.json format', () => {
    it('should write lock with correct JSON structure', async () => {
      s3Client.send.mockResolvedValueOnce({});

      await lockManager.acquireLock('test-stack', 'us-east-1', 'user@host:123', 'deploy');

      const putCall = s3Client.send.mock.calls[0][0];
      const lockBody = JSON.parse(putCall.input.Body);

      expect(lockBody).toHaveProperty('owner', 'user@host:123');
      expect(lockBody).toHaveProperty('operation', 'deploy');
      expect(lockBody).toHaveProperty('timestamp');
      expect(lockBody).toHaveProperty('expiresAt');
      expect(typeof lockBody.timestamp).toBe('number');
      expect(typeof lockBody.expiresAt).toBe('number');
      expect(lockBody.expiresAt).toBeGreaterThan(lockBody.timestamp);
    });

    it('should omit operation when not provided', async () => {
      s3Client.send.mockResolvedValueOnce({});

      await lockManager.acquireLock('test-stack', 'us-east-1', 'user@host:123');

      const putCall = s3Client.send.mock.calls[0][0];
      const lockBody = JSON.parse(putCall.input.Body);

      expect(lockBody).not.toHaveProperty('operation');
      expect(lockBody).toHaveProperty('owner');
      expect(lockBody).toHaveProperty('timestamp');
      expect(lockBody).toHaveProperty('expiresAt');
    });
  });
});

describe('LockManager.ensureClientForBucket — region rebuild (issue #803)', () => {
  const config: StateBackendConfig = {
    bucket: 'cross-region-bucket',
    prefix: 'cdkd',
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('acquires the lock through a region-corrected client when the bucket region differs (pre-fix: 301 PermanentRedirect)', async () => {
    const { resolveBucketRegion } = await import('../../../src/utils/aws-region-resolver.js');
    vi.mocked(resolveBucketRegion).mockResolvedValue('us-west-2');

    const initialClient = makeFakeClient('us-east-1');
    initialClient.send.mockRejectedValue(
      new S3ServiceException({
        name: 'PermanentRedirect',
        $fault: 'client',
        $metadata: { httpStatusCode: 301 },
        message:
          'The bucket you are attempting to access must be addressed using the specified endpoint.',
      })
    );

    const rebuiltSend = vi.fn().mockResolvedValue({});
    vi.mocked(S3Client).mockImplementation(() => ({ send: rebuiltSend }) as unknown as S3Client);

    const lockManager = new LockManager(initialClient as unknown as S3Client, config);
    const acquired = await lockManager.acquireLock('test-stack', 'ap-northeast-1');

    expect(acquired).toBe(true);
    expect(vi.mocked(S3Client)).toHaveBeenCalledWith(
      expect.objectContaining({ region: 'us-west-2' })
    );
    expect(rebuiltSend).toHaveBeenCalledTimes(1);
    expect(initialClient.send).not.toHaveBeenCalled();
    const putCall = rebuiltSend.mock.calls[0][0];
    expect(putCall.input.Bucket).toBe('cross-region-bucket');
    expect(putCall.input.Key).toBe('cdkd/test-stack/ap-northeast-1/lock.json');
    expect(putCall.input.IfNoneMatch).toBe('*');
  });

  it('does not rebuild the client when the resolved region matches', async () => {
    const { resolveBucketRegion } = await import('../../../src/utils/aws-region-resolver.js');
    vi.mocked(resolveBucketRegion).mockResolvedValue('us-east-1');

    const initialClient = makeFakeClient('us-east-1');
    initialClient.send.mockResolvedValue({});

    vi.mocked(S3Client).mockClear();

    const lockManager = new LockManager(initialClient as unknown as S3Client, config);
    const acquired = await lockManager.acquireLock('test-stack', 'us-east-1');

    expect(acquired).toBe(true);
    expect(vi.mocked(S3Client)).not.toHaveBeenCalled();
    expect(initialClient.send).toHaveBeenCalledTimes(1);
  });

  it('only resolves the bucket region once across multiple lock operations', async () => {
    const { resolveBucketRegion } = await import('../../../src/utils/aws-region-resolver.js');
    vi.mocked(resolveBucketRegion).mockResolvedValue('us-east-1');

    const initialClient = makeFakeClient('us-east-1');
    initialClient.send.mockResolvedValue({
      Body: {
        transformToString: () =>
          Promise.resolve(
            JSON.stringify({
              owner: 'a@b:1',
              timestamp: Date.now(),
              expiresAt: Date.now() + 60_000,
            })
          ),
      },
    });

    const lockManager = new LockManager(initialClient as unknown as S3Client, config);

    await lockManager.acquireLock('test-stack', 'us-east-1');
    await lockManager.getLockInfo('test-stack', 'us-east-1');
    await lockManager.releaseLock('test-stack', 'us-east-1');

    expect(vi.mocked(resolveBucketRegion)).toHaveBeenCalledTimes(1);
  });

  it('passes the original client credentials and region fallback to the resolver', async () => {
    const { resolveBucketRegion } = await import('../../../src/utils/aws-region-resolver.js');
    vi.mocked(resolveBucketRegion).mockResolvedValue('us-east-1');

    const initialClient = makeFakeClient('us-east-1');
    initialClient.send.mockResolvedValue({});

    const lockManager = new LockManager(initialClient as unknown as S3Client, config);
    await lockManager.acquireLock('test-stack', 'us-east-1');

    expect(vi.mocked(resolveBucketRegion)).toHaveBeenCalledWith(
      'cross-region-bucket',
      expect.objectContaining({
        fallbackRegion: 'us-east-1',
        credentials: expect.objectContaining({ accessKeyId: 'AKIAFAKE' }),
      })
    );
  });
});

describe('LockManager — a lock record whose fields cannot be coerced (issue #2947)', () => {
  let s3Client: ReturnType<typeof makeFakeClient>;
  let lockManager: LockManager;
  const config: StateBackendConfig = { bucket: 'test-bucket', prefix: 'stacks' };

  beforeEach(async () => {
    clearReplicationProbeCache();
    vi.clearAllMocks();
    const { resolveBucketRegion } = await import('../../../src/utils/aws-region-resolver.js');
    vi.mocked(resolveBucketRegion).mockResolvedValue('us-east-1');
    s3Client = makeFakeClient('us-east-1');
    lockManager = new LockManager(s3Client as unknown as S3Client, config);
  });

  // `toString: null` makes `Number()` / `String()` throw, and it survives a JSON round trip.
  const UNCOERCIBLE = { toString: null };
  const lockBody = (fields: Record<string, unknown>): { Body: { transformToString: () => Promise<string> } } => ({
    Body: {
      transformToString: () =>
        Promise.resolve(JSON.stringify({ owner: 'u@h:1', timestamp: 1, expiresAt: 1, ...fields })),
    },
  });

  it('reads an uncoercible expiresAt as NaN rather than handing a throwing value to its readers', async () => {
    s3Client.send.mockResolvedValueOnce(lockBody({ expiresAt: UNCOERCIBLE }));

    const info = await lockManager.getLockInfo('test-stack', 'us-east-1');

    expect(info).not.toBeNull();
    expect(Number.isNaN(info!.expiresAt)).toBe(true);
    expect(() => info!.expiresAt - Date.now()).not.toThrow();
  });

  it('passes every COERCIBLE expiresAt through untouched, numeric strings included', async () => {
    const cases: Array<[unknown, unknown]> = [
      ['99999999999999', '99999999999999'],
      [null, null],
      [true, true],
      [{}, {}],
    ];
    for (const [raw, expected] of cases) {
      s3Client.send.mockResolvedValueOnce(lockBody({ expiresAt: raw }));
      const info = await lockManager.getLockInfo('test-stack', 'us-east-1');
      expect(info!.expiresAt).toEqual(expected);
    }
  });

  it('takes over a lock whose expiresAt is a FUTURE numeric string, since the raw value is not finite', async () => {
    const future = String(Date.now() + 3_600_000);
    s3Client.send.mockRejectedValueOnce(
      new S3ServiceException({ name: 'PreconditionFailed', $fault: 'client', $metadata: {} })
    );
    s3Client.send.mockResolvedValueOnce({
      ETag: '"expired-etag"',
      ...lockBody({ expiresAt: future }),
    });
    s3Client.send.mockResolvedValueOnce({});
    s3Client.send.mockResolvedValueOnce({});

    expect(await lockManager.acquireLock('test-stack', 'us-east-1', 'new-user')).toBe(true);
    expect(
      s3Client.send.mock.calls
        .slice(0, 4)
        .map((c: unknown[]) => (c[0] as { constructor: { name: string } }).constructor.name)
    ).toEqual(['PutObjectCommand', 'GetObjectCommand', 'DeleteObjectCommand', 'PutObjectCommand']);
  });

  it('reads an uncoercible owner and operation without throwing', async () => {
    s3Client.send.mockResolvedValueOnce(lockBody({ owner: UNCOERCIBLE, operation: UNCOERCIBLE }));

    const info = await lockManager.getLockInfo('test-stack', 'us-east-1');

    expect(info!.owner).toBe('[object Object]');
    expect(info!.operation).toBe('[object Object]');
  });

  it('completes the expired-lock TAKEOVER on an uncoercible expiresAt instead of crashing after the delete', async () => {
    s3Client.send.mockRejectedValueOnce(
      new S3ServiceException({ name: 'PreconditionFailed', $fault: 'client', $metadata: {} })
    );
    s3Client.send.mockResolvedValueOnce({ ETag: '"expired-etag"', ...lockBody({ expiresAt: UNCOERCIBLE }) });
    s3Client.send.mockResolvedValueOnce({});
    s3Client.send.mockResolvedValueOnce({});

    const result = await lockManager.acquireLock('test-stack', 'us-east-1', 'new-user');

    expect(result).toBe(true);
    expect(
      s3Client.send.mock.calls
        .slice(0, 4)
        .map((c: unknown[]) => (c[0] as { constructor: { name: string } }).constructor.name)
    ).toEqual(['PutObjectCommand', 'GetObjectCommand', 'DeleteObjectCommand', 'PutObjectCommand']);
  });
  it('names an unreadable deadline in the takeover warning instead of `expired NaNmNaNs ago` (issue #3083)', async () => {
    s3Client.send.mockRejectedValueOnce(
      new S3ServiceException({ name: 'PreconditionFailed', $fault: 'client', $metadata: {} })
    );
    s3Client.send.mockResolvedValueOnce({ ETag: '"expired-etag"', ...lockBody({ expiresAt: {} }) });
    s3Client.send.mockResolvedValueOnce({});
    s3Client.send.mockResolvedValueOnce({});

    await expect(lockManager.acquireLock('test-stack', 'us-east-1', 'new-user')).resolves.toBe(true);

    const warning = childLoggerMock.warn.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    expect(warning).toContain('Took over an EXPIRED lock');
    expect(warning).toContain('expires at an unknown time');
    expect(warning).toContain('not a finite number');
    expect(warning).not.toContain('NaN');
    expect(warning).not.toContain('crashed or was suspended');
  });

  it('describes an owner that would restate the deadline in the takeover warning (go-to-k/cdkd#4115)', async () => {
    s3Client.send.mockRejectedValueOnce(
      new S3ServiceException({ name: 'PreconditionFailed', $fault: 'client', $metadata: {} })
    );
    s3Client.send.mockResolvedValueOnce({
      ETag: '"expired-etag"',
      ...lockBody({ owner: 'x, expires in 9m', expiresAt: Date.now() - 60_000 }),
    });
    s3Client.send.mockResolvedValueOnce({});
    s3Client.send.mockResolvedValueOnce({});
    childLoggerMock.warn.mockClear();

    await expect(lockManager.acquireLock('test-stack', 'us-east-1', 'new-user')).resolves.toBe(true);

    const warning = childLoggerMock.warn.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    expect(warning).toContain('owner: a lock owner that is not a plain identifier, expired ');
    expect(warning).not.toContain('expires in 9m');
  });

  it('describes an owner or operation in the force-release warning (go-to-k/cdkd#4115)', async () => {
    for (const [fields, expected] of [
      [{ owner: 'x, expired: true' }, 'owner: a lock owner that is not a plain identifier, operation: deploy, expired: false'],
      [{ operation: 'x, expired: true' }, 'owner: u@h:1, operation: a lock operation that is not a plain identifier, expired: false'],
    ] as const) {
      childLoggerMock.warn.mockClear();
      s3Client.send
        .mockResolvedValueOnce(lockBody({ operation: 'deploy', expiresAt: Date.now() + 60_000, ...fields }))
        .mockResolvedValueOnce({});

      // eslint-disable-next-line no-await-in-loop
      await lockManager.forceReleaseLock('test-stack', 'us-east-1');

      const warning = childLoggerMock.warn.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
      expect(warning).toContain(expected);
      expect(warning).not.toContain('expired: true');
    }
  });

  it('keeps the crashed-owner explanation and a real duration for a FINITE past deadline', async () => {
    s3Client.send.mockRejectedValueOnce(
      new S3ServiceException({ name: 'PreconditionFailed', $fault: 'client', $metadata: {} })
    );
    s3Client.send.mockResolvedValueOnce({
      ETag: '"expired-etag"',
      ...lockBody({ expiresAt: Date.now() - 90_000 }),
    });
    s3Client.send.mockResolvedValueOnce({});
    s3Client.send.mockResolvedValueOnce({});

    await expect(lockManager.acquireLock('test-stack', 'us-east-1', 'new-user')).resolves.toBe(true);

    const warning = childLoggerMock.warn.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    expect(warning).toMatch(/expired 1m\d+s ago/);
    expect(warning).toContain('crashed or was suspended');
    expect(warning).not.toContain('unknown time');
  });
});

describe('abandonedRunHorizon (go-to-k/cdkd#4705 review B1)', () => {
  const R = Date.parse('2026-10-01T00:00:00Z');
  it.each([
    ['the default 30-minute TTL: the 2-minute interval', R + 30 * 60_000, R + 120_000],
    ['a 1-minute TTL: a quarter of it', R + 60_000, R + 15_000],
    ['a 2-second TTL: the 1-second floor', R + 2_000, R + 1_000],
    ['no usable expiresAt: the longest interval', 'soon', R + 120_000],
    ['an expiresAt before the renewal: the longest interval', R - 1, R + 120_000],
  ])('%s', (_label, expiresAt, horizon) => {
    expect(abandonedRunHorizon({ info: { expiresAt }, lastModified: R })).toBe(horizon);
  });
  it('is undefined without a LastModified', () => {
    expect(abandonedRunHorizon({ info: { expiresAt: R } })).toBeUndefined();
  });
});
