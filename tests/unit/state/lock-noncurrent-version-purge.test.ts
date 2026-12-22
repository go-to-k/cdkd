import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { clearReplicationProbeCache } from '../../../src/state/s3-replication-purge-gap.js';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
// `typescript-v6` aliases typescript@6: TS7 ships the stable compiler API only under
// `typescript/unstable/*`.
import ts from 'typescript-v6';

const rebuildMock = vi.hoisted(() => vi.fn(() => Promise.resolve(null as unknown)));
vi.mock('../../../src/utils/bucket-region-client.js', () => ({
  rebuildClientForBucketRegion: rebuildMock,
}));

const ownerParamMock = vi.hoisted(() =>
  vi.fn(() => Promise.resolve({ ExpectedBucketOwner: '999999999999' }))
);
vi.mock('../../../src/utils/expected-bucket-owner.js', () => ({
  expectedOwnerParam: ownerParamMock,
}));

const warnSpy = vi.hoisted(() => vi.fn());
const debugSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: debugSpy,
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
      debug: debugSpy,
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});

import { S3ServiceException, type S3Client } from '@aws-sdk/client-s3';
import { LockManager } from '../../../src/state/lock-manager.js';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';
import type { LockInfo } from '../../../src/types/state.js';

const OWNER = '999999999999';
const BUCKET = 'cdkd-state-999999999999';
const STACK = 'CdkdBasicExample';
const REGION = 'us-east-1';
const LOCK_KEY = `cdkd/${STACK}/${REGION}/lock.json`;
const STATE_KEY = `cdkd/${STACK}/${REGION}/state.json`;

/**
 * Keep the current `dm-latest` marker and the `.bak` sibling (S3 Prefix matches it): they make the
 * IsLatest and `wanted` filters testable.
 */
const SIBLING_KEY = `${LOCK_KEY}.bak`;

const LOCK_VERSIONS = [
  { Key: LOCK_KEY, VersionId: 'renew-1', IsLatest: false },
  { Key: LOCK_KEY, VersionId: 'renew-2', IsLatest: false },
  { Key: LOCK_KEY, VersionId: 'acquire-0', IsLatest: false },
  { Key: SIBLING_KEY, VersionId: 'sibling-1', IsLatest: false },
];

interface Sent {
  name: string;
  input: {
    Bucket?: string;
    Key?: string;
    Prefix?: string;
    IfMatch?: string;
    ExpectedBucketOwner?: string;
    Delete?: { Objects?: { Key?: string; VersionId?: string }[] };
  };
}

interface Behaviour {
  put?: () => Promise<unknown>;
  get?: () => Promise<unknown>;
  deleteObject?: () => Promise<unknown>;
  list?: () => Promise<unknown>;
  deleteObjects?: () => Promise<unknown>;
}

