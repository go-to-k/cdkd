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
const quiet = { warn: vi.fn(), debug: vi.fn() };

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
// `decided`: the rollback marked the op before the save recording its hold.
const rotationJournal = (marks: Record<string, unknown>, decided = true) => ({
  journalVersion: 1,
  segments: [
    {
      timestamp: 1,
      reason: 'auto-rollback-started',
      initialDeploy: false,
      operations: [rotation({ ...marks, ...(decided && { rotationHoldDecided: true }) })],
    },
  ],
});

describe('a journaled rotation whose reader started holds its new key', () => {
  it('moves the key to retained.json when the journal goes and the state lacks it', async () => {
    const w = world();
    w.seed(STATE, state());
    w.seed(JOURNAL, rotationJournal(STARTED));
    await w.backend.deleteRollbackJournal(STACK, REGION);
    expect(w.s3.body(JOURNAL)).toBeUndefined();
    expect(w.retained()).toEqual([
      expect.objectContaining({ logicalId: 'Key', physicalId: 'AKIANEWEXAMPLE', heldForCredentialReaders: true }),
    ]);
  });

  it.each([
    ['an unmarked rotation (no rollback decided to keep it)', false, 0],
    ['a marked rotation', true, 1],
  ] as const)('a journal delete with %s moves %i key', async (_l, decided, moved) => {
    const w = world();
    w.seed(STATE, state({ resources: { Key: keyState('AKIANEWEXAMPLE') } }));
    w.seed(JOURNAL, rotationJournal(STARTED, decided));
    await w.backend.deleteRollbackJournal(STACK, REGION);
    expect(w.s3.body(JOURNAL)).toBeUndefined();
    expect(w.retained() ?? []).toHaveLength(moved);
  });

  it('marks only the named started rotations, and only once', async () => {
    const w = world();
    const j = rotationJournal(STARTED, false);
    const other = rotation({ ...STARTED, logicalId: 'Other', physicalId: 'AKIAOTHEREXAMPLE' });
    const quiet = rotation({ ...NOT_STARTED, logicalId: 'Quiet', physicalId: 'AKIAQUIETEXAMPLE' });
    w.seed(JOURNAL, { ...j, segments: [{ ...j.segments[0]!, operations: [j.segments[0]!.operations[0]!, other, quiet] }] });
    await w.backend.markRollbackJournalRotationHolds(STACK, REGION, ['AKIANEWEXAMPLE', 'AKIAQUIETEXAMPLE']);
    const marked = JSON.parse(w.s3.body(JOURNAL)!);
    expect(marked.segments[0].operations.map((o: Record<string, unknown>) => o['rotationHoldDecided'])).toEqual([
      true,
      undefined,
      undefined,
    ]);
    expect(unsettledKeyHolds(marked, state())).toEqual([{ keyId: 'AKIANEWEXAMPLE', logicalId: 'Key' }]);
    w.sent.length = 0;
    await w.backend.markRollbackJournalRotationHolds(STACK, REGION, ['AKIANEWEXAMPLE']);
    expect(w.sent.filter((c) => c.startsWith(PutObjectCommand.name))).toEqual([]);
  });

  // A current record is what a later deploy may delete: only the rollback's held row settles it.
  it.each([
    ['moves it when the state records it only as current', state({ resources: { Key: keyState('AKIANEWEXAMPLE') } }), 1],
    [
      'adds nothing when the state holds it for readers',
      state({ supersededResources: [{ state: keyState('AKIANEWEXAMPLE'), heldForCredentialReaders: {} }] }),
      0,
    ],
  ])('a journal delete %s', async (_l, body, moved) => {
    const w = world();
    w.seed(STATE, body);
    w.seed(JOURNAL, rotationJournal(STARTED));
    await w.backend.deleteRollbackJournal(STACK, REGION);
    expect(w.s3.body(JOURNAL)).toBeUndefined();
    expect(w.retained() ?? []).toHaveLength(moved);
  });

  it.each([
    ['moves it when the state lacks it', state(), 1],
    ['moves it when the state records it only as current', state({ resources: { Key: keyState('AKIANEWEXAMPLE') } }), 1],
    [
      'adds nothing when the state holds it for readers',
      state({ supersededResources: [{ state: keyState('AKIANEWEXAMPLE'), heldForCredentialReaders: {} }] }),
      0,
    ],
  ])('a journal write dropping its segment %s', async (_l, body, moved) => {
    const w = world();
    w.seed(STATE, body);
    const two = rotationJournal(STARTED);
    two.segments.unshift({ ...two.segments[0]!, timestamp: 0, operations: [] });
    w.seed(JOURNAL, two);
    await w.backend.popRollbackJournalSegment(STACK, REGION);
    expect(w.s3.body(JOURNAL)).toBeDefined();
    expect(w.retained() ?? []).toHaveLength(moved);
  });

  it('a state delete moves it even when the deleted state records it as current', async () => {
    const w = world();
    w.seed(STATE, state({ resources: { Key: keyState('AKIANEWEXAMPLE') } }));
    w.seed(JOURNAL, rotationJournal(STARTED));
    await w.backend.deleteState(STACK, REGION);
    expect(w.retained()).toEqual([
      expect.objectContaining({ physicalId: 'AKIANEWEXAMPLE', heldForCredentialReaders: true }),
    ]);
  });

  it('holds nothing for a rotation no reader started', async () => {
    const w = world();
    w.seed(STATE, state());
    w.seed(JOURNAL, rotationJournal(NOT_STARTED));
    await w.backend.deleteRollbackJournal(STACK, REGION);
    expect(w.retained()).toBeUndefined();
    expect((await bucketKeyRecords(w.backend)(new Set(['AKIANEWEXAMPLE']))).records).toEqual([]);
  });

  it('counts for another stack\'s user delete when only the journal records it', async () => {
    const w = world();
    w.seed(STATE, state());
    w.seed(JOURNAL, rotationJournal(STARTED));
    const scan = await bucketKeyRecords(w.backend)(new Set(['AKIANEWEXAMPLE']));
    expect(scan.unreadable).toBeUndefined();
    expect(scan.records).toEqual([expect.objectContaining({ keyId: 'AKIANEWEXAMPLE', kind: 'kept' })]);
  });

  it("still counts for another stack's user delete before any rollback decided to keep it", async () => {
    const w = world();
    w.seed(STATE, state());
    w.seed(JOURNAL, rotationJournal(STARTED, false));
    const scan = await bucketKeyRecords(w.backend)(new Set(['AKIANEWEXAMPLE']));
    expect(scan.records).toEqual([expect.objectContaining({ keyId: 'AKIANEWEXAMPLE', kind: 'current' })]);
  });

  it('is an unsettled hold only once a rollback decided to keep it, until the state records it as held', () => {
    const current = state({ resources: { Key: keyState('AKIANEWEXAMPLE') } });
    // Decided, but the save recording the hold was lost: the state still holds the forward record.
    expect(unsettledKeyHolds(rotationJournal(STARTED), current)).toEqual([
      { keyId: 'AKIANEWEXAMPLE', logicalId: 'Key' },
    ]);
    // A rollback that left the new key as the stack's current key (a refused reader revert) never marks it.
    expect(unsettledKeyHolds(rotationJournal(STARTED, false), current)).toEqual([]);
    expect(unsettledKeyHolds(rotationJournal(NOT_STARTED), current)).toEqual([]);
    const held = state({
      supersededResources: [{ state: keyState('AKIANEWEXAMPLE'), heldForCredentialReaders: {} }],
    });
    expect(unsettledKeyHolds(rotationJournal(STARTED), held)).toEqual([]);
    expect(() => refuseUnsettledKeyHolds(STACK, rotationJournal(STARTED), current, 'cdkd destroy')).toThrow(
      /Not running cdkd destroy .*AKIANEWEXAMPLE \(Key\).*cdkd rollback/s
    );
  });

  it('is no hold in a segment a later successful deploy superseded', () => {
    const journal = rotationJournal(STARTED);
    const stamped = { ...state(), supersededJournalSegments: [{ timestamp: 1 }] };
    expect(unsettledKeyHolds(journal, stamped)).toEqual([]);
    expect(unsettledKeyHolds(journal, { ...state(), supersededJournalSegments: [{ timestamp: 2 }] })).toHaveLength(1);
  });

  it('holds a key only a published nested Output of it read', () => {
    const outputOnly = rotationJournal({ readersPresent: true, readerStarted: false, newCredentialOutputReads: ['Secret'] });
    expect(unsettledKeyHolds(outputOnly, state())).toEqual([{ keyId: 'AKIANEWEXAMPLE', logicalId: 'Key' }]);
  });

  it('a nested child names its top-level stack in the remedy', () => {
    const child = { ...state(), parentStack: 'Root~Mid' };
    expect(() => refuseUnsettledKeyHolds(STACK, rotationJournal(STARTED), child, 'cdkd deploy')).toThrow(
      /cdkd rollback Root\b/
    );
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
