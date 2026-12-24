/**
 * go-to-k/cdkd#8841: every primitive that removes a record of a kept access key (deleteState,
 * deleteRollbackJournal, saveRetainedResources) carries the key to retained.json first, refuses
 * when it cannot read or write, and skips that only for an explicit forget.
 */
import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { describe, expect, it, vi } from 'vite-plus/test';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { LockManager } from '../../../src/state/lock-manager.js';
import {
  keptAccessKeyWriter,
  recordRetainedForReadoption,
} from '../../../src/deployment/retained-readoption.js';
import { removeExportedStackRecord } from '../../../src/cli/commands/export/per-stack-plan.js';
import {
  bucketKeyRecords,
} from '../../../src/deployment/stack-access-keys.js';
import {
  refuseUnsettledKeyHolds,
  unsettledKeyHolds,
} from '../../../src/deployment/unsettled-key-holds.js';
import { recordImportOnRollbackJournal } from '../../../src/cli/commands/import/stack-state.js';
import { JournalS3, type Proc } from './_journal-s3.js';

vi.mock('../../../src/utils/logger.js', () => {
  const l: Record<string, unknown> = {};
  Object.assign(l, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  });
  return { getLogger: () => l };
});

vi.mock('../../../src/utils/aws-region-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));

const KEY = 'AWS::IAM::AccessKey';
const STACK = 'S';
const REGION = 'us-east-1';
const STATE = `cdkd/${STACK}/${REGION}/state.json`;
const JOURNAL = `cdkd/${STACK}/${REGION}/rollback-journal.json`;
const RETAINED = `cdkd/${STACK}/${REGION}/retained.json`;
const quiet = { warn: vi.fn(), debug: vi.fn(), info: vi.fn() };

function world(failPutOf?: string, landThenFailPutOf?: string) {
  const s3 = new JournalS3(() => undefined);
  const proc: Proc = { id: 'p', dead: false, deletesFailed: 0 };
  const client = s3.clientFor(proc);
  const sent: string[] = [];
  const held = new Map<string, { gate: Promise<void>; onSent: () => void }>();
  /** The next GET of `key` reads S3 when sent but answers only once `release` runs. */
  const holdNextGetOf = (key: string) => {
    let release!: () => void;
    let onSent!: () => void;
    const sentGet = new Promise<void>((r) => (onSent = r));
    held.set(key, { gate: new Promise<void>((r) => (release = r)), onSent });
    return { release, sentGet };
  };
  const send = client.send.bind(client) as (c: unknown) => Promise<unknown>;
  (client as unknown as { send: (c: unknown) => Promise<unknown> }).send = (command) => {
    const c = command as { constructor: { name: string }; input: { Key?: string } };
    sent.push(`${c.constructor.name}:${String(c.input.Key ?? '')}`);
    if (command instanceof PutObjectCommand && failPutOf && String(c.input.Key).endsWith(failPutOf)) {
      return Promise.reject(Object.assign(new Error('AccessDenied'), { name: 'AccessDenied' }));
    }
    if (command instanceof PutObjectCommand && landThenFailPutOf && String(c.input.Key).endsWith(landThenFailPutOf)) {
      return send(command).then(() => Promise.reject(Object.assign(new Error('socket hang up'), { name: 'TimeoutError' })));
    }
    const hold = command instanceof GetObjectCommand ? held.get(String(c.input.Key)) : undefined;
    if (hold === undefined) return send(command);
    held.delete(String(c.input.Key));
    hold.onSent();
    const gate = hold.gate;
    const answer = send(command).then(
      (v) => ({ v }),
      (e: unknown) => ({ e })
    );
    return gate.then(() => answer).then((r) => ('e' in r ? Promise.reject(r.e) : r.v));
  };
  const config = { bucket: `kept-${Math.random().toString(36).slice(2)}`, prefix: 'cdkd' };
  const backend = new S3StateBackend(client as S3Client, config);
  const lockManager = new LockManager(client as S3Client, config);
  const seed = (key: string, body: unknown) =>
    s3.objects.set(key, { body: typeof body === 'string' ? body : JSON.stringify(body), etag: 900, lastModified: 1 });
  const retained = () => {
    const body = s3.body(RETAINED);
    return body === undefined ? undefined : (JSON.parse(body) as { resources: Array<Record<string, unknown>> }).resources;
  };
  return { s3, backend, sent, seed, retained, holdNextGetOf, lockManager };
}

const state = (extra: Record<string, unknown> = {}) => ({
  version: 19,
  stackName: STACK,
  region: REGION,
  resources: {},
  outputs: {},
  lastModified: 1,
  ...extra,
});
const keyState = (physicalId: string) => ({ physicalId, resourceType: KEY, properties: {} });
const journal = (...failed: Array<[string, string, string?]>) => ({
  journalVersion: 1,
  segments: [
    {
      timestamp: 1,
      reason: 'no-rollback-failure',
      initialDeploy: false,
      operations: [],
      failedOperations: failed.map(([logicalId, physicalId, deletionPolicy = 'Retain']) => ({
        logicalId,
        changeType: 'CREATE',
        resourceType: KEY,
        physicalId,
        deletionPolicy,
        physicalIdRecoveredFromError: false,
      })),
    },
  ],
});

describe('deleteState keeps the kept keys of the record and journal it removes', () => {
  it('moves orphan, held and journal keys to retained.json, then removes both files', async () => {
    const w = world();
    w.seed(
      STATE,
      state({
        orphans: [{ logicalId: 'Old', orphanedAt: 1, state: keyState('AKIAORPHANEXAMPLE') }],
        supersededResources: [{ state: keyState('AKIAHELDEXAMPLE'), heldForCredentialReaders: {} }],
      })
    );
    // A journal Retain op of a logical id a later import displaced still counts.
    w.seed(JOURNAL, journal(['Displaced', 'AKIAJOURNALEXAMPLE']));
    await w.backend.deleteState(STACK, REGION);
    expect(w.s3.body(STATE)).toBeUndefined();
    expect(w.s3.body(JOURNAL)).toBeUndefined();
    expect(w.retained()).toHaveLength(3);
    expect(w.retained()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ logicalId: 'Old', physicalId: 'AKIAORPHANEXAMPLE' }),
        expect.objectContaining({ physicalId: 'AKIAHELDEXAMPLE', heldForCredentialReaders: true }),
        expect.objectContaining({ logicalId: 'Displaced', physicalId: 'AKIAJOURNALEXAMPLE' }),
      ])
    );
  });

  it.each([
    ['an unreadable journal naming the key type', () => `{not json ${KEY}`],
    ['a journal the parser refuses', () => journal(['K', 'AKIAJOURNALEXAMPLE', 'Retain '])],
  ])('refuses with %s and removes nothing', async (_l, body) => {
    const w = world();
    w.seed(STATE, state());
    w.seed(JOURNAL, body());
    await expect(w.backend.deleteState(STACK, REGION)).rejects.toThrow(/nothing was removed/);
    expect(w.s3.body(STATE)).toBeDefined();
    expect(w.s3.body(JOURNAL)).toBeDefined();
  });

  it('refuses when the key cannot be written, and removes nothing', async () => {
    const w = world('retained.json');
    w.seed(STATE, state());
    w.seed(JOURNAL, journal(['K', 'AKIAJOURNALEXAMPLE']));
    await expect(w.backend.deleteState(STACK, REGION)).rejects.toThrow(/AKIAJOURNALEXAMPLE|kept access key/);
    expect(w.s3.body(STATE)).toBeDefined();
    expect(w.s3.body(JOURNAL)).toBeDefined();
  });

  it('forgets them only when asked', async () => {
    const w = world();
    w.seed(STATE, state({ orphans: [{ logicalId: 'Old', orphanedAt: 1, state: keyState('AKIAORPHANEXAMPLE') }] }));
    w.seed(JOURNAL, journal(['K', 'AKIAJOURNALEXAMPLE']));
    await w.backend.deleteState(STACK, REGION, { forgetKeptKeys: true });
    expect(w.s3.body(STATE)).toBeUndefined();
    expect(w.retained()).toBeUndefined();
  });

  it.each([
    ['state record', STATE, () => '{not json', () => journal()],
    ['rollback journal', JOURNAL, () => state(), () => JSON.stringify({ journalVersion: 99, segments: [] })],
    ['state record with a blank type', STATE, () => state({ resources: { R: { physicalId: 'p', resourceType: ' ', properties: {} } } }), () => journal()],
  ])('a corrupt %s that never names the key type is removed, as on main', async (_l, _k, st, jr) => {
    const w = world();
    w.seed(STATE, st());
    w.seed(JOURNAL, jr());
    await w.backend.deleteState(STACK, REGION);
    expect(w.s3.body(STATE)).toBeUndefined();
    expect(w.s3.body(JOURNAL)).toBeUndefined();
    expect(w.retained()).toBeUndefined();
  });

  it('a key-less stack this process loaded costs no extra GET', async () => {
    const w = world();
    w.seed(STATE, state());
    w.seed(JOURNAL, journal());
    await w.backend.getState(STACK, REGION);
    await w.backend.loadRollbackJournal(STACK, REGION);
    w.sent.length = 0;
    await w.backend.deleteState(STACK, REGION);
    // Only the legacy-layout probe, as on main.
    expect(w.sent.filter((c) => c.startsWith(GetObjectCommand.name))).toEqual([
      `${GetObjectCommand.name}:cdkd/${STACK}/state.json`,
    ]);
  });

  it('a verdict recorded before this process took the lock forces a fresh read', async () => {
    const w = world();
    w.seed(STATE, state());
    w.seed(JOURNAL, journal());
    await w.backend.getState(STACK, REGION);
    await w.backend.loadRollbackJournal(STACK, REGION);
    // Another process journals a kept key before this one takes the lock.
    w.seed(JOURNAL, journal(['K', 'AKIAPRELOCKEXAMPLE']));
    expect(await w.lockManager.acquireLock(STACK, REGION)).toBe(true);
    w.sent.length = 0;
    await w.backend.deleteState(STACK, REGION);
    expect(w.sent.filter((c) => c === `${GetObjectCommand.name}:${JOURNAL}`)).toHaveLength(1);
    expect(w.sent.filter((c) => c === `${GetObjectCommand.name}:${STATE}`)).toHaveLength(1);
    expect(w.retained()).toEqual([expect.objectContaining({ physicalId: 'AKIAPRELOCKEXAMPLE' })]);
    await w.lockManager.releaseLock(STACK, REGION);
  });

  it('a verdict recorded under the lock is trusted: a key-less locked stack costs no extra GET', async () => {
    const w = world();
    w.seed(STATE, state());
    w.seed(JOURNAL, journal());
    expect(await w.lockManager.acquireLock(STACK, REGION)).toBe(true);
    await w.backend.getState(STACK, REGION);
    await w.backend.loadRollbackJournal(STACK, REGION);
    w.sent.length = 0;
    await w.backend.deleteState(STACK, REGION);
    expect(w.sent.filter((c) => c.startsWith(`${GetObjectCommand.name}:cdkd/${STACK}/${REGION}/`))).toEqual([]);
    await w.lockManager.releaseLock(STACK, REGION);
  });

  it('a stack whose loaded body named a key is read afresh: that read may predate the lock', async () => {
    const w = world();
    w.seed(STATE, state({ orphans: [{ logicalId: 'Old', orphanedAt: 1, state: keyState('AKIAORPHANEXAMPLE') }] }));
    w.seed(JOURNAL, journal());
    await w.backend.getState(STACK, REGION);
    await w.backend.loadRollbackJournal(STACK, REGION);
    // Another process journals a kept key after those reads; the state read named a key.
    w.seed(JOURNAL, journal(['K', 'AKIALATEEXAMPLE']));
    w.seed(STATE, state({ orphans: [{ logicalId: 'Old', orphanedAt: 1, state: keyState('AKIAORPHANEXAMPLE') }] }));
    w.sent.length = 0;
    await w.backend.deleteState(STACK, REGION);
    expect(w.sent.filter((c) => c.endsWith(`:${STATE}`) && c.startsWith(GetObjectCommand.name))).toHaveLength(1);
    expect(w.retained()!.map((e) => e['physicalId'])).toEqual(['AKIAORPHANEXAMPLE']);
  });

  it('a removal never remembers a body the bucket scan read', async () => {
    const w = world();
    w.seed(STATE, state({ orphans: [{ logicalId: 'Old', orphanedAt: 1, state: keyState('AKIAORPHANEXAMPLE') }] }));
    await bucketKeyRecords(w.backend)(new Set(['AKIAORPHANEXAMPLE']));
    expect(w.backend.bodyVerdicts.size).toBe(0);
  });

  it('an export removes a corrupt journal naming no key, as on main, and refuses one naming the type', async () => {
    const w = world();
    w.seed(STATE, state());
    w.seed(JOURNAL, '{not json');
    await removeExportedStackRecord(w.backend, STACK, REGION, quiet);
    expect(w.s3.body(JOURNAL)).toBeUndefined();
    const k = world();
    k.seed(STATE, state());
    k.seed(JOURNAL, `{not json ${KEY}`);
    await expect(removeExportedStackRecord(k.backend, STACK, REGION, quiet)).rejects.toThrow(/nothing was removed/);
    expect(k.s3.body(STATE)).toBeDefined();
  });

  // A read that began before this process's journal write and answered after it never stands in for it.
  it.each([
    ['the user-delete scan', (w: ReturnType<typeof world>) => bucketKeyRecords(w.backend)(new Set(['AKIAOTHEREXAMPLE']))],
    ['a journal load', (w: ReturnType<typeof world>) => w.backend.loadRollbackJournal(STACK, REGION)],
  ])('a journal delete keeps a key a write added while %s read the older body', async (_l, read) => {
    const w = world();
    w.seed(STATE, state());
    w.seed(JOURNAL, journal());
    await w.backend.loadRollbackJournal(STACK, REGION);
    const { release, sentGet } = w.holdNextGetOf(JOURNAL);
    const reading = read(w);
    await sentGet;
    await w.backend.appendRollbackJournalSegment(STACK, REGION, journal(['K', 'AKIARACEEXAMPLE']).segments[0] as never);
    release();
    await reading;
    await w.backend.deleteRollbackJournal(STACK, REGION);
    expect(w.retained()).toEqual([expect.objectContaining({ physicalId: 'AKIARACEEXAMPLE' })]);
  });

  it('an append that drops settled failed ops keeps a Retain key it drops', async () => {
    const w = world();
    w.seed(JOURNAL, journal(['K', 'AKIASETTLEDEXAMPLE']));
    await w.backend.appendRollbackJournalSegment(STACK, REGION, journal().segments[0] as never, () => true);
    expect(w.retained()).toEqual([expect.objectContaining({ logicalId: 'K', physicalId: 'AKIASETTLEDEXAMPLE' })]);
    expect(w.s3.body(JOURNAL)).not.toContain('AKIASETTLEDEXAMPLE');
    const f = world('retained.json');
    f.seed(JOURNAL, journal(['K', 'AKIASETTLEDEXAMPLE']));
    await expect(
      f.backend.appendRollbackJournalSegment(STACK, REGION, journal().segments[0] as never, () => true)
    ).rejects.toThrow();
    expect(f.s3.body(JOURNAL)).toContain('AKIASETTLEDEXAMPLE');
  });

  it('a delete after this process wrote a key-less journal reads nothing more', async () => {
    const w = world();
    await w.backend.appendRollbackJournalSegment(STACK, REGION, journal().segments[0] as never);
    w.sent.length = 0;
    await w.backend.deleteRollbackJournal(STACK, REGION);
    expect(w.sent.filter((c) => c.startsWith(GetObjectCommand.name))).toEqual([]);
    expect(w.s3.body(JOURNAL)).toBeUndefined();
  });

  it('a journal write whose outcome is unknown leaves no verdict for the delete to trust', async () => {
    const w = world(undefined, 'rollback-journal.json');
    w.seed(STATE, state());
    w.seed(JOURNAL, journal());
    await w.backend.loadRollbackJournal(STACK, REGION);
    await expect(
      w.backend.appendRollbackJournalSegment(STACK, REGION, journal(['K', 'AKIALANDEDEXAMPLE']).segments[0] as never)
    ).rejects.toThrow();
    await w.backend.deleteRollbackJournal(STACK, REGION);
    expect(w.retained()).toEqual([expect.objectContaining({ physicalId: 'AKIALANDEDEXAMPLE' })]);
  });

  it('an export keeps a held key held: the scan still reads it as kept for readers', async () => {
    const w = world();
    w.seed(STATE, state({ supersededResources: [{ state: keyState('AKIAHELDEXAMPLE'), heldForCredentialReaders: {} }] }));
    await removeExportedStackRecord(w.backend, STACK, REGION, quiet);
    const scan = await bucketKeyRecords(w.backend)(new Set(['AKIAHELDEXAMPLE']));
    expect(scan.records.map((r) => [r.kind, r.ref.retained])).toEqual([['kept', true]]);
  });
});

