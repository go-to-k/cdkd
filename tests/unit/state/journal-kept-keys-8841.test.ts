/**
 * go-to-k/cdkd#8841 (Codex M86): a journal write never drops the last record of a Retain-kept
 * access key: the key goes to that stack's retained.json first, and a failed write keeps the journal.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { RetainedResource } from '../../../src/state/s3-state-backend.js';
import {
  stackRecordsAccessKey,
  withStackAccessKeys,
} from '../../../src/deployment/stack-access-keys.js';

const KEY = 'AWS::IAM::AccessKey';
const seg = (failedOperations: unknown[], timestamp = 1) => ({
  timestamp,
  reason: 'no-rollback-failure',
  initialDeploy: false,
  operations: [],
  failedOperations,
});
const keyOp = (logicalId: string, physicalId: string, deletionPolicy = 'Retain') => ({
  logicalId,
  changeType: 'CREATE',
  resourceType: KEY,
  physicalId,
  deletionPolicy,
  physicalIdRecoveredFromError: false,
});
const queueOp = (logicalId: string) => ({
  logicalId,
  changeType: 'CREATE',
  resourceType: 'AWS::SQS::Queue',
  physicalId: 'q-url',
  deletionPolicy: 'Retain',
});

function fakeBackend(journal: unknown, retained: RetainedResource[] = [], failRetained = false) {
  const calls: string[] = [];
  const store = { journal: journal === null ? null : JSON.stringify(journal), retained };
  const b = Object.create(S3StateBackend.prototype) as S3StateBackend & { calls: string[] };
  Object.assign(b, {
    calls,
    config: { bucket: 'b', prefix: 'cdkd' },
    journalTouches: new Map(),
    journalsReadAbsent: new Set(),
    bodyVerdicts: new Map(),
    bodyGenerations: new Map(),
    logger: { warn: vi.fn(), debug: vi.fn() },
    getRawObject: vi.fn(async (key: string) => {
      calls.push(`get:${key.split('/').pop()}`);
      return key.endsWith('rollback-journal.json') ? store.journal : null;
    }),
    putRawObject: vi.fn(async (key: string, body: string) => {
      calls.push(`put:${key.split('/').pop()}`);
      store.journal = body;
    }),
    loadRetainedRecord: vi.fn(async (stack: string) => {
      calls.push(`loadRetained:${stack}`);
      return store.retained;
    }),
    saveRetainedResources: vi.fn(async (stack: string, _r: string, entries: RetainedResource[]) => {
      calls.push(`saveRetained:${stack}`);
      if (failRetained) throw new Error('AccessDenied');
      store.retained = entries;
    }),
    ensureRetainedTombstone: vi.fn(async () => undefined),
    ensureClientForBucket: vi.fn(async () => undefined),
    ownerParam: vi.fn(async () => ({})),
    purgeNoncurrentVersions: vi.fn(async () => undefined),
    s3Client: {
      send: vi.fn(async () => {
        calls.push('delete:rollback-journal.json');
        store.journal = null;
        return {};
      }),
    },
  });
  return { b, calls, store };
}

const journalOf = (...segments: unknown[]) => ({
  journalVersion: 1,
  stackName: 'S',
  region: 'us-east-1',
  segments,
});

describe('a journal write keeps a Retain key it drops', () => {
  it('records the key in the stack retained.json before the PUT that drops it', async () => {
    const { b, calls, store } = fakeBackend(
      journalOf(seg([keyOp('Key', 'AKIAJOURNALEXAMPLE'), queueOp('Q')])),
      [{ logicalId: 'Q', resourceType: 'AWS::SQS::Queue', physicalId: 'q-url' }]
    );
    await withStackAccessKeys(false, async () => {
      expect(await b.dropRollbackJournalFailedOperations('S', 'us-east-1', () => true)).toBe(2);
      // The operation's later deletes see it at once.
      expect(stackRecordsAccessKey('AKIAJOURNALEXAMPLE')).toBe(true);
    });
    expect(calls.filter((c) => !c.startsWith('get:'))).toEqual([
      'loadRetained:S',
      'saveRetained:S',
      'put:rollback-journal.json',
    ]);
    expect(store.retained).toEqual([
      { logicalId: 'Q', resourceType: 'AWS::SQS::Queue', physicalId: 'q-url' },
      { logicalId: 'Key', resourceType: KEY, physicalId: 'AKIAJOURNALEXAMPLE' },
    ]);
  });

  it('a failed retained write leaves the journal untouched', async () => {
    const before = journalOf(seg([keyOp('Key', 'AKIAJOURNALEXAMPLE')]));
    const { b, calls, store } = fakeBackend(before, [], true);
    await expect(b.dropRollbackJournalFailedOperations('S', 'us-east-1', () => true)).rejects.toThrow(
      /AKIAJOURNALEXAMPLE/
    );
    expect(calls).not.toContain('put:rollback-journal.json');
    expect(JSON.parse(store.journal!)).toEqual(before);
  });

  it('every remover keeps it: rewrite, set, reduce, pop, drop segments and delete', async () => {
    const run: Array<[string, (b: S3StateBackend) => Promise<unknown>]> = [
      ['rewrite', (b) => b.rewriteRollbackJournalFailedOperations('S', 'us-east-1', () => null)],
      ['set', (b) => b.setRollbackJournalFailedOperations('S', 'us-east-1', [])],
      ['reduce', (b) => b.reduceRollbackJournalToFailedOperations('S', 'us-east-1', () => false)],
      ['pop', (b) => b.popRollbackJournalSegment('S', 'us-east-1')],
      ['dropSegments', (b) => b.dropRollbackJournalSegments('S', 'us-east-1', () => true)],
      ['delete', (b) => b.deleteRollbackJournal('S', 'us-east-1')],
    ];
    for (const [name, call] of run) {
      const { b, calls, store } = fakeBackend(journalOf(seg([keyOp('Key', 'AKIAJOURNALEXAMPLE')])));
      await call(b);
      expect(store.retained.map((e) => e.physicalId), name).toEqual(['AKIAJOURNALEXAMPLE']);
      const saved = calls.indexOf('saveRetained:S');
      const written = calls.findIndex((c) => c.startsWith('put:') || c.startsWith('delete:'));
      expect(saved, name).toBeGreaterThanOrEqual(0);
      expect(saved, name).toBeLessThan(written);
    }
  });

  it('writes nothing more for a journal holding no Retain key, nor for a key it keeps', async () => {
    for (const ops of [
      [keyOp('Key', 'AKIADELETEEXAMPLE', 'Delete'), queueOp('Q')],
      [{ logicalId: 'Key', changeType: 'CREATE', resourceType: KEY, deletionPolicy: 'Retain' }],
    ]) {
      const { b, calls } = fakeBackend(journalOf(seg(ops)));
      await b.dropRollbackJournalFailedOperations('S', 'us-east-1', () => true);
      expect(calls.filter((c) => c.includes('Retained'))).toEqual([]);
    }
    const { b, calls } = fakeBackend(
      journalOf(seg([keyOp('Key', 'AKIAJOURNALEXAMPLE')]), seg([queueOp('Q')], 2))
    );
    await b.popRollbackJournalSegment('S', 'us-east-1');
    expect(calls.filter((c) => c.includes('Retained'))).toEqual([]);
  });

  it('a delete after the journal read absent reads nothing', async () => {
    const { b, calls } = fakeBackend(null);
    expect(await b.loadRollbackJournal('S', 'us-east-1')).toBeNull();
    calls.length = 0;
    await b.deleteRollbackJournal('S', 'us-east-1');
    expect(calls).toEqual(['delete:rollback-journal.json']);
  });

  it.each([
    ['not JSON', `{not json ${KEY}`],
    ['an unknown version', JSON.stringify({ journalVersion: 99, segments: [], note: KEY })],
    ['a policy the parser refuses', JSON.stringify(journalOf(seg([keyOp('K', 'AKIAKEPTEXAMPLE', 'Retain ')])))],
  ])('a journal naming the key type but holding %s is not deleted: its keys cannot be told', async (_l, body) => {
    const { b, store, calls } = fakeBackend(null);
    store.journal = body;
    await expect(b.deleteRollbackJournal('S', 'us-east-1')).rejects.toThrow(/nothing was removed/);
    expect(calls).toEqual(['get:rollback-journal.json']);
  });

  // Main deletes a corrupt journal on purpose (settle, nested child); one naming no key still goes.
  it.each([
    ['not JSON', '{not json'],
    ['an unknown version', JSON.stringify({ journalVersion: 99, segments: [] })],
  ])('a journal holding %s that never names the key type is deleted as on main', async (_l, body) => {
    const { b, store, calls } = fakeBackend(null);
    store.journal = body;
    await b.deleteRollbackJournal('S', 'us-east-1');
    expect(calls).toEqual(['get:rollback-journal.json', 'delete:rollback-journal.json']);
  });

  it('a delete after a read that named no key reads nothing more', async () => {
    const { b, calls } = fakeBackend(journalOf(seg([queueOp('Q')])));
    await b.loadRollbackJournal('S', 'us-east-1');
    await b.deleteRollbackJournal('S', 'us-east-1');
    expect(calls).toEqual(['get:rollback-journal.json', 'delete:rollback-journal.json']);
  });
});
