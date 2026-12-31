/**
 * go-to-k/cdkd#9452: the reversal stamp writes only the completed op of its own segment, after the
 * step's save landed; the journal parser reads it additively; the backend rewrite writes the
 * journal only when an op changed.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import {
  journalCopyDeletedStamp,
  journalReversalStamp,
  PendingReversalStamps,
} from '../../../src/deployment/rollback-executor/reversal-stamp.js';
import {
  parseRollbackJournal,
  type RollbackJournalSegment,
} from '../../../src/types/rollback-journal.js';
import { rewriteRollbackJournalOperations } from '../../../src/state/s3-state-backend/rollback-journal.js';

const STACK = 'S';
const REGION = 'us-east-1';
const op = (extra: Partial<CompletedOperation> = {}): CompletedOperation => ({
  logicalId: 'T',
  changeType: 'UPDATE',
  resourceType: 'AWS::SNS::Topic',
  physicalId: 't-new',
  previousState: {
    physicalId: 't-old',
    resourceType: 'AWS::SNS::Topic',
    properties: {},
  },
  ...extra,
});

const FACT = { newCopy: 'deleted', newCopyId: 't-new', oldCopy: 'recreated' } as const;

type Held = Array<{ runId: string; timestamp: number; operations: CompletedOperation[] }>;
const segments = (): Held => [
  { runId: 'a', timestamp: 1, operations: [op()] },
  { runId: 'b', timestamp: 2, operations: [op(), op({ logicalId: 'Q' }), op({ physicalId: 't-other' })] },
];
const backendOver = (held: Held, fail = false) => ({
  rewriteRollbackJournalOperations: vi.fn(
    async (
      _s: string,
      _r: string,
      rewrite: (o: CompletedOperation, segment: RollbackJournalSegment) => CompletedOperation
    ) => {
      if (fail) throw new Error('SlowDown: reduce your request rate');
      for (const segment of held) {
        segment.operations = segment.operations.map((o) =>
          rewrite(o, segment as unknown as RollbackJournalSegment)
        );
      }
      return 0;
    }
  ),
});

describe('journalReversalStamp (#9452)', () => {
  it('stamps the matching op of the matching segment, and the op in memory', async () => {
    const held = segments();
    const inMemory = op();
    const stamp = journalReversalStamp(
      { backend: backendOver(held), stackName: STACK, region: REGION, logger: { debug: vi.fn() }, saved: () => true },
      (segment) => segment.runId === 'b'
    );
    expect(await stamp(inMemory, FACT)).toBe(true);
    expect(inMemory.reversal).toEqual(FACT);
    expect(held.map((s) => s.operations.map((o) => o.reversal?.newCopy))).toEqual([
      [undefined],
      ['deleted', undefined, undefined],
    ]);
  });

  it('stamps nothing, in memory or in the journal, before the step save landed', async () => {
    const backend = backendOver(segments());
    const inMemory = op();
    const stamp = journalReversalStamp(
      { backend, stackName: STACK, region: REGION, logger: { debug: vi.fn() }, saved: () => false },
      () => true
    );
    expect(await stamp(inMemory, FACT)).toBe(false);
    expect(inMemory.reversal).toBeUndefined();
    expect(backend.rewriteRollbackJournalOperations).not.toHaveBeenCalled();
  });

  it("stamps an in-place revert's masked marks once, and no reversal", async () => {
    const held = segments();
    const backend = backendOver(held);
    const inPlace = { ...op(), maskedValuesLeft: ['Data'] };
    const stamps = new PendingReversalStamps(
      journalReversalStamp(
        { backend, stackName: STACK, region: REGION, logger: { debug: vi.fn() }, saved: () => true },
        (segment) => segment.runId === 'b'
      )
    );
    stamps.add(inPlace);
    await stamps.flush();
    await stamps.flush();
    expect(backend.rewriteRollbackJournalOperations).toHaveBeenCalledOnce();
    expect(inPlace.reversal).toBeUndefined();
    const journaled = held.flatMap((s) => s.operations);
    expect(journaled.map((o) => o.maskedValuesLeft)).toEqual([undefined, ['Data'], undefined, undefined]);
    expect(journaled.every((o) => !('reversal' in o))).toBe(true);
  });

  it('keeps the reversal of an op added again without one', async () => {
    const record = vi.fn(async () => true);
    const stamps = new PendingReversalStamps(record);
    const reversed = op();
    stamps.add(reversed, () => FACT);
    stamps.add(reversed);
    await stamps.flush();
    expect(record).toHaveBeenCalledWith(reversed, FACT, false);
  });

  it('the journal parser refuses malformed masked marks', () => {
    const journal = (maskedValuesLeft: unknown) =>
      JSON.stringify({
        journalVersion: 1,
        stackName: STACK,
        region: REGION,
        segments: [{ timestamp: 1, operations: [{ ...op(), maskedValuesLeft }] }],
      });
    expect(() => parseRollbackJournal(journal(['Data']), STACK)).not.toThrow();
    for (const bad of ['Data', null, [''], [1]]) {
      expect(() => parseRollbackJournal(journal(bad), STACK)).toThrow(/maskedValuesLeft/);
    }
  });

  it('writes nothing after a declined rewrite, and survives a failed write', async () => {
    const declined = backendOver(segments());
    const stamp = journalReversalStamp(
      { backend: declined, stackName: STACK, region: REGION, logger: { debug: vi.fn() }, saved: () => true, writable: () => false },
      () => true
    );
    const inMemory = op();
    expect(await stamp(inMemory, { ...FACT, newCopy: 'retained' })).toBe(true);
    expect(inMemory.reversal?.newCopy).toBe('retained');
    expect(declined.rewriteRollbackJournalOperations).not.toHaveBeenCalled();
    const debug = vi.fn();
    const failing = journalReversalStamp(
      { backend: backendOver(segments(), true), stackName: STACK, region: REGION, logger: { debug }, saved: () => true },
      () => true
    );
    expect(await failing(op(), FACT)).toBe(true);
    expect(String(debug.mock.calls[0]?.[0])).toContain('SlowDown');
  });

  it('the journal parser reads an absent or valid stamp and refuses a malformed one', () => {
    const journal = (stamp: unknown) =>
      JSON.stringify({
        journalVersion: 1,
        stackName: STACK,
        region: REGION,
        segments: [{ timestamp: 1, operations: [{ ...op(), ...(stamp !== undefined && { reversal: stamp }) }] }],
      });
    const { newCopyId: _id, ...idless } = FACT;
    for (const ok of [undefined, FACT, { ...FACT, newCopy: 'retained', oldCopy: 'readopted' }, idless]) {
      expect(() => parseRollbackJournal(journal(ok), STACK)).not.toThrow();
    }
    for (const bad of ['deleted', null, { ...FACT, newCopy: 'kept' }, { ...FACT, newCopyId: '' }, { ...FACT, oldCopy: 7 }]) {
      expect(() => parseRollbackJournal(journal(bad), STACK)).toThrow(/reversal/);
    }
  });
});

describe('rewriteRollbackJournalOperations (#9452)', () => {
  const backend = (stored: object | null) => {
    const put = vi.fn(async (_key: string, _body: string) => undefined);
    const self = {
      loadRollbackJournal: vi.fn(async () => (stored === null ? null : structuredClone(stored))),
      putRawObject: put,
      getRollbackJournalKey: () => 'cdkd/S/us-east-1/rollback-journal.json',
    };
    return { self, put };
  };
  const journal = () => ({
    journalVersion: 1,
    stackName: STACK,
    region: REGION,
    segments: [{ timestamp: 1, operations: [op(), op({ logicalId: 'Q' })] }],
  });

  it('writes the journal with the rewritten op only when one changed', async () => {
    const { self, put } = backend(journal());
    const changed = await rewriteRollbackJournalOperations.call(self as never, STACK, REGION, (o) =>
      o.logicalId === 'T' ? { ...o, reversal: FACT } : o
    );
    expect(changed).toBe(1);
    const written = JSON.parse(put.mock.calls[0]![1]) as ReturnType<typeof journal>;
    expect(written.segments[0]!.operations.map((o: CompletedOperation) => o.reversal?.newCopy)).toEqual([
      'deleted',
      undefined,
    ]);
    const same = backend(journal());
    expect(await rewriteRollbackJournalOperations.call(same.self as never, STACK, REGION, (o) => o)).toBe(0);
    expect(same.put).not.toHaveBeenCalled();
    const none = backend(null);
    expect(await rewriteRollbackJournalOperations.call(none.self as never, STACK, REGION, (o) => o)).toBe(0);
  });
});

describe('journalCopyDeletedStamp (#9651)', () => {
  it('stamps only the op of its segment that made that copy, in memory too, with no save landed', async () => {
    const held = segments();
    const stamp = journalCopyDeletedStamp(
      { backend: backendOver(held), stackName: STACK, region: REGION, logger: {} },
      (segment) => (segment as unknown as { runId: string }).runId === 'b'
    );
    const mine = op();
    await stamp(mine);
    expect(mine.copyDeleted).toBe(true);
    expect(held.map((s) => s.operations.map((o) => o.copyDeleted === true))).toEqual([
      [false],
      [true, false, false],
    ]);
  });

  it('survives a failed write, keeping the stamp in memory', async () => {
    const warn = vi.fn();
    const stamp = journalCopyDeletedStamp(
      { backend: backendOver(segments(), true), stackName: STACK, region: REGION, logger: { warn } },
      () => true
    );
    const mine = op();
    await stamp(mine);
    expect(mine.copyDeleted).toBe(true);
    expect(String(warn.mock.calls[0]?.[0])).toContain('SlowDown');
  });

  it('the journal parser reads an absent or true copyDeleted and refuses any other value', () => {
    const journal = (stamp: unknown) =>
      JSON.stringify({
        journalVersion: 1,
        stackName: STACK,
        region: REGION,
        segments: [{ timestamp: 1, operations: [{ ...op(), ...(stamp !== undefined && { copyDeleted: stamp }) }] }],
      });
    for (const ok of [undefined, true]) expect(() => parseRollbackJournal(journal(ok), STACK)).not.toThrow();
    for (const bad of [false, 'yes', null, 1]) {
      expect(() => parseRollbackJournal(journal(bad), STACK)).toThrow(/copyDeleted/);
    }
  });
});