describe('saveRetainedResources never drops an access key entry it was not told to forget', () => {
  it('a bulk save after a key append keeps the other type of that id and the key', async () => {
    const w = world();
    w.seed(RETAINED, { retainedVersion: 1, resources: [{ logicalId: 'X', resourceType: 'AWS::SQS::Queue', physicalId: 'q' }] });
    await keptAccessKeyWriter(w.backend, STACK, REGION)({ logicalId: 'X', resourceType: KEY, physicalId: 'AKIAKEPTEXAMPLE' });
    await recordRetainedForReadoption(w.backend, STACK, REGION, [{ logicalId: 'Y', resourceType: 'AWS::SQS::Queue', physicalId: 'r' }], quiet);
    expect(w.retained()!.map((e) => e['physicalId'])).toEqual(['q', 'AKIAKEPTEXAMPLE', 'r']);
  });

  it('a bulk save replacing a logical id keeps its access key, as main kept other types', async () => {
    const w = world();
    w.seed(RETAINED, { retainedVersion: 1, resources: [{ logicalId: 'Key', resourceType: KEY, physicalId: 'AKIAK1EXAMPLE' }, { logicalId: 'B', resourceType: 'AWS::S3::Bucket', physicalId: 'old' }] });
    await recordRetainedForReadoption(w.backend, STACK, REGION, [
      { logicalId: 'Key', resourceType: KEY, physicalId: 'AKIAK2EXAMPLE' },
      { logicalId: 'B', resourceType: 'AWS::S3::Bucket', physicalId: 'new' },
    ], quiet);
    expect(w.retained()!.map((e) => e['physicalId']).sort()).toEqual(['AKIAK1EXAMPLE', 'AKIAK2EXAMPLE', 'new']);
  });

  it('carries a key entry the parser cannot name verbatim', async () => {
    const w = world();
    const nameless = { resourceType: KEY, physicalId: 'AKIAK1EXAMPLE' };
    w.seed(RETAINED, { retainedVersion: 1, resources: [nameless] });
    await keptAccessKeyWriter(w.backend, STACK, REGION)({ logicalId: 'K2', resourceType: KEY, physicalId: 'AKIAK2EXAMPLE' });
    expect(w.retained()).toEqual([expect.objectContaining({ physicalId: 'AKIAK2EXAMPLE' }), nameless]);
    const scan = await bucketKeyRecords(w.backend)(new Set(['AKIAK1EXAMPLE']));
    expect(scan.records).toHaveLength(1);
  });

  it('keeps a held key held when a save lists it again without the mark', async () => {
    const w = world();
    w.seed(RETAINED, { retainedVersion: 1, resources: [{ logicalId: 'K', resourceType: KEY, physicalId: 'AKIAK1EXAMPLE', heldForCredentialReaders: true }] });
    await w.backend.loadRetainedRecord(STACK, REGION);
    await w.backend.saveRetainedResources(STACK, REGION, [{ logicalId: 'K', resourceType: KEY, physicalId: 'AKIAK1EXAMPLE' }]);
    expect(w.retained()).toEqual([expect.objectContaining({ physicalId: 'AKIAK1EXAMPLE', heldForCredentialReaders: true })]);
  });

  it('a carried-over key entry keeps its own keptAt', async () => {
    const w = world();
    w.seed(RETAINED, { retainedVersion: 1, resources: [{ logicalId: 'K', resourceType: KEY, physicalId: 'AKIAK1EXAMPLE', keptAt: 5 }] });
    await w.backend.saveRetainedResources(STACK, REGION, [{ logicalId: 'B', resourceType: 'AWS::S3::Bucket', physicalId: 'b' }]);
    expect(w.retained()!.find((e) => e['physicalId'] === 'AKIAK1EXAMPLE')).toEqual(expect.objectContaining({ keptAt: 5 }));
  });

  it('overwrites, as on main, a malformed record that never names the key type', async () => {
    const w = world();
    w.seed(RETAINED, { retainedVersion: 1, resources: [{ logicalId: 'B', resourceType: ' ', physicalId: 'b' }] });
    await w.backend.saveRetainedResources(STACK, REGION, [{ logicalId: 'Q', resourceType: 'AWS::SQS::Queue', physicalId: 'q' }]);
    expect(w.retained()!.map((e) => e['physicalId'])).toEqual(['q']);
  });

  it('a key-less record this process loaded costs no extra GET', async () => {
    const w = world();
    w.seed(RETAINED, { retainedVersion: 1, resources: [{ logicalId: 'B', resourceType: 'AWS::S3::Bucket', physicalId: 'b' }] });
    await w.backend.loadRetainedRecord(STACK, REGION);
    w.sent.length = 0;
    await w.backend.saveRetainedResources(STACK, REGION, []);
    expect(w.sent.filter((c) => c.startsWith(GetObjectCommand.name))).toEqual([]);
  });

  it('refuses to overwrite a record whose access key rows it cannot read', async () => {
    const w = world();
    w.seed(RETAINED, { retainedVersion: 1, resources: [{ logicalId: 'K', resourceType: KEY, physicalId: ' ' }] });
    await expect(w.backend.saveRetainedResources(STACK, REGION, [])).rejects.toThrow();
    expect(w.retained()).toHaveLength(1);
  });

  it('empties the record only on an explicit forget', async () => {
    const w = world();
    w.seed(RETAINED, { retainedVersion: 1, resources: [{ logicalId: 'K', resourceType: KEY, physicalId: 'AKIAK1EXAMPLE' }] });
    await w.backend.saveRetainedResources(STACK, REGION, []);
    expect(w.retained()).toHaveLength(1);
    await w.backend.saveRetainedResources(STACK, REGION, [], { forgetKeptKeys: true });
    expect(w.retained()).toEqual([]);
  });
});

