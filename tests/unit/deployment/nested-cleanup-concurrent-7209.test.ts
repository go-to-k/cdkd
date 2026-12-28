/**
 * go-to-k/cdkd#7209: the root runs its descendants' queued cleanup passes up
 * to `--concurrency` at once. A pass runs its descendants' passes itself
 * (go-to-k/cdkd#9633), siblings run side by side, and two passes of the same
 * stack never overlap. With a concurrency of 1 the queue runs one pass at a
 * time.
 */

import { describe, it, expect, vi } from 'vite-plus/test';
import {
  NestedCleanupQueue,
  type CleanupAbandonCause,
  type NestedCleanupOutcome,
} from '../../../src/deployment/nested-cleanup-scope.js';

interface Gate {
  readonly open: () => void;
  readonly fail: (error: Error) => void;
}

/** A queue whose passes each wait for their gate, recording start and end. */
function harness() {
  const queue = new NestedCleanupQueue();
  const events: string[] = [];
  const gates = new Map<string, Gate>();
  let running = 0;
  let peak = 0;
  const abandoned: Array<[string, CleanupAbandonCause]> = [];
  const add = (
    stackName: string,
    options: {
      producer?: true;
      outcome?: NestedCleanupOutcome;
      failOutcome?: NestedCleanupOutcome;
      failThrows?: Error;
    } = {}
  ): void => {
    queue.enqueue({
      stackName,
      ...(options.producer && { producer: true as const }),
      // As a real pass whose own nodes use nothing of its nested stacks: theirs run first.
      run: async ({ below, interrupted }) => {
        await Promise.all((below?.rows ?? []).map((row) => below!.run(row)));
        if (interrupted()) {
          abandoned.push([stackName, 'interrupted']);
          return { updatePartial: 0 };
        }
        return new Promise<NestedCleanupOutcome>((resolve, reject) => {
          events.push(`start ${stackName}`);
          running++;
          peak = Math.max(peak, running);
          gates.set(stackName, {
            open: () => {
              running--;
              events.push(`end ${stackName}`);
              resolve(options.outcome ?? { updatePartial: 0 });
            },
            fail: (error) => {
              running--;
              events.push(`end ${stackName}`);
              reject(error);
            },
          });
        });
      },
      abandon: (why) => abandoned.push([stackName, why]),
      fail: () => {
        if (options.failThrows !== undefined) throw options.failThrows;
        return options.failOutcome ?? { updatePartial: 0 };
      },
    });
  };
  const logger = { info: vi.fn(), warn: vi.fn() };
  return {
    queue,
    events,
    add,
    logger,
    abandoned,
    peak: () => peak,
    started: () => events.filter((e) => e.startsWith('start ')).map((e) => e.slice(6)),
    /** Lets every started pass reach its gate. */
    settle: async (): Promise<void> => {
      for (let i = 0; i < 60; i++) await Promise.resolve();
    },
    open: async (stackName: string): Promise<void> => {
      gates.get(stackName)!.open();
      for (let i = 0; i < 60; i++) await Promise.resolve();
    },
    fail: async (stackName: string, error: Error): Promise<void> => {
      gates.get(stackName)!.fail(error);
      for (let i = 0; i < 60; i++) await Promise.resolve();
    },
  };
}

