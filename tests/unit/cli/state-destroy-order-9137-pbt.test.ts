/**
 * Property test of the real `orderNamedConsumersFirst` over random import graphs and typed
 * orders, the twin of `specs/tla/state-destroy-order/CdkdStateDestroyOrder.tla` (go-to-k/cdkd#9137):
 *
 *   AllNamedDestroyed (CdkdStateDestroyOrder.tla:84) -> when every consumer of a named stack is
 *     named, destroying in the returned order never meets an active-import refusal.
 *   NoImportedProducerDestroyed (CdkdStateDestroyOrder.tla:87) -> the order never puts a named
 *     producer before a named consumer, and holds each name once.
 *
 * Replay a failure with the `{ seed, path, endOnFailure: true }` fast-check prints.
 */
import { describe, expect, it } from 'vite-plus/test';
import fc from 'fast-check';
import { orderNamedConsumersFirst } from '../../../src/cli/commands/state/destroy-order.js';
import type { StackState } from '../../../src/types/state.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 9137);
const RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 300);

// An acyclic graph: stack i imports only from stacks with a lower index.
const world = fc.integer({ min: 1, max: 6 }).chain((n) =>
  fc.record({
    imports: fc.tuple(
      ...Array.from({ length: n }, (_, i) =>
        fc.subarray(Array.from({ length: i }, (_, j) => j))
      )
    ),
    named: fc.subarray(Array.from({ length: n }, (_, i) => i), { minLength: 1 }),
    perm: fc.array(fc.nat(), { minLength: n, maxLength: n }),
  })
);

const name = (i: number): string => `S${i}`;

function stateOf(i: number, imports: number[][]): StackState {
  return {
    version: 1,
    stackName: name(i),
    region: 'us-east-1',
    resources: {},
    outputs: {},
    lastModified: 0,
    imports: imports[i]!.map((p) => ({ sourceStack: name(p), sourceRegion: 'us-east-1', exportName: `e${p}` })),
  };
}

describe('orderNamedConsumersFirst over random import graphs (#9137)', () => {
  it('destroys every named stack whose consumers are all named, consumers first', async () => {
    let closedRuns = 0;
    await fc.assert(
      fc.asyncProperty(world, async ({ imports, named, perm }) => {
        const n = imports.length;
        const typed = [...named].sort((a, b) => (perm[a]! - perm[b]!) || a - b).map(name);
        const order = await orderNamedConsumersFirst(
          typed,
          Array.from({ length: n }, (_, i) => ({ stackName: name(i), region: 'us-east-1' })),
          undefined,
          {
            stateBackend: {
              getState: (async (s: string) => ({ state: stateOf(Number(s.slice(1)), imports), etag: '"e"' })) as never,
            },
            regionFor: async () => 'us-east-1',
          }
        );
        expect([...order].sort()).toEqual([...typed].sort());

        const namedSet = new Set(named);
        const live = new Set(Array.from({ length: n }, (_, i) => i));
        const closed = named.every((s) =>
          imports.every((from, c) => !from.includes(s) || namedSet.has(c))
        );
        if (closed) closedRuns++;
        for (const stack of order.map((s) => Number(s.slice(1)))) {
          const blocked = [...live].some((c) => c !== stack && imports[c]!.includes(stack));
          if (closed) expect(blocked).toBe(false);
          for (const c of named) {
            if (imports[c]!.includes(stack)) expect(live.has(c)).toBe(false);
          }
          if (blocked) break;
          live.delete(stack);
        }
      }),
      { seed: SEED, numRuns: RUNS }
    );
    expect(closedRuns).toBeGreaterThan(RUNS / 10);
  });
});