const rotation = (marks: Record<string, unknown>) => ({
  logicalId: 'Key',
  changeType: 'UPDATE',
  resourceType: KEY,
  physicalId: 'AKIANEWEXAMPLE',
  wasReplaced: true,
  provisionedBy: 'sdk',
  previousState: { physicalId: 'AKIAOLDEXAMPLE', resourceType: KEY, properties: { UserName: 'u' } },
  ...marks,
});
const STARTED = { readersPresent: true, readerStarted: true, startedReaders: ['Fn'] };
const NOT_STARTED = { readersPresent: true, readerStarted: false };
const rotationJournal = (marks: Record<string, unknown>) => ({
  journalVersion: 1,
  segments: [
    { timestamp: 1, reason: 'auto-rollback-started', initialDeploy: false, operations: [rotation(marks)] },
  ],
});
const CURRENT = { Key: keyState('AKIANEWEXAMPLE') };
const HELD = [{ logicalId: 'Key', state: keyState('AKIANEWEXAMPLE'), heldForCredentialReaders: {} }];

describe('a journaled rotation whose reader started', () => {
  it.each([
    ['lacks the key', state()],
    ['records it as current', state({ resources: CURRENT })],
    ['holds it for readers', state({ supersededResources: HELD })],
  ])('a journal removal moves no rotation key when the state %s: the state alone holds it', async (_l, body) => {
    const w = world();
    w.seed(STATE, body);
    const two = rotationJournal(STARTED);
    two.segments.unshift({ ...two.segments[0]!, timestamp: 0, operations: [] });
    w.seed(JOURNAL, two);
    await w.backend.popRollbackJournalSegment(STACK, REGION);
    expect(w.s3.body(JOURNAL)).toBeDefined();
    await w.backend.deleteRollbackJournal(STACK, REGION);
    expect(w.s3.body(JOURNAL)).toBeUndefined();
    expect(w.retained() ?? []).toEqual([]);
  });

  it.each([
    ['holds it beside the current record', state({ resources: CURRENT, supersededResources: HELD }), 1],
    ['records it only as current', state({ resources: CURRENT }), 0],
  ])('a state delete moves the key to retained.json when the state %s: %#', async (_l, body, moved) => {
    const w = world();
    w.seed(STATE, body);
    w.seed(JOURNAL, rotationJournal(STARTED));
    await w.backend.deleteState(STACK, REGION);
    expect(w.retained() ?? []).toHaveLength(moved);
    if (moved === 1) {
      expect(w.retained()).toEqual([
        expect.objectContaining({ physicalId: 'AKIANEWEXAMPLE', heldForCredentialReaders: true }),
      ]);
    }
  });

  it('holds nothing for a rotation no reader started', async () => {
    const w = world();
    w.seed(STATE, state());
    w.seed(JOURNAL, rotationJournal(NOT_STARTED));
    await w.backend.deleteRollbackJournal(STACK, REGION);
    expect(w.retained()).toBeUndefined();
    expect((await bucketKeyRecords(w.backend)(new Set(['AKIANEWEXAMPLE']))).records).toEqual([]);
  });

  it("counts for another stack's user delete when only the journal records it", async () => {
    const w = world();
    w.seed(STATE, state());
    w.seed(JOURNAL, rotationJournal(STARTED));
    const scan = await bucketKeyRecords(w.backend)(new Set(['AKIANEWEXAMPLE']));
    expect(scan.unreadable).toBeUndefined();
    expect(scan.records).toEqual([expect.objectContaining({ keyId: 'AKIANEWEXAMPLE', kind: 'current' })]);
  });

  const unsaved = state({ resources: CURRENT, supersededResources: HELD });
  const NEW_KEY = [{ keyId: 'AKIANEWEXAMPLE', logicalId: 'Key' }];

  it.each([
    ['held beside its current record, with an open rotation', rotationJournal(STARTED), unsaved, NEW_KEY],
    [
      'read only through a published nested Output',
      rotationJournal({ readersPresent: true, readerStarted: false, newCredentialOutputReads: ['Secret'] }),
      unsaved,
      NEW_KEY,
    ],
    ['only current', rotationJournal(STARTED), state({ resources: CURRENT }), []],
    ['only held', rotationJournal(STARTED), state({ supersededResources: HELD }), []],
    ['in no state record', rotationJournal(STARTED), state(), []],
    ['left with no journal', null, unsaved, []],
    ['rotated with no reader started', rotationJournal(NOT_STARTED), unsaved, []],
    [
      'in a segment a later successful deploy superseded',
      rotationJournal(STARTED),
      { ...unsaved, supersededJournalSegments: [{ timestamp: 1 }] },
      [],
    ],
    [
      'in a segment no stamp names',
      rotationJournal(STARTED),
      { ...unsaved, supersededJournalSegments: [{ timestamp: 2 }] },
      NEW_KEY,
    ],
  ])('the rollback is unsettled while the key is %s: %#', (_l, journal, body, holds) => {
    expect(unsettledKeyHolds(journal, body)).toEqual(holds);
  });

  it('the refusal names the key and the rollback to run', () => {
    expect(() => refuseUnsettledKeyHolds(STACK, rotationJournal(STARTED), unsaved, 'cdkd destroy')).toThrow(
      /Not running cdkd destroy .*AKIANEWEXAMPLE \(Key\).*cdkd rollback/s
    );
    expect(() =>
      refuseUnsettledKeyHolds(STACK, rotationJournal(STARTED), { ...unsaved, parentStack: 'Root~Mid' }, 'cdkd deploy')
    ).toThrow(/cdkd rollback Root\b.*no rollback journal, run .*cdkd rollback /s);
  });
});