describe('the root runs queued cleanup passes concurrently, children first (go-to-k/cdkd#7209)', () => {
  it('sibling passes run side by side', async () => {
    const h = harness();
    h.add('R~A');
    h.add('R~B');
    h.add('R~C');

    const done = h.queue.runAll({ interrupted: () => false }, h.logger, 4);
    await h.settle();

    // All three in flight before any ended.
    expect(h.started()).toEqual(['R~A', 'R~B', 'R~C']);
    expect(h.events.some((e) => e.startsWith('end '))).toBe(false);
    await h.open('R~B');
    await h.open('R~C');
    await h.open('R~A');
    await done;
    expect(h.peak()).toBe(3);
  });

  it("an ancestor's pass starts only after every descendant's pass finished", async () => {
    const h = harness();
    // Queue order is the order the children finished: a grandchild before its parent.
    h.add('R~A~G1');
    h.add('R~A~G2');
    h.add('R~B');
    h.add('R~A');

    const done = h.queue.runAll({ interrupted: () => false }, h.logger, 10);
    await h.settle();

    // R~A waits for both grandchildren; its sibling R~B does not.
    expect(h.started()).toEqual(['R~B', 'R~A~G1', 'R~A~G2']);
    await h.open('R~A~G1');
    expect(h.started()).not.toContain('R~A');
    await h.open('R~B');
    expect(h.started()).not.toContain('R~A');
    await h.open('R~A~G2');
    expect(h.started()).toContain('R~A');
    expect(h.events.indexOf('start R~A')).toBeGreaterThan(h.events.indexOf('end R~A~G2'));
    expect(h.events.indexOf('start R~A')).toBeGreaterThan(h.events.indexOf('end R~A~G1'));
    await h.open('R~A');
    await done;
  });

  it('an ancestor queued before its descendant still waits for it', async () => {
    const h = harness();
    h.add('R~A');
    h.add('R~A~G');

    const done = h.queue.runAll({ interrupted: () => false }, h.logger, 4);
    await h.settle();

    expect(h.started()).toEqual(['R~A~G']);
    await h.open('R~A~G');
    expect(h.started()).toEqual(['R~A~G', 'R~A']);
    await h.open('R~A');
    await done;
  });

  it("a held producer's own pass waits for its children's passes", async () => {
    const h = harness();
    h.add('P~X');
    h.add('P', { producer: true });

    const done = h.queue.runAll({ interrupted: () => false }, h.logger, 4);
    await h.settle();

    expect(h.started()).toEqual(['P~X']);
    await h.open('P~X');
    expect(h.started()).toEqual(['P~X', 'P']);
    await h.open('P');
    await done;
  });

  it('a stack named like a sibling prefix is not its descendant', async () => {
    const h = harness();
    h.add('R~AB');
    h.add('R~A');

    const done = h.queue.runAll({ interrupted: () => false }, h.logger, 4);
    await h.settle();

    expect(h.started()).toEqual(['R~AB', 'R~A']);
    await h.open('R~AB');
    await h.open('R~A');
    await done;
  });

  it('two passes of the same stack never overlap, in queue order', async () => {
    const h = harness();
    h.add('R~A');
    h.add('R~A');
    h.add('R~B');

    const done = h.queue.runAll({ interrupted: () => false }, h.logger, 4);
    await h.settle();

    expect(h.started()).toEqual(['R~A', 'R~B']);
    await h.open('R~A');
    expect(h.started()).toEqual(['R~A', 'R~B', 'R~A']);
    await h.open('R~A');
    await h.open('R~B');
    await done;
  });

  it('never runs more passes at once than the concurrency', async () => {
    const h = harness();
    for (const name of ['R~A', 'R~B', 'R~C', 'R~D', 'R~E']) h.add(name);

    const done = h.queue.runAll({ interrupted: () => false }, h.logger, 2);
    await h.settle();

    expect(h.started()).toEqual(['R~A', 'R~B']);
    await h.open('R~A');
    expect(h.started()).toEqual(['R~A', 'R~B', 'R~C']);
    await h.open('R~B');
    await h.open('R~C');
    await h.open('R~D');
    await h.open('R~E');
    await done;
    expect(h.peak()).toBe(2);
  });

  it('without a concurrency it runs one pass at a time', async () => {
    const h = harness();
    h.add('R~A~G');
    h.add('R~B');
    h.add('R~A');

    const done = h.queue.runAll({ interrupted: () => false }, h.logger);
    await h.settle();

    expect(h.started()).toEqual(['R~B']);
    await h.open('R~B');
    expect(h.started()).toEqual(['R~B', 'R~A~G']);
    await h.open('R~A~G');
    await h.open('R~A');
    await done;
    expect(h.peak()).toBe(1);
  });

  it('a failing pass does not stop its siblings or its ancestor, and is reported and counted', async () => {
    const h = harness();
    h.add('R~A~G', { failOutcome: { updatePartial: 2 } });
    h.add('R~B', { outcome: { updatePartial: 1 } });
    h.add('R~A');

    const done = h.queue.runAll({ interrupted: () => false }, h.logger, 4);
    await h.settle();
    await h.fail('R~A~G', new Error('boom'));
    await h.open('R~B');
    await h.open('R~A');
    const outcome = await done;

    expect(h.started()).toEqual(['R~B', 'R~A~G', 'R~A']);
    expect(h.logger.warn).toHaveBeenCalledTimes(1);
    expect(String(h.logger.warn.mock.calls[0]![0])).toContain(
      'The cleanup of nested stack R~A~G failed: boom'
    );
    expect(outcome).toEqual({
      updatePartial: 3,
      nestedUpdatePartial: 3,
      updatedToPartial: 0,
      deleted: 0,
      deleteSkipped: 0,
    });
  });

  it('an interrupt starts no further pass and abandons the waiting ones', async () => {
    const h = harness();
    let interrupted = false;
    h.add('R~A~G');
    h.add('R~B');
    h.add('R~A');
    h.add('R~C');

    const done = h.queue.runAll({ interrupted: () => interrupted }, h.logger, 2);
    await h.settle();
    expect(h.started()).toEqual(['R~B', 'R~A~G']);

    interrupted = true;
    await h.open('R~A~G');
    // The pass still running finishes on its own.
    await h.open('R~B');
    await done;

    expect(h.started()).toEqual(['R~B', 'R~A~G']);
    expect([...h.abandoned].sort()).toEqual([
      ['R~A', 'interrupted'],
      ['R~C', 'interrupted'],
    ]);
  });

  it("merges the counts: a nested child's partials are nested, a producer's moved rows are its own", async () => {
    const h = harness();
    h.add('P~X', { outcome: { updatePartial: 2, updatedToPartial: 2 } });
    h.add('P', { producer: true, outcome: { updatePartial: 1, updatedToPartial: 1 } });

    const done = h.queue.runAll({ interrupted: () => false }, h.logger, 4);
    await h.settle();
    await h.open('P~X');
    await h.open('P');

    expect(await done).toEqual({
      updatePartial: 3,
      nestedUpdatePartial: 2,
      updatedToPartial: 1,
      deleted: 0,
      deleteSkipped: 0,
    });
  });

  it('a throw outside a pass surfaces only after every pass in flight settled, and starts no other', async () => {
    const h = harness();
    const broken = new Error('fail path broke');
    h.add('R~A', { failThrows: broken });
    h.add('R~B');
    h.add('R~C');

    let settled: 'pending' | 'resolved' | 'rejected' = 'pending';
    const done = h.queue.runAll({ interrupted: () => false }, h.logger, 2).then(
      () => void (settled = 'resolved'),
      (error: unknown) => {
        settled = 'rejected';
        throw error;
      }
    );
    await h.settle();
    expect(h.started()).toEqual(['R~A', 'R~B']);

    await h.fail('R~A', new Error('boom'));
    // R~B still runs (its lock held): the queue has not answered yet, and R~C never starts.
    expect(settled).toBe('pending');
    expect(h.started()).toEqual(['R~A', 'R~B']);

    await h.open('R~B');
    await expect(done).rejects.toBe(broken);
    expect(h.started()).toEqual(['R~A', 'R~B']);
    // The pass never started stays queued: the caller's abandon names it.
    expect(h.queue.size).toBe(1);
    h.queue.abandon('failed');
    expect(h.abandoned).toEqual([['R~C', 'failed']]);
  });

  it('an empty queue answers at once', async () => {
    const h = harness();
    expect(await h.queue.runAll({ interrupted: () => false }, h.logger, 4)).toEqual({
      updatePartial: 0,
      nestedUpdatePartial: 0,
      updatedToPartial: 0,
      deleted: 0,
      deleteSkipped: 0,
    });
    expect(h.logger.info).not.toHaveBeenCalled();
  });
});
