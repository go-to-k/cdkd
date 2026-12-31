import { describe, it, expect } from 'vite-plus/test';
import { confirmGone, sendGatedDelete } from '../../../src/deployment/rollback-executor/delete-gate.js';
import { keptUntilCleanup } from '../../../src/deployment/rollback-executor/kept-until-cleanup.js';
import { newMovedIdCleanupQueue } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { releaseReadoptedNewCopy } from '../../../src/deployment/rollback-executor/readopt-release.js';
import type { NewCopyReaders } from '../../../src/deployment/rollback-executor/replay-scope.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';

const X = { logicalId: 'X', physicalId: 'x-new' } as CompletedOperation;
const Y = { logicalId: 'Y', physicalId: 'y-new' } as CompletedOperation;

function setup(readers: Record<string, Partial<NewCopyReaders>>) {
  const queue = newMovedIdCleanupQueue({});
  const run = { saved: true, interrupted: false, released: [] as string[], kept: [] as string[] };
  const kept = keptUntilCleanup(
    queue,
    (op) => ({ blocking: [], settled: [], ...readers[op.logicalId] }),
    () => run.saved
  );
  const take = (op: CompletedOperation, then?: () => void, physicalId = op.physicalId ?? ''): boolean =>
    kept.take(op, {
      physicalId,
      release: async () => {
        run.released.push(op.logicalId);
        then?.();
      },
      keep: (why) => run.kept.push(`${op.logicalId}: ${why}`),
    });
  // The cleanup's own delete, through the gate.
  const remove = (logicalId: string): Promise<unknown> =>
    sendGatedDelete({
      target: { kind: 'moved-off', logicalId, physicalId: `${logicalId}-new`, resourceType: 'Custom::T' },
      registry: queue,
      provider: { delete: async () => undefined } as never,
      resourceType: 'Custom::T',
      properties: {},
      context: {},
      printing: { ctx: {}, op: { logicalId }, secrets: undefined } as never,
      retry: { op: { logicalId }, ctx: { logger: { debug() {}, warn() {}, info() {} } }, logger: { debug() {}, warn() {}, info() {} } } as never,
    });
  const settle = (): Promise<void> => kept.settle(() => run.interrupted, async () => undefined);
  return { queue, run, take, remove, settle, readers };
}
const waitsForR = { settled: ['R'], settledListedQueued: ['R'] };

describe('a new copy kept until the moved-id cleanup (#9886)', () => {
  it('is released once what it waited for was deleted', async () => {
    const t = setup({ X: waitsForR });
    expect(t.take(X)).toBe(true);
    await t.remove('R');
    t.readers.X = {};
    await t.settle();
    expect(t.run).toMatchObject({ released: ['X'], kept: [] });
  });

  it.each([
    ['nothing reads it', {}],
    ['a reader did not revert', { ...waitsForR, blocking: ['B'] }],
    ['another settled reader stays', { settled: ['R', 'S'], settledListedQueued: ['R'] }],
  ])('is not taken when %s', (_, readers) => {
    expect(setup({ X: readers }).take(X)).toBe(false);
  });

  it('stays when a reader is there after the cleanup', async () => {
    const t = setup({ X: waitsForR });
    t.take(X);
    await t.remove('R');
    t.readers.X = { settled: ['Late'] };
    await t.settle();
    expect(t.run.released).toEqual([]);
    expect(t.run.kept).toEqual([expect.stringMatching(/^X: Late, .*still uses it$/)]);
  });

  it('stays when the copy it waited for was given up or only found gone', async () => {
    const t = setup({ X: waitsForR });
    t.take(X);
    confirmGone(t.queue, 'R', { physicalId: 'R-new', resourceType: 'Custom::T', properties: {} });
    t.readers.X = {};
    await t.settle();
    expect(t.run).toMatchObject({ released: [], kept: ['X: a moved-off id that used it was not deleted'] });
  });

  it('stays when the state save failed', async () => {
    const t = setup({ X: waitsForR });
    t.take(X);
    await t.remove('R');
    t.readers.X = {};
    t.run.saved = false;
    await t.settle();
    expect(t.run).toMatchObject({ released: [], kept: ['X: the state that no longer names it could not be saved'] });
  });

  it('stays while a record of the stack has its physical id', async () => {
    const current = { physicalId: 'x-new', resourceType: 'AWS::SNS::Topic', properties: {} } as never;
    const stateResources = { Holder: current };
    const kept: string[] = [];
    // The scope has no provider: a delete would throw.
    await releaseReadoptedNewCopy(
      { op: X, stateResources, result: { warnings: 0 } } as never,
      current,
      { logicalId: 'X', supersededAt: 1, state: current },
      (why) => kept.push(why)
    );
    expect(kept).toEqual(['a record of this stack has its physical id']);
  });

  it('releases nothing after a Ctrl-C between two', async () => {
    const t = setup({ X: waitsForR, Y: waitsForR });
    t.take(X, () => {
      t.run.interrupted = true;
    });
    t.take(Y);
    await t.remove('R');
    t.readers.X = {};
    t.readers.Y = {};
    await t.settle();
    expect(t.run).toMatchObject({ released: ['X'], kept: ['Y: the rollback was interrupted before its delete'] });
  });

  // #9741: a carried re-create moved the kept copy off the op's id; its listed row is that copy's.
  it('defers the cleanup for the kept copy at its own id, not the op\'s', () => {
    const t = setup({ X: waitsForR });
    expect(t.take(X, undefined, 'x-recreated')).toBe(true);
    const row = (physicalId: string) => ({ logicalId: 'X', supersededAt: 1, state: { physicalId } }) as never;
    expect(t.queue.awaitsCleanup?.(row('x-recreated'))).toBe(true);
    expect(t.queue.awaitsCleanup?.(row('x-new'))).toBe(false);
  });
});
