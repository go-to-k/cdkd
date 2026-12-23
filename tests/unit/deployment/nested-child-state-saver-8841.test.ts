/**
 * go-to-k/cdkd#8841: a nested child's rollback save marks its rotation holds on the bag it sends,
 * inside the save's own failure handling, and never once the saver declined to rewrite.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import { childStateSaver } from '../../../src/deployment/nested-child-state-saver.js';
import type { StackState } from '../../../src/types/state.js';

const bag = (n: number) => ({ resources: {}, lastModified: n }) as unknown as StackState;

function saverWith(opts: {
  saveState: ReturnType<typeof vi.fn>;
  nextState?: () => StackState;
  ownWrite?: boolean;
}) {
  const beforeSave = vi.fn(async (_bag: StackState) => undefined);
  const warn = vi.fn();
  let n = 0;
  const saver = childStateSaver({
    stateBackend: {
      saveState: opts.saveState,
      readOwnStateWrite: vi.fn(async () =>
        opts.ownWrite === true ? { kind: 'own' as const, etag: 'e2' } : { kind: 'foreign' as const }
      ),
      stackRef: (name: string, region: string) => `${name} (${region})`,
    } as never,
    childStackName: 'Child',
    region: 'us-east-1',
    etag: 'e1',
    nextState: opts.nextState ?? (() => bag(++n)),
    beforeSave,
    shownChild: 'Child',
    logicalId: 'Row',
    logger: { warn },
  });
  return { saver, beforeSave, warn };
}

describe('the nested child state saver', () => {
  it('marks and sends the same bag, built once', async () => {
    const saveState = vi.fn(async (..._args: unknown[]) => 'e2');
    const nextState = vi.fn(() => bag(1));
    const { saver, beforeSave } = saverWith({ saveState, nextState });
    await saver.save();
    expect(nextState).toHaveBeenCalledTimes(1);
    expect(beforeSave.mock.calls[0]![0]).toBe(saveState.mock.calls[0]![2]);
    expect(beforeSave.mock.invocationCallOrder[0]!).toBeLessThan(saveState.mock.invocationCallOrder[0]!);
  });

  it('the retry over its own write sends the bag it marked', async () => {
    const saveState = vi
      .fn()
      .mockRejectedValueOnce(new Error('PreconditionFailed'))
      .mockResolvedValueOnce('e3');
    const nextState = vi.fn(() => bag(1));
    const { saver, beforeSave } = saverWith({ saveState, nextState, ownWrite: true });
    await saver.save();
    expect(saver.persisted()).toBe(true);
    expect(nextState).toHaveBeenCalledTimes(1);
    expect(beforeSave).toHaveBeenCalledTimes(1);
    expect(saveState.mock.calls.map((c) => c[2])).toEqual([nextState.mock.results[0]!.value, nextState.mock.results[0]!.value]);
  });

  it('a bag that cannot be built warns through the save, never escaping it', async () => {
    const saveState = vi.fn(async () => 'e2');
    const { saver, beforeSave, warn } = saverWith({
      saveState,
      nextState: () => {
        throw new Error('the bag could not be built');
      },
    });
    await expect(saver.save()).resolves.toBeUndefined();
    expect(saver.persisted()).toBe(false);
    expect(beforeSave).not.toHaveBeenCalled();
    expect(saveState).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Failed to persist the state of nested stack'));
  });

  it('marks nothing once it declined a rewrite', async () => {
    const saveState = vi.fn(async () => {
      throw new Error('PreconditionFailed');
    });
    const { saver, beforeSave } = saverWith({ saveState });
    await saver.save();
    expect(() => saver.throwIfDeclined()).toThrow(/Cannot record the revert of nested stack/);
    expect(beforeSave).toHaveBeenCalledTimes(1);
    await saver.save();
    expect(beforeSave).toHaveBeenCalledTimes(1);
  });
});