describe('the bucket scan reads a file it cannot parse only when its text names the type', () => {
  it.each([
    ['skips', '{not json', false],
    ['refuses', `{not json ${KEY}`, true],
  ])('%s an unreadable body', async (_l, body, refused) => {
    const w = world();
    w.seed(STATE, body);
    const scan = await bucketKeyRecords(w.backend)(new Set(['AKIAANYEXAMPLE']));
    expect(scan.unreadable !== undefined).toBe(refused);
  });
});

describe('a rotated key only the journal names (#9008)', () => {
  const rotated = (started = true) => ({
    logicalId: 'Key',
    changeType: 'UPDATE',
    resourceType: KEY,
    physicalId: 'AKIALOSTEXAMPLE',
    readersPresent: true,
    readerStarted: started,
    ...(started && { startedReaders: ['Fn'] }),
    previousState: keyState('AKIAOLDEXAMPLE'),
  });
  const rotationJournal = (started?: boolean) => ({
    journalVersion: 1,
    segments: [{ timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [rotated(started)] }],
  });
  const old = () => state({ resources: { Key: keyState('AKIAOLDEXAMPLE') } });
  const LOST = [expect.objectContaining({ logicalId: 'Key', physicalId: 'AKIALOSTEXAMPLE', heldForCredentialReaders: true })];
  const remove = {
    'the state record': (w: ReturnType<typeof world>) => w.backend.deleteState(STACK, REGION),
    'the journal alone': (w: ReturnType<typeof world>) => w.backend.deleteRollbackJournal(STACK, REGION),
    'an exported stack': (w: ReturnType<typeof world>) => removeExportedStackRecord(w.backend, STACK, REGION, quiet),
  };

  it.each(Object.entries(remove))('goes to retained.json when %s is removed', async (_l, run) => {
    const w = world();
    w.seed(STATE, old());
    w.seed(JOURNAL, rotationJournal());
    await run(w);
    expect(w.s3.body(JOURNAL)).toBeUndefined();
    expect(w.retained()).toEqual(LOST);
  });

  it('stays in the journal when retained.json cannot be written', async () => {
    const w = world('retained.json');
    w.seed(STATE, old());
    w.seed(JOURNAL, rotationJournal());
    await expect(w.backend.deleteRollbackJournal(STACK, REGION)).rejects.toThrow(/AKIALOSTEXAMPLE|kept access key/);
    expect(w.s3.body(JOURNAL)).toBeDefined();
  });

  it.each([
    ['the state records it', state({ resources: { Key: keyState('AKIALOSTEXAMPLE') } }), true],
    ['no reader started', old(), false],
    ['the state no longer has the row', state({ orphans: [{ logicalId: 'O', orphanedAt: 1, state: keyState('AKIALOSTEXAMPLE') }] }), true],
  ])('is not added when %s', async (_l, body, started) => {
    const w = world();
    w.seed(STATE, body);
    w.seed(JOURNAL, rotationJournal(started));
    await w.backend.deleteRollbackJournal(STACK, REGION);
    expect(w.retained()).toBeUndefined();
  });

  const pending = {
    logicalId: 'Other',
    changeType: 'CREATE',
    resourceType: 'AWS::SQS::Queue',
    pendingCloudControlRequest: { requestToken: 't', abandonedAt: 1 },
  };
  it.each([
    ['a reduce to its failed operations', (w: ReturnType<typeof world>) => w.backend.reduceRollbackJournalToFailedOperations(STACK, REGION, () => true)],
    ['a dropped segment', (w: ReturnType<typeof world>) => w.backend.dropRollbackJournalSegments(STACK, REGION, (seg) => seg.timestamp === 1)],
    ['a popped segment', (w: ReturnType<typeof world>) => w.backend.popRollbackJournalSegment(STACK, REGION)],
  ])('goes to retained.json before %s takes its operation', async (_l, run) => {
    const w = world();
    const [segment] = rotationJournal().segments;
    w.seed(STATE, old());
    const older = { ...segment, timestamp: 0, operations: [] };
    w.seed(JOURNAL, { journalVersion: 1, segments: [older, { ...segment, failedOperations: [pending] }] });
    await run(w);
    expect(w.s3.body(JOURNAL)).toBeDefined();
    expect(w.s3.body(JOURNAL)).not.toContain('AKIALOSTEXAMPLE');
    expect(w.retained()).toEqual(LOST);
  });

  it('a journal write that keeps its operation adds nothing and reads no state', async () => {
    const w = world();
    const [segment] = rotationJournal().segments;
    w.seed(STATE, old());
    w.seed(JOURNAL, { journalVersion: 1, segments: [{ ...segment, failedOperations: [pending] }] });
    await w.backend.dropRollbackJournalFailedOperations(STACK, REGION, () => true);
    expect(w.retained()).toBeUndefined();
    expect(w.sent.filter((c) => c === `${GetObjectCommand.name}:${STATE}`)).toEqual([]);
  });

  describe('when the key replaced a resource of another type', () => {
    const parameter = () =>
      state({ resources: { Key: { physicalId: 'AKIAOLDEXAMPLE', resourceType: 'AWS::SSM::Parameter', properties: {} } } });
    it.each(Object.entries(remove))('goes to retained.json when %s is removed, though the state names no key', async (_l, run) => {
      const w = world();
      w.seed(STATE, parameter());
      w.seed(JOURNAL, rotationJournal());
      await w.backend.getState(STACK, REGION);
      await run(w);
      expect(w.retained()).toEqual(LOST);
    });
    it('goes to retained.json when an import replaces the row', async () => {
      const w = world();
      w.seed(STATE, parameter());
      w.seed(JOURNAL, rotationJournal());
      const existing = (await w.backend.getState(STACK, REGION))!.state;
      await recordImportOnRollbackJournal(w.backend, STACK, REGION, [], {}, existing, quiet as never);
      expect(w.retained()).toEqual(LOST);
    });
  });

  it.each([
    ['a nested stack', { parentStack: 'P' }, LOST],
    ['a top-level stack', {}, undefined],
  ])('one only published Outputs read is kept for %s alone', async (_l, extra, kept) => {
    const w = world();
    const op = { ...rotated(false), newCredentialOutputReads: ['Secret'] };
    w.seed(STATE, { ...old(), ...extra });
    w.seed(JOURNAL, { journalVersion: 1, segments: [{ ...rotationJournal().segments[0], operations: [op] }] });
    await w.backend.deleteRollbackJournal(STACK, REGION);
    expect(w.retained()).toEqual(kept);
  });

  it("the stack's own rollback, which deletes a key only its Outputs read, records nothing when it pops", async () => {
    const w = world();
    const op = { ...rotated(false), newCredentialOutputReads: ['Secret'] };
    w.seed(STATE, { ...old(), parentStack: 'P' });
    w.seed(JOURNAL, { journalVersion: 1, segments: [{ ...rotationJournal().segments[0], operations: [op] }] });
    await w.backend.popRollbackJournalSegment(STACK, REGION);
    expect(w.s3.body(JOURNAL)).toBeUndefined();
    expect(w.retained()).toBeUndefined();
  });

  it.each(Object.entries(remove))('goes to retained.json when %s is removed and the state is still a legacy one', async (_l, run) => {
    const w = world();
    w.seed(`cdkd/${STACK}/state.json`, { ...old(), version: 1 });
    w.seed(JOURNAL, rotationJournal());
    await run(w);
    expect(w.retained()).toEqual(LOST);
  });

  it.each([
    ['is kept before its row leaves the state', rotationJournal(), old(), LOST],
    ['adds nothing when the state records it', rotationJournal(), state({ resources: { Key: keyState('AKIALOSTEXAMPLE') } }), undefined],
    ['adds nothing for an unreadable journal naming no key', '{not json', old(), undefined],
  ])('%s', async (_l, journal, body, kept) => {
    const w = world();
    w.seed(STATE, body);
    w.seed(JOURNAL, journal);
    await w.backend.keepLostKeysOfState(STACK, REGION, (await w.backend.getState(STACK, REGION))!.state);
    expect(w.retained()).toEqual(kept);
  });

  it('an unreadable journal naming a key stops a row from leaving the state', async () => {
    const w = world();
    w.seed(STATE, old());
    w.seed(JOURNAL, `{not json ${KEY}`);
    const { state: read } = (await w.backend.getState(STACK, REGION))!;
    await expect(w.backend.keepLostKeysOfState(STACK, REGION, read)).rejects.toThrow(/cannot read it/);
  });

  it('refuses while the state cannot be parsed', async () => {
    const w = world();
    w.seed(STATE, '{not json');
    w.seed(JOURNAL, rotationJournal());
    await expect(w.backend.deleteRollbackJournal(STACK, REGION)).rejects.toThrow(/state record .*nothing was removed/s);
    expect(w.s3.body(JOURNAL)).toBeDefined();
  });

  it('a key the run deleted leaves no record, though the stored state still names it', async () => {
    const w = world();
    w.seed(STATE, { ...old(), supersededResources: [{ state: keyState('AKIAHELDEXAMPLE'), heldForCredentialReaders: {} }] });
    w.seed(JOURNAL, rotationJournal());
    await w.backend.deleteState(STACK, REGION, { deletedKeys: new Set(['AKIALOSTEXAMPLE', 'AKIAHELDEXAMPLE']) });
    expect(w.retained()).toBeUndefined();
  });

  it.each([
    ['drops the entry of a key the run deleted and keeps the others', undefined, ['AKIAOTHEREXAMPLE']],
    ['still removes the state when the entry cannot be dropped', 'retained.json', ['AKIALOSTEXAMPLE', 'AKIAOTHEREXAMPLE']],
  ])('%s', async (_l, failPut, left) => {
    const w = world(failPut);
    w.seed(STATE, old());
    const entry = (physicalId: string) => ({ logicalId: 'Key', resourceType: KEY, physicalId, keptAt: 1, heldForCredentialReaders: true });
    w.seed(RETAINED, { retainedVersion: 1, resources: [entry('AKIALOSTEXAMPLE'), entry('AKIAOTHEREXAMPLE')] });
    await w.backend.deleteState(STACK, REGION, { deletedKeys: new Set(['AKIALOSTEXAMPLE']) });
    expect(w.s3.body(STATE)).toBeUndefined();
    expect(w.retained()!.map((e) => e['physicalId'])).toEqual(left);
  });

  it('an import that cannot record it stops before the journal mark', async () => {
    const w = world('retained.json');
    w.seed(STATE, old());
    w.seed(JOURNAL, rotationJournal());
    const existing = (await w.backend.getState(STACK, REGION))!.state;
    const before = w.s3.body(JOURNAL);
    await expect(
      recordImportOnRollbackJournal(w.backend, STACK, REGION, ['Key'], { Key: keyState('AKIAIMPORTEDEXAMPLE') } as never, existing, quiet as never)
    ).rejects.toThrow(/state was NOT written/);
    expect(w.s3.body(JOURNAL)).toBe(before);
  });

  it('is kept before an import replaces the record that shows it is lost, and before the journal mark', async () => {
    const w = world();
    w.seed(STATE, old());
    w.seed(JOURNAL, rotationJournal());
    const existing = (await w.backend.getState(STACK, REGION))!.state;
    w.sent.length = 0;
    await recordImportOnRollbackJournal(
      w.backend, STACK, REGION, ['Key'],
      { Key: keyState('AKIAIMPORTEDEXAMPLE') } as never, existing, quiet as never
    );
    expect(w.retained()).toEqual(LOST);
    const puts = w.sent.filter((c) => c.startsWith(PutObjectCommand.name));
    expect(puts.findIndex((c) => c.endsWith(RETAINED))).toBeLessThan(puts.findIndex((c) => c.endsWith(JOURNAL)));
  });
});
