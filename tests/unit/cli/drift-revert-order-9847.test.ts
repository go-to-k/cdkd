/**
 * Property test of the order `drift --revert` updates resources in, the twin of
 * `specs/tla/drift-revert-order/CdkdDriftRevertOrder.tla` (go-to-k/cdkd#9847):
 *
 *   ReferentFirst -> a revert starts only once every drifted resource it depends on, directly or
 *     through resources that did not drift, has ended.
 *   AllRun -> every revert runs once, over recorded cycles and failed reverts too.
 */
import { describe, expect, it } from 'vite-plus/test';
import fc from 'fast-check';
import { runInDependencyOrder } from '../../../src/cli/commands/drift/plan.js';

const ids = ['a', 'b', 'c', 'd', 'e', 'f'];

function reachable(edges: Record<string, string[]>, from: string): Set<string> {
  const seen = new Set<string>();
  const walk = (id: string): void => {
    for (const next of edges[id] ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      walk(next);
    }
  };
  walk(from);
  return seen;
}

describe('runInDependencyOrder', () => {
  it('runs every task once, each after what it depends on, within the concurrency', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.dictionary(fc.constantFrom(...ids), fc.uniqueArray(fc.constantFrom(...ids, 'gone'), { maxLength: 3 })),
        fc.uniqueArray(fc.constantFrom(...ids)),
        fc.integer({ min: 1, max: 4 }),
        fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 6, maxLength: 6 }),
        async (edges, drifted, concurrency, ticks) => {
          const ended = new Set<string>();
          const started: string[] = [];
          let running = 0;
          await runInDependencyOrder(
            drifted.map((id) => ({
              id,
              run: async () => {
                running++;
                expect(running).toBeLessThanOrEqual(concurrency);
                started.push(id);
                for (const other of reachable(edges, id)) {
                  if (!drifted.includes(other) || ended.has(other) || other === id) continue;
                  // Only tasks on one cycle do not wait for each other.
                  expect(reachable(edges, other).has(id)).toBe(true);
                }
                for (let i = 0; i < ticks[ids.indexOf(id)]!; i++) await Promise.resolve();
                running--;
                ended.add(id);
              },
            })),
            (id) => edges[id] ?? [],
            concurrency
          );
          expect([...started].sort()).toEqual([...drifted].sort());
        }
      )
    );
  });

  it('runs independent tasks side by side', async () => {
    let running = 0;
    let most = 0;
    const task = (id: string) => ({
      id,
      run: async () => {
        most = Math.max(most, ++running);
        await new Promise((resolve) => setTimeout(resolve, 1));
        running--;
      },
    });
    await runInDependencyOrder(ids.map(task), () => [], 4);
    expect(most).toBe(4);
  });

  it('rejects with the error of a task that throws', async () => {
    const run = runInDependencyOrder(
      [
        { id: 'a', run: () => Promise.reject(new Error('boom')) },
        { id: 'b', run: async () => undefined },
      ],
      (id) => (id === 'b' ? ['a'] : []),
      4
    );
    await expect(run).rejects.toThrow('boom');
  });

  it('keeps the error of a task that throws while another ends', async () => {
    const run = runInDependencyOrder(
      [
        { id: 'a', run: async () => undefined },
        { id: 'b', run: () => Promise.reject(new Error('boom')) },
      ],
      () => [],
      4
    );
    await expect(run).rejects.toThrow('boom');
  });

  it('starts nothing once stopped, waits for what runs, and names what never started', async () => {
    let stopped = false;
    const ended: string[] = [];
    const left = await runInDependencyOrder(
      ids.map((id) => ({
        id,
        run: async () => {
          if (id === 'b') stopped = true;
          await new Promise((resolve) => setTimeout(resolve, 1));
          ended.push(id);
        },
      })),
      () => [],
      2,
      () => stopped
    );
    expect(ended.sort()).toEqual(['a', 'b']);
    expect(left).toEqual(['c', 'd', 'e', 'f']);
  });
});
