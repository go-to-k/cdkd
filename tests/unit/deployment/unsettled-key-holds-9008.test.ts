/**
 * go-to-k/cdkd#9008: a state recording a rotated key both as current and as held says a rollback
 * began and its result was never saved. Every command that could act on it stops while a journal
 * can replay the rotation; a stack with no such key costs no journal read.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import { refuseUnsettledChildKeyHolds } from '../../../src/cli/commands/export/stack-tree.js';
import { addSuperseded } from '../../../src/deployment/superseded-resources.js';
import { heldAndCurrentKeyIds } from '../../../src/deployment/held-current-keys.js';
import {
  pendingHoldRows,
  settledHeldKeyIds,
  takePendingHolds,
  withPendingHolds,
} from '../../../src/deployment/pending-key-holds.js';
import { refuseUnsettledKeyHoldsOf } from '../../../src/deployment/unsettled-key-holds.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const KEY = 'AWS::IAM::AccessKey';
const NEW = 'AKIANEWEXAMPLE';
const record = (physicalId = NEW, resourceType = KEY) =>
  ({ physicalId, resourceType, properties: { UserName: 'u' } }) as ResourceState;
const heldRow = (physicalId = NEW) => ({
  logicalId: 'Key',
  supersededAt: 1,
  state: record(physicalId),
  heldForCredentialReaders: { holders: [] },
});
const state = (extra: Record<string, unknown> = {}) =>
  ({ version: 19, stackName: 'S', region: 'us-east-1', resources: { Key: record() }, outputs: {}, lastModified: 1, ...extra }) as unknown as StackState;
const unsaved = (extra: Record<string, unknown> = {}) => state({ supersededResources: [heldRow()], ...extra });
const op = (extra: Record<string, unknown> = {}) =>
  ({
    logicalId: 'Key',
    changeType: 'UPDATE',
    resourceType: KEY,
    physicalId: NEW,
    wasReplaced: true,
    readersPresent: true,
    readerStarted: true,
    startedReaders: ['Fn'],
    previousState: record('AKIAOLDEXAMPLE'),
    ...extra,
  }) as unknown as CompletedOperation;
const journal = { segments: [{ timestamp: 1, reason: 'auto-rollback-started', operations: [op()] }] };

describe('the held-and-current keys of a state', () => {
  it.each([
    ['both', unsaved(), [NEW]],
    ['only current', state(), []],
    ['only held', unsaved({ resources: {} }), []],
    ['an ordinary old copy of the same id', state({ supersededResources: [{ ...heldRow(), heldForCredentialReaders: undefined }] }), []],
    ['held under another type', unsaved({ resources: { Q: record(NEW, 'AWS::SQS::Queue') } }), []],
    ['a malformed state', { resources: { A: null, B: 7 }, supersededResources: [null, 3, {}, heldRow()] }, []],
    ['no state', null, []],
  ])('%s', (_l, body, ids) => {
    expect([...heldAndCurrentKeyIds(body)]).toEqual(ids);
  });
});

describe('the rows a rollback saves first', () => {
  it.each([
    ['a started rotation still current', op(), { Key: record() }, 1],
    ['a rotation no reader started', op({ readerStarted: false, startedReaders: undefined }), { Key: record() }, 0],
    ['a rotation already reverted', op(), { Key: record('AKIAOLDEXAMPLE') }, 0],
    ['a rotation whose record is gone', op(), {}, 0],
    ['an inherited name', op({ logicalId: 'toString' }), {}, 0],
  ])('%s', (_l, operation, resources, rows) => {
    expect(pendingHoldRows([operation], resources as Record<string, ResourceState>)).toHaveLength(rows);
  });

  it('come out of a loaded state only for its own journal, and leave a settled hold', () => {
    const loaded = unsaved({ supersededResources: [heldRow(), heldRow('AKIASETTLEDEXAMPLE')] });
    expect([...settledHeldKeyIds(loaded)]).toEqual(['AKIASETTLEDEXAMPLE']);
    const other = structuredClone(loaded);
    takePendingHolds(other, [op({ physicalId: 'AKIAOTHEREXAMPLE' })]);
    expect(other).toEqual(loaded);
    takePendingHolds(loaded, [op()]);
    expect(loaded.supersededResources!.map((r) => r.state.physicalId)).toEqual(['AKIASETTLEDEXAMPLE']);
  });

  it('are not added twice', () => {
    const rows = pendingHoldRows([op(), op()], { Key: record() });
    expect(rows).toHaveLength(1);
    expect(withPendingHolds(unsaved(), rows).supersededResources).toHaveLength(1);
    expect(withPendingHolds(state(), rows).supersededResources).toHaveLength(1);
  });
});

describe('an old copy of a held key', () => {
  const plain = () => ({ logicalId: 'Key', supersededAt: 2, state: record() });

  it('never takes the place of the hold, and a hold takes the place of an old copy', () => {
    const host = unsaved();
    addSuperseded(host, plain());
    expect(host.supersededResources).toEqual([heldRow()]);
    const ordinary = state({ supersededResources: [plain()] });
    addSuperseded(ordinary, heldRow());
    expect(ordinary.supersededResources).toEqual([heldRow()]);
    addSuperseded(ordinary, { ...plain(), state: record('AKIAOTHEREXAMPLE') });
    expect(ordinary.supersededResources).toHaveLength(2);
  });
});

describe('the stop', () => {
  const backend = (loaded: unknown = journal) => ({ loadRollbackJournal: vi.fn(async (..._a: string[]) => loaded) });
  const run = (b: ReturnType<typeof backend>, body: unknown) =>
    refuseUnsettledKeyHoldsOf(b, 'S', 'us-east-1', body, 'cdkd import').then(
      () => undefined,
      (e: { code?: string }) => e.code
    );

  it.each([
    ['no state', null],
    ['no key', state({ resources: {} })],
    ['a current key', state()],
    ['a settled hold', unsaved({ resources: {} })],
  ])('reads no journal for %s', async (_l, body) => {
    const b = backend();
    expect(await run(b, body)).toBeUndefined();
    expect(b.loadRollbackJournal).not.toHaveBeenCalled();
  });

  it('stops while the journal can replay the rotation, and goes ahead once it is gone', async () => {
    expect(await run(backend(), unsaved())).toBe('UNSETTLED_ACCESS_KEY_HOLD');
    expect(await run(backend(null), unsaved())).toBeUndefined();
  });

  it('stops on a journal it cannot read', async () => {
    const b = { loadRollbackJournal: vi.fn(async () => Promise.reject(new Error('SlowDown'))) };
    expect(await run(b as never, unsaved())).toBe('UNREADABLE_ACCESS_KEY_JOURNAL');
  });

  it('an export stops on a nested stack at any depth, reading only the journals it needs', async () => {
    const node = (stackName: string, body: StackState, children: unknown[] = []) => ({
      stackName,
      region: 'us-east-1',
      state: body,
      nestedChildren: new Map(children.map((c, i) => [`N${i}`, c])),
    });
    const tree = (grandchild: StackState) =>
      node('R', state(), [node('R~A', state()), node('R~B', state(), [node('R~B~C', grandchild)])]) as never;
    const b = backend();
    await expect(refuseUnsettledChildKeyHolds(b as never, tree(unsaved({ parentStack: 'R~B' })))).rejects.toMatchObject({
      code: 'UNSETTLED_ACCESS_KEY_HOLD',
      message: expect.stringMatching(/cdkd rollback R\b/),
    });
    expect(b.loadRollbackJournal.mock.calls.map((c) => c[0])).toEqual(['R~B~C']);
    const clean = backend();
    await refuseUnsettledChildKeyHolds(clean as never, tree(state()));
    expect(clean.loadRollbackJournal).not.toHaveBeenCalled();
  });
});