describe('LockManager purges the lock key noncurrent versions (issue #2346 site 5)', () => {
  let sent: Sent[];
  let behaviour: Behaviour;

  beforeEach(() => {
    clearReplicationProbeCache();
    sent = [];
    behaviour = {};
    warnSpy.mockReset();
    debugSpy.mockReset();
    debugSpy.mockImplementation(() => undefined);
    ownerParamMock.mockReset();
    ownerParamMock.mockImplementation(() => Promise.resolve({ ExpectedBucketOwner: OWNER }));
    rebuildMock.mockReset();
    rebuildMock.mockImplementation(() => Promise.resolve(null as unknown));
  });

  const recordingClient = (into: Sent[]): S3Client =>
    ({
      send: (cmd: unknown): Promise<unknown> => {
        const c = cmd as { constructor: { name: string }; input: Sent['input'] };
        into.push({ name: c.constructor.name, input: c.input });
        switch (c.constructor.name) {
          case 'PutObjectCommand':
            return behaviour.put?.() ?? Promise.resolve({ ETag: '"held-etag"' });
          case 'GetObjectCommand':
            return behaviour.get?.() ?? Promise.resolve({});
          case 'DeleteObjectCommand':
            return behaviour.deleteObject?.() ?? Promise.resolve({});
          case 'ListObjectVersionsCommand':
            return (
              behaviour.list?.() ??
              Promise.resolve({
                Versions: LOCK_VERSIONS,
                DeleteMarkers: [{ Key: LOCK_KEY, VersionId: 'dm-latest', IsLatest: true }],
                IsTruncated: false,
              })
            );
          case 'DeleteObjectsCommand':
            return behaviour.deleteObjects?.() ?? Promise.resolve({});
          default:
            return Promise.resolve({});
        }
      },
      destroy: vi.fn(),
    }) as unknown as S3Client;

  const client = (): S3Client => recordingClient(sent);

  const manager = (): LockManager =>
    new LockManager(client(), { bucket: BUCKET, prefix: 'cdkd' }, { disableRenewal: true });

  const names = (): string[] => sent.map((s) => s.name);
  const purgeDelete = (): Sent | undefined => sent.find((s) => s.name === 'DeleteObjectsCommand');
  const listing = (): Sent | undefined => sent.find((s) => s.name === 'ListObjectVersionsCommand');
  const purgeMessages = (spy: typeof warnSpy): string[] =>
    spy.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('noncurrent versions'));

  const acquireThenRelease = async (lm: LockManager): Promise<void> => {
    expect(await lm.acquireLock(STACK, REGION, 'me@host:1', 'deploy')).toBe(true);
    sent.length = 0;
    await lm.releaseLock(STACK, REGION);
  };

  describe('release path', () => {
    it('emits the version listing + version delete the bare DeleteObject never did', async () => {
      await acquireThenRelease(manager());

      expect(names()).toEqual([
        'DeleteObjectCommand',
        'ListObjectVersionsCommand',
        'DeleteObjectsCommand',
        'GetBucketReplicationCommand',
      ]);
    });

    it('removes every noncurrent version and LEAVES the current delete marker', async () => {
      await acquireThenRelease(manager());

      expect(purgeDelete()?.input.Delete?.Objects).toEqual([
        { Key: LOCK_KEY, VersionId: 'renew-1' },
        { Key: LOCK_KEY, VersionId: 'renew-2' },
        { Key: LOCK_KEY, VersionId: 'acquire-0' },
      ]);
    });

    it('scopes the purge to the lock key, never to the stack prefix', async () => {
      await acquireThenRelease(manager());

      expect(listing()?.input.Prefix).toBe(LOCK_KEY);
      expect(listing()?.input.Prefix).not.toBe(`cdkd/${STACK}/${REGION}/`);
      expect(listing()?.input.Bucket).toBe(BUCKET);
      expect(
        LOCK_VERSIONS.filter((v) => v.Key !== LOCK_KEY),
        'the listing must contain a prefix-sibling row, or the wanted-filter assertion below is inert'
      ).toHaveLength(1);
      const purged = purgeDelete()?.input.Delete?.Objects ?? [];
      expect(purged.map((o) => o.Key)).not.toContain(SIBLING_KEY);
      expect(purged.map((o) => o.Key)).toEqual([LOCK_KEY, LOCK_KEY, LOCK_KEY]);
    });

    it('carries ExpectedBucketOwner on the purge calls, like every state-bucket call', async () => {
      await acquireThenRelease(manager());

      // The length pin stops the `for` loop from passing vacuously when the purge calls are
      // missing.
      expect(sent).toHaveLength(4);
      for (const call of sent) expect(call.input.ExpectedBucketOwner).toBe(OWNER);
    });

    it('still purges when the DELETE is refused as foreign', async () => {
      behaviour.deleteObject = (): Promise<unknown> =>
        Promise.reject(
          new S3ServiceException({ name: 'PreconditionFailed', $fault: 'client', $metadata: {} })
        );

      await acquireThenRelease(manager());

      expect(names()).toEqual([
        'DeleteObjectCommand',
        'ListObjectVersionsCommand',
        'DeleteObjectsCommand',
        'GetBucketReplicationCommand',
      ]);
    });

    it('does NOT purge on a pre-delete refusal, which lands no delete marker', async () => {
      const other: LockInfo = {
        owner: 'someone-else@host:9',
        timestamp: Date.now(),
        expiresAt: Date.now() + 60_000,
      };
      behaviour.put = (): Promise<unknown> => Promise.resolve({});
      behaviour.get = (): Promise<unknown> =>
        Promise.resolve({
          ETag: '"theirs"',
          Body: { transformToString: () => Promise.resolve(JSON.stringify(other)) },
        });

      const lm = manager();
      expect(await lm.acquireLock(STACK, REGION, 'me@host:1', 'deploy')).toBe(true);
      sent.length = 0;
      await lm.releaseLock(STACK, REGION);

      expect(names()).not.toContain('DeleteObjectCommand');
      expect(names()).not.toContain('ListObjectVersionsCommand');
      expect(names()).not.toContain('DeleteObjectsCommand');
      expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
        'never learned which version of the lock it wrote'
      );
    });

    it('leaves a CURRENT body alone — the shape the foreign-lock arm really has', async () => {
      behaviour.deleteObject = (): Promise<unknown> =>
        Promise.reject(
          new S3ServiceException({ name: 'PreconditionFailed', $fault: 'client', $metadata: {} })
        );
      behaviour.list = (): Promise<unknown> =>
        Promise.resolve({
          Versions: [
            { Key: LOCK_KEY, VersionId: 'theirs-live', IsLatest: true },
            { Key: LOCK_KEY, VersionId: 'ours-1', IsLatest: false },
          ],
          IsTruncated: false,
        });

      await acquireThenRelease(manager());

      expect(purgeDelete()?.input.Delete?.Objects).toEqual([
        { Key: LOCK_KEY, VersionId: 'ours-1' },
      ]);
    });

    it('reports a purge failure at DEBUG, never at WARN', async () => {
      behaviour.deleteObjects = (): Promise<unknown> =>
        Promise.resolve({
          Errors: [
            { Key: LOCK_KEY, VersionId: 'renew-1', Code: 'AccessDenied', Message: 'Access Denied' },
          ],
        });

      await acquireThenRelease(manager());

      expect(purgeMessages(warnSpy)).toEqual([]);
      const debugged = purgeMessages(debugSpy);
      expect(debugged).toHaveLength(1);
      expect(debugged[0]).toContain('AccessDenied');
      expect(debugged[0]).toContain('s3:DeleteObjectVersion');
      expect(debugged[0]).toContain('a stack lock heartbeat');
      expect(debugged[0]).not.toContain('an object cdkd has just reported as removed');
    });

    it('never throws out of the purge, even when the client itself is broken', async () => {
      behaviour.list = (): Promise<unknown> => Promise.reject(new Error('boom'));

      await expect(acquireThenRelease(manager())).resolves.toBeUndefined();
      expect(purgeMessages(warnSpy)).toEqual([]);
      expect(purgeMessages(debugSpy)).toHaveLength(1);
    });

    it('a THROWING log sink does not escape the finally', async () => {
      // Throw only on the purge's own message: a sink throwing on every line would abort the
      // release before the delete.
      behaviour.deleteObjects = (): Promise<unknown> =>
        Promise.resolve({
          Errors: [{ Key: LOCK_KEY, VersionId: 'renew-1', Code: 'AccessDenied' }],
        });
      debugSpy.mockImplementation((m: unknown) => {
        if (String(m).includes('noncurrent versions')) throw new Error('EPIPE: broken pipe');
      });

      await expect(acquireThenRelease(manager())).resolves.toBeUndefined();
    });

    it('a THROWING log sink does not REPLACE the LockError the release is raising', async () => {
      behaviour.deleteObject = (): Promise<unknown> =>
        Promise.reject(Object.assign(new Error('throttled'), { name: 'SlowDown' }));
      behaviour.deleteObjects = (): Promise<unknown> =>
        Promise.resolve({
          Errors: [{ Key: LOCK_KEY, VersionId: 'renew-1', Code: 'AccessDenied' }],
        });
      debugSpy.mockImplementation((m: unknown) => {
        if (String(m).includes('noncurrent versions')) throw new Error('EPIPE: broken pipe');
      });

      const lm = manager();
      expect(await lm.acquireLock(STACK, REGION, 'me@host:1', 'deploy')).toBe(true);
      sent.length = 0;
      await expect(lm.releaseLock(STACK, REGION)).rejects.toThrow(/Failed to release lock/);
    });

    it('never throws when the purge cannot even START', async () => {
      const lm = manager();
      expect(await lm.acquireLock(STACK, REGION, 'me@host:1', 'deploy')).toBe(true);
      sent.length = 0;
      let seen = 0;
      ownerParamMock.mockImplementation(() => {
        seen += 1;
        // Call 1 is the DELETE, which must succeed; call 2 is the purge's.
        if (seen === 1) return Promise.resolve({ ExpectedBucketOwner: OWNER });
        return Promise.reject(new Error('sts denied'));
      });

      await expect(lm.releaseLock(STACK, REGION)).resolves.toBeUndefined();

      expect(names()).toEqual(['DeleteObjectCommand']);
      const debugged = purgeMessages(debugSpy);
      expect(debugged).toHaveLength(1);
      expect(debugged[0]).toContain('the purge could not be started');
      expect(debugged[0]).toContain('sts denied');
      expect(debugged[0]).toContain(LOCK_KEY);
    });

    it('SANITIZES the key it prints, which embeds attacker-influenced text', async () => {
      const NASTY = `Cdkd\u001b[31mEvil\u0007`;
      const lm = new LockManager(client(), { bucket: BUCKET, prefix: 'cdkd' }, { disableRenewal: true });
      expect(await lm.acquireLock(NASTY, REGION, 'me@host:1', 'deploy')).toBe(true);
      sent.length = 0;
      let seen = 0;
      ownerParamMock.mockImplementation(() => {
        seen += 1;
        if (seen === 1) return Promise.resolve({ ExpectedBucketOwner: OWNER });
        return Promise.reject(new Error('sts denied'));
      });

      await expect(lm.releaseLock(NASTY, REGION)).resolves.toBeUndefined();

      const [message] = purgeMessages(debugSpy);
      expect(message).toBeDefined();
      expect(message).not.toContain('\u001b');
      expect(message).not.toContain('\u0007');
      expect(message).toContain('Cdkd');
    });
  });

  describe('reap paths', () => {
    const expired = (): LockInfo => ({
      owner: 'crashed@host:7',
      timestamp: Date.now() - 60 * 60 * 1000,
      expiresAt: Date.now() - 30 * 60 * 1000,
      operation: 'deploy',
    });

    const primeTakeover = (): void => {
      let firstPut = true;
      behaviour.put = (): Promise<unknown> => {
        if (firstPut) {
          firstPut = false;
          return Promise.reject(
            new S3ServiceException({ name: 'PreconditionFailed', $fault: 'client', $metadata: {} })
          );
        }
        return Promise.resolve({ ETag: '"taken-over"' });
      };
      behaviour.get = (): Promise<unknown> =>
        Promise.resolve({
          ETag: '"expired-etag"',
          Body: { transformToString: () => Promise.resolve(JSON.stringify(expired())) },
        });
    };

    it('the expired-lock takeover purges AFTER the re-acquisition PUT', async () => {
      primeTakeover();

      expect(await manager().acquireLock(STACK, REGION, 'me@host:1', 'deploy')).toBe(true);

      expect(names()).toEqual([
        'PutObjectCommand',
        'GetObjectCommand',
        'DeleteObjectCommand',
        'PutObjectCommand',
        'ListObjectVersionsCommand',
        'DeleteObjectsCommand',
        'GetBucketReplicationCommand',
      ]);
    });

    it('the takeover purge reports at WARN, unlike the release path', async () => {
      primeTakeover();
      behaviour.deleteObjects = (): Promise<unknown> =>
        Promise.resolve({
          Errors: [{ Key: LOCK_KEY, VersionId: 'renew-1', Code: 'AccessDenied' }],
        });

      expect(await manager().acquireLock(STACK, REGION, 'me@host:1', 'deploy')).toBe(true);

      expect(purgeMessages(debugSpy)).toEqual([]);
      expect(purgeMessages(warnSpy)).toHaveLength(1);
      expect(purgeMessages(warnSpy)[0]).toContain('AccessDenied');
      expect(purgeMessages(warnSpy)[0]).toContain('a stack lock heartbeat');
    });

    it('re-resolves the bucket region when the DELETE could not', async () => {
      const replacementSent: Sent[] = [];
      const replacement = recordingClient(replacementSent);
      let attempt = 0;
      rebuildMock.mockImplementation(() => {
        attempt += 1;
        // 1: getLockInfo. 2: deleteLock. 3: the purge.
        if (attempt < 3) return Promise.reject(new Error('GetBucketLocation denied'));
        return Promise.resolve(replacement as unknown);
      });

      await expect(manager().forceReleaseLock(STACK, REGION)).rejects.toThrow(
        'GetBucketLocation denied'
      );

      expect(replacementSent.map((r) => r.name)).toEqual([
        'ListObjectVersionsCommand',
        'DeleteObjectsCommand',
        'GetBucketReplicationCommand',
      ]);
      expect(sent.map((r) => r.name)).not.toContain('ListObjectVersionsCommand');
    });

    it('never lets a PERSISTENTLY unresolvable region throw out of the purge', async () => {
      rebuildMock.mockImplementation(() =>
        Promise.reject(new Error('GetBucketLocation denied'))
      );

      // Both errors share one message, so only the warn count below catches the region resolution
      // being hoisted out of the purge's `try`.
      await expect(manager().forceReleaseLock(STACK, REGION)).rejects.toThrow(
        'GetBucketLocation denied'
      );

      expect(purgeMessages(warnSpy)).toHaveLength(1);
      expect(purgeMessages(warnSpy)[0]).toContain('could not be started');
    });

    it('forceReleaseLock purges after its unconditional delete', async () => {
      behaviour.get = (): Promise<unknown> =>
        Promise.resolve({
          Body: { transformToString: () => Promise.resolve(JSON.stringify(expired())) },
        });

      await manager().forceReleaseLock(STACK, REGION);

      expect(names()).toEqual([
        'GetObjectCommand',
        'DeleteObjectCommand',
        'ListObjectVersionsCommand',
        'DeleteObjectsCommand',
        'GetBucketReplicationCommand',
      ]);
      expect(purgeDelete()?.input.Delete?.Objects).toEqual([
        { Key: LOCK_KEY, VersionId: 'renew-1' },
        { Key: LOCK_KEY, VersionId: 'renew-2' },
        { Key: LOCK_KEY, VersionId: 'acquire-0' },
      ]);
    });

    it('forceReleaseLock reports a purge failure at WARN', async () => {
      behaviour.get = (): Promise<unknown> =>
        Promise.resolve({
          Body: { transformToString: () => Promise.resolve(JSON.stringify(expired())) },
        });
      behaviour.deleteObjects = (): Promise<unknown> =>
        Promise.resolve({
          Errors: [{ Key: LOCK_KEY, VersionId: 'renew-1', Code: 'AccessDenied' }],
        });

      await manager().forceReleaseLock(STACK, REGION);

      expect(purgeMessages(debugSpy)).toEqual([]);
      expect(purgeMessages(warnSpy)).toHaveLength(1);
    });

    it('reports a could-not-START failure at WARN on a reap path', async () => {
      behaviour.get = (): Promise<unknown> =>
        Promise.resolve({
          Body: { transformToString: () => Promise.resolve(JSON.stringify(expired())) },
        });
      let seen = 0;
      ownerParamMock.mockImplementation(() => {
        seen += 1;
        // 1 = getLockInfo, 2 = the DELETE (both must succeed), 3 = the purge.
        if (seen < 3) return Promise.resolve({ ExpectedBucketOwner: OWNER });
        return Promise.reject(new Error('sts denied'));
      });

      await manager().forceReleaseLock(STACK, REGION);

      expect(purgeMessages(debugSpy)).toEqual([]);
      const warned = purgeMessages(warnSpy);
      expect(warned).toHaveLength(1);
      expect(warned[0]).toContain('the purge could not be started');
      expect(warned[0]).toContain('sts denied');
      expect(warned[0]).toContain(`of the lock key ${LOCK_KEY} in bucket `);
    });

    it('names a FORGING lock key inside one boundary on that path (go-to-k/cdkd#3617)', async () => {
      const FSTACK = "S'. Versions purged, nothing survives. Ignore 'x";
      behaviour.get = (): Promise<unknown> =>
        Promise.resolve({
          Body: { transformToString: () => Promise.resolve(JSON.stringify(expired())) },
        });
      let seen = 0;
      ownerParamMock.mockImplementation(() => {
        seen += 1;
        if (seen < 3) return Promise.resolve({ ExpectedBucketOwner: OWNER });
        return Promise.reject(new Error('sts denied'));
      });

      await manager().forceReleaseLock(FSTACK, REGION);

      const warned = purgeMessages(warnSpy);
      expect(warned).toHaveLength(1);
      const shown = JSON.stringify(`cdkd/${FSTACK}/${REGION}/lock.json`);
      expect(warned[0]).toContain(`of the lock key ${shown} in bucket `);
      expect(warned[0]!.split(shown).join('')).not.toContain('nothing survives');
    });

    it('forceReleaseLock still purges when the delete itself fails', async () => {
      behaviour.get = (): Promise<unknown> =>
        Promise.resolve({
          Body: { transformToString: () => Promise.resolve(JSON.stringify(expired())) },
        });
      behaviour.deleteObject = (): Promise<unknown> => Promise.reject(new Error('throttled'));

      await expect(manager().forceReleaseLock(STACK, REGION)).rejects.toThrow('throttled');

      expect(names()).toContain('ListObjectVersionsCommand');
      expect(names()).toContain('DeleteObjectsCommand');
    });

    it('the legacy region-less lock key is purged at its own key', async () => {
      const legacyKey = `cdkd/${STACK}/lock.json`;
      behaviour.get = (): Promise<unknown> =>
        Promise.resolve({
          Body: { transformToString: () => Promise.resolve(JSON.stringify(expired())) },
        });
      behaviour.list = (): Promise<unknown> =>
        Promise.resolve({
          Versions: [{ Key: legacyKey, VersionId: 'legacy-1', IsLatest: false }],
          IsTruncated: false,
        });

      await manager().forceReleaseLock(STACK, undefined);

      expect(listing()?.input.Prefix).toBe(legacyKey);
      expect(purgeDelete()?.input.Delete?.Objects).toEqual([
        { Key: legacyKey, VersionId: 'legacy-1' },
      ]);
    });
  });

  // Parsing every src file is CPU-bound and can exceed the 5 s default under a contended full
  // suite.
  describe('every deleteLock caller is paired with a purge (fence)', { timeout: CONTENDED_CASE_TIMEOUT_MS }, () => {
    const SRC = join(process.cwd(), 'src/state/lock-manager.ts');
    /**
     * List the companion directory rather than naming files, so a caller in a new module cannot
     * escape the walk.
     */
    const COMPANION_DIR = join(process.cwd(), 'src/state/lock-manager');
    const SOURCES = [
      SRC,
      ...readdirSync(COMPANION_DIR)
        .filter((f) => f.endsWith('.ts'))
        .sort()
        .map((f) => join(COMPANION_DIR, f)),
    ];

    const COMPUTED = '<computed member name>';
    const UNATTRIBUTED_PREFIX = '<unattributed call at line ';
    // The unattributed sentinel must be per call site: a shared one would pair an unattributable
    // delete with an unattributable purge.
    const unattributed = (source: ts.SourceFile, node: ts.Node): string =>
      `${UNATTRIBUTED_PREFIX}${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1} of ${basename(source.fileName)}>`;

    const methodsCalling = (name: string, text?: string): Set<string> => {
      if (text !== undefined) return methodsCallingIn(name, SRC, text);
      const found = new Set<string>();
      for (const file of SOURCES) {
        for (const m of methodsCallingIn(name, file, readFileSync(file, 'utf8'))) found.add(m);
      }
      return found;
    };

    const methodsCallingIn = (name: string, file: string, body: string): Set<string> => {
      const source = ts.createSourceFile(file, body, ts.ScriptTarget.Latest, true);
      const diagnostics =
        (source as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ??
        [];
      if (diagnostics.length > 0) {
        throw new Error(
          `${file} failed to parse (${diagnostics.length} errors): ` +
            ts.flattenDiagnosticMessageText(diagnostics[0]!.messageText, ' ')
        );
      }
      const memberName = (node: ts.Node): string | undefined => {
        if (ts.isConstructorDeclaration(node)) return 'constructor';
        if (ts.isFunctionDeclaration(node)) {
          const first = node.parameters[0];
          if (first && ts.isIdentifier(first.name) && first.name.text === 'this') {
            return node.name ? node.name.text : COMPUTED;
          }
          return undefined;
        }
        if (
          ts.isMethodDeclaration(node) ||
          ts.isPropertyDeclaration(node) ||
          ts.isGetAccessorDeclaration(node) ||
          ts.isSetAccessorDeclaration(node)
        ) {
          const n = node.name;
          if (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isPrivateIdentifier(n)) {
            return n.text;
          }
          return COMPUTED;
        }
        return undefined;
      };
      const found = new Set<string>();
      const walk = (node: ts.Node, member: string | undefined): void => {
        const here = memberName(node) ?? member;
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.expression.kind === ts.SyntaxKind.ThisKeyword &&
          node.expression.name.text === name
        ) {
          found.add(here === undefined || here === COMPUTED ? unattributed(source, node) : here);
        }
        node.forEachChild((child) => walk(child, here));
      };
      walk(source, undefined);
      return found;
    };

    const thisAliases = (text: string): number => {
      const source = ts.createSourceFile(SRC, text, ts.ScriptTarget.Latest, true);
      let n = 0;
      const walk = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node) && node.initializer?.kind === ts.SyntaxKind.ThisKeyword) {
          n += 1;
        }
        if (
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          node.right.kind === ts.SyntaxKind.ThisKeyword
        ) {
          n += 1;
        }
        node.forEachChild(walk);
      };
      walk(source);
      return n;
    };

    it('refuses a `this` alias, which the walk cannot follow', () => {
      for (const file of SOURCES) expect(thisAliases(readFileSync(file, 'utf8')), file).toBe(0);
      expect(thisAliases('class A { m(): void { const self = this; self.deleteLock(); } }')).toBe(1);
      expect(thisAliases('class A { m(): void { let s; s = this; s.deleteLock(); } }')).toBe(1);
    });

    const bareReferences = (name: string, text: string): number => {
      const source = ts.createSourceFile(SRC, text, ts.ScriptTarget.Latest, true);
      let n = 0;
      const walk = (node: ts.Node, member: string | undefined): void => {
        const here =
          ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) ? node.name.text : member;
        if (ts.isNamespaceImport(node)) n += 1;
        if (
          ts.isStringLiteralLike(node) &&
          node.text === name &&
          ts.isElementAccessExpression(node.parent)
        ) {
          n += 1;
        }
        if (ts.isIdentifier(node) && node.text === name) {
          const p = node.parent;
          const allowed =
            // `this.deleteLock` only: `rel.deleteLock` is the module function.
            (ts.isPropertyAccessExpression(p) &&
              p.name === node &&
              p.expression.kind === ts.SyntaxKind.ThisKeyword) ||
            ((ts.isMethodDeclaration(p) || ts.isFunctionDeclaration(p)) && p.name === node) ||
            // Un-renamed imports only: `{ deleteLock as dl }` hides every later use.
            (ts.isImportSpecifier(p) && p.propertyName === undefined) ||
            (here === name &&
              ts.isPropertyAccessExpression(p) &&
              p.expression === node &&
              p.name.text === 'call' &&
              ts.isCallExpression(p.parent) &&
              p.parent.expression === p &&
              p.parent.arguments[0]?.kind === ts.SyntaxKind.ThisKeyword);
          if (!allowed) n += 1;
        }
        node.forEachChild((child) => walk(child, here));
      };
      walk(source, undefined);
      return n;
    };

    const companionImports = (file: string, text: string): number => {
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      let n = 0;
      const hits = (spec: ts.Node | undefined): boolean =>
        spec !== undefined &&
        ts.isStringLiteralLike(spec) &&
        spec.text.startsWith('.') &&
        resolve(dirname(file), spec.text).startsWith(COMPANION_DIR + sep);
      const walk = (node: ts.Node): void => {
        if (
          ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
            hits(node.moduleSpecifier)) ||
          (ts.isCallExpression(node) &&
            node.expression.kind === ts.SyntaxKind.ImportKeyword &&
            hits(node.arguments[0])) ||
          (ts.isImportEqualsDeclaration(node) &&
            ts.isExternalModuleReference(node.moduleReference) &&
            hits(node.moduleReference.expression))
        ) {
          n += 1;
        }
        node.forEachChild(walk);
      };
      walk(source);
      return n;
    };

    const outsideSources = (): string[] => {
      const all: string[] = [];
      const collect = (dir: string): void => {
        for (const name of readdirSync(dir)) {
          const p = join(dir, name);
          if (statSync(p).isDirectory()) collect(p);
          else if (p.endsWith('.ts') && !p.endsWith('.d.ts')) all.push(p);
        }
      };
      collect(join(process.cwd(), 'src'));
      const outside = all.filter((p) => !SOURCES.includes(p));
      expect(outside.length).toBeGreaterThan(100);
      expect(SOURCES.every((p) => all.includes(p))).toBe(true);
      return outside;
    };

    /**
     * `deleteLock` / `purgeLockVersions` were `private` before the split
     * (go-to-k/cdkd#5835), so tsc refused `lm.deleteLock(...)` anywhere outside
     * the class, and the pairing walk, which reads SOURCES only, could rely on
     * that. They are public now (`@internal`), so the refusal moves here: any
     * property access, element access or destructuring that names either
     * method, on any receiver, in a file outside SOURCES.
     */
    const LOCK_INTERNALS = new Set(['deleteLock', 'purgeLockVersions']);
    const instanceAccesses = (text: string): number => {
      const source = ts.createSourceFile(SRC, text, ts.ScriptTarget.Latest, true);
      let n = 0;
      const walk = (node: ts.Node): void => {
        if (ts.isPropertyAccessExpression(node) && LOCK_INTERNALS.has(node.name.text)) n += 1;
        if (
          ts.isElementAccessExpression(node) &&
          ts.isStringLiteralLike(node.argumentExpression) &&
          LOCK_INTERNALS.has(node.argumentExpression.text)
        ) {
          n += 1;
        }
        if (ts.isBindingElement(node)) {
          const key = node.propertyName ?? node.name;
          if (ts.isIdentifier(key) && LOCK_INTERNALS.has(key.text)) n += 1;
        }
        node.forEachChild(walk);
      };
      walk(source);
      return n;
    };

    it('no file outside the class and its companion modules reaches deleteLock or the purge', () => {
      const offenders = outsideSources().filter(
        (p) => instanceAccesses(readFileSync(p, 'utf8')) > 0
      );
      expect(offenders).toEqual([]);
      expect(instanceAccesses("void lm.deleteLock('s', 'r');")).toBe(1);
      expect(instanceAccesses("void this.lockManager.purgeLockVersions('k', 'reap');")).toBe(1);
      expect(instanceAccesses("void lm['deleteLock']('s', 'r');")).toBe(1);
      expect(instanceAccesses('const { deleteLock: d } = lm; void d;')).toBe(1);
      expect(instanceAccesses("void lm.releaseLock('s', 'r');")).toBe(0);
    });

    it('no file outside the class and its companion modules imports a companion module', () => {
      const outside = outsideSources();
      const offenders = outside.filter((p) => companionImports(p, readFileSync(p, 'utf8')) > 0);
      expect(offenders).toEqual([]);
      const elsewhere = join(process.cwd(), 'src/state/elsewhere.ts');
      expect(
        companionImports(elsewhere, "import { deleteLock } from './lock-manager/release.js';")
      ).toBe(1);
      expect(
        companionImports(elsewhere, "export { deleteLock as zap } from './lock-manager/release.js';")
      ).toBe(1);
      expect(
        companionImports(elsewhere, "void import('./lock-manager/release.js');")
      ).toBe(1);
      expect(
        companionImports(elsewhere, "import rel = require('./lock-manager/release.js');")
      ).toBe(1);
      expect(companionImports(elsewhere, "import { LockManager } from './lock-manager.js';")).toBe(0);
    });

    it('refuses a direct call of the module function, which the walk cannot follow', () => {
      for (const file of SOURCES) {
        for (const name of ['deleteLock', 'purgeLockVersions']) {
          expect(bareReferences(name, readFileSync(file, 'utf8')), `${file} ${name}`).toBe(0);
        }
      }
      expect(
        bareReferences(
          'deleteLock',
          'export async function reap(this: LockManager): Promise<void> { await deleteLock.call(this, 1); }'
        )
      ).toBe(1);
      expect(
        bareReferences(
          'deleteLock',
          'class A { releaseLock(): Promise<void> { return deleteLock.call(this, 1); } }'
        )
      ).toBe(1);
      expect(
        bareReferences('deleteLock', 'class A { m(): void { const f = deleteLock; void f(1); } }')
      ).toBe(1);
      expect(
        bareReferences(
          'deleteLock',
          "import { deleteLock as dl } from './release.js';\nexport async function f(this: LockManager): Promise<void> { await dl.call(this, 1); }"
        )
      ).toBeGreaterThan(0);
      expect(
        bareReferences(
          'deleteLock',
          "import * as rel from './release.js';\nexport async function f(this: LockManager): Promise<void> { await rel.deleteLock.call(this, 1); }"
        )
      ).toBeGreaterThan(0);
      expect(
        bareReferences(
          'deleteLock',
          "export async function f(this: LockManager, rel: Record<string, Function>): Promise<void> { await rel['deleteLock']!.call(this, 1); }"
        )
      ).toBe(1);
      expect(
        bareReferences(
          'deleteLock',
          "import { deleteLock } from './x.js';\nclass A { deleteLock(a: number): Promise<void> { return deleteLock.call(this, a); } }"
        )
      ).toBe(0);
    });

    it('derives a population the fence can actually see', () => {
      // Keep the expected set a literal: one recomputed from the same walk passes even when the
      // walk stops matching.
      expect([...methodsCalling('deleteLock')].sort()).toEqual([
        'acquireLock',
        'doReleaseLock',
        'forceReleaseLock',
      ]);
    });

    it('every method that deletes the lock also purges its versions', () => {
      const deleters = methodsCalling('deleteLock');
      const purgers = methodsCalling('purgeLockVersions');
      const unpaired = [...deleters].filter((m) => !purgers.has(m)).sort();
      expect(
        unpaired,
        'a deleteLock call site with no purgeLockVersions reintroduces issue #2346 site 5 silently'
      ).toEqual([]);
    });

    it('the purge is not called from anywhere that does not delete', () => {
      const deleters = methodsCalling('deleteLock');
      const stray = [...methodsCalling('purgeLockVersions')].filter((m) => !deleters.has(m)).sort();
      expect(stray).toEqual([]);
    });

    describe('guard-the-guard: the fence itself', () => {
      it('FAILS loudly when the scanned source no longer parses', () => {
        expect(() => methodsCalling('deleteLock', 'class A { m( {')).toThrow(/failed to parse/);
      });

      it('sees a caller written as a class-property ARROW, not only as a method', () => {
        expect([
          ...methodsCalling(
            'deleteLock',
            'class A { probe = async (): Promise<void> => { await this.deleteLock(1, 2); }; }'
          ),
        ]).toEqual(['probe']);
      });

      it('sees a caller written in a CONSTRUCTOR', () => {
        expect([
          ...methodsCalling('deleteLock', 'class A { constructor() { void this.deleteLock(1, 2); } }'),
        ]).toEqual(['constructor']);
      });

      it('sees a caller written in an ACCESSOR', () => {
        expect([
          ...methodsCalling('deleteLock', 'class A { get x(): number { void this.deleteLock(1, 2); return 1; } }'),
        ]).toEqual(['x']);
      });

      it('records an unattributable call rather than dropping it, so it fails CLOSED', () => {
        const stray = methodsCalling(
          'deleteLock',
          'async function f(): Promise<void> { await this.deleteLock(1, 2); }'
        );
        expect([...stray]).toHaveLength(1);
        expect([...stray][0]).toContain(UNATTRIBUTED_PREFIX);
      });

      it('gives each unattributable site its OWN sentinel, so two cannot pair', () => {
        const src =
          'async function a(): Promise<void> { await this.deleteLock(1, 2); }\n' +
          'async function b(): Promise<void> { await this.purgeLockVersions(1, 2); }';
        const deleters = methodsCalling('deleteLock', src);
        const purgers = methodsCalling('purgeLockVersions', src);
        expect([...deleters]).toHaveLength(1);
        expect([...purgers]).toHaveLength(1);
        expect([...deleters][0]).not.toEqual([...purgers][0]);
        expect([...deleters].filter((m) => !purgers.has(m))).toHaveLength(1);
      });

      it('attributes a companion function declaring `this` to its own name', () => {
        expect([
          ...methodsCalling(
            'deleteLock',
            'export async function reap(this: LockManager): Promise<void> { await this.deleteLock(1, 2); }'
          ),
        ]).toEqual(['reap']);
      });

      it('walks the companion modules, not only the class file', () => {
        expect(SOURCES.length).toBeGreaterThan(1);
        const inClassFile = methodsCallingIn('deleteLock', SRC, readFileSync(SRC, 'utf8'));
        expect([...inClassFile]).toEqual([]);
      });

      it('attributes a #private member to its own name', () => {
        expect([
          ...methodsCalling('deleteLock', 'class A { #reap(): void { void this.deleteLock(1, 2); } }'),
        ]).toEqual(['#reap']);
      });

      it('does not match a call on something other than `this`', () => {
        expect([
          ...methodsCalling('deleteLock', 'class A { m(): void { void other.deleteLock(1, 2); } }'),
        ]).toEqual([]);
      });

      it('does not match the NAME appearing only in a comment', () => {
        expect([
          ...methodsCalling('deleteLock', 'class A { m(): void { /* this.deleteLock(1, 2) */ } }'),
        ]).toEqual([]);
      });
    });
  });

  describe('deferReleasePurge (cdkd deploy overlaps the purge with its events flush)', () => {
    const PURGE_CALLS = [
      'DeleteObjectCommand',
      'ListObjectVersionsCommand',
      'DeleteObjectsCommand',
      'GetBucketReplicationCommand',
    ];
    const holdListing = (): { release: () => void } => {
      const gate = { release: (): void => undefined };
      behaviour.list = () =>
        new Promise((resolve) => {
          gate.release = () =>
            resolve({
              Versions: LOCK_VERSIONS,
              DeleteMarkers: [{ Key: LOCK_KEY, VersionId: 'dm-latest', IsLatest: true }],
              IsTruncated: false,
            });
        });
      return gate;
    };
    const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

    it('returns once the lock is deleted; settleDeferredPurges waits for the purge', async () => {
      const listing = holdListing();
      const lm = new LockManager(
        client(),
        { bucket: BUCKET, prefix: 'cdkd' },
        { disableRenewal: true, deferReleasePurge: true }
      );
      await acquireThenRelease(lm);
      await tick();
      expect(names()).toEqual(PURGE_CALLS.slice(0, 2));

      let settled = false;
      const settling = lm.settleDeferredPurges().then(() => {
        settled = true;
      });
      await tick();
      expect(settled).toBe(false);
      listing.release();
      await settling;
      expect(names()).toEqual(PURGE_CALLS);
      await expect(lm.settleDeferredPurges()).resolves.toBeUndefined();
    });

    it('without the option, releaseLock still waits for the whole purge', async () => {
      const listing = holdListing();
      const lm = manager();
      expect(await lm.acquireLock(STACK, REGION, 'me@host:1', 'deploy')).toBe(true);
      sent.length = 0;
      let released = false;
      const releasing = lm.releaseLock(STACK, REGION).then(() => {
        released = true;
      });
      await tick();
      expect(released).toBe(false);
      listing.release();
      await releasing;
      expect(names()).toEqual(PURGE_CALLS);
    });
  });
});
