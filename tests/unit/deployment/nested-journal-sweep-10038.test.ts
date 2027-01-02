/**
 * Nested stacks that do not contain each other are swept at the same time (go-to-k/cdkd#10038).
 * Random trees with random failures, for both sweeps: bounded, children before their parent, each
 * under its own lock, and a failure never skips another stack.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  dropNestedChildJournals,
  dropSettledNestedJournals,
  type SettledNestedRows,
} from '../../../src/deployment/nested-child-journal.js';

const NESTED = 'AWS::CloudFormation::Stack';
const BOUND = 10;

interface Node {
  name: string;
  children: Node[];
}

function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomTree(random: () => number, name = 'Root', depth = 0): Node {
  const width = depth >= 4 ? 0 : Math.floor(random() * (depth === 0 ? 16 : 4)) + (depth === 0 ? 1 : 0);
  return {
    name,
    children: Array.from({ length: width }, (_, i) => randomTree(random, `${name}~N${i}`, depth + 1)),
  };
}

const below = (node: Node): Node[] => node.children.flatMap((c) => [c, ...below(c)]);
const idOf = (node: Node): string => node.name.split('~').at(-1)!;
const resourcesOf = (node: Node) =>
  Object.fromEntries([
    ['Queue', { resourceType: 'AWS::SQS::Queue' }],
    ...node.children.map((c) => [idOf(c), { resourceType: NESTED }]),
  ]);
const settledOf = (node: Node): SettledNestedRows =>
  new Map(node.children.map((c) => [idOf(c), settledOf(c)]));

type Failure = 'state' | 'lock' | 'delete' | undefined;

function world(tree: Node, random: () => number) {
  const nodes = new Map(below(tree).map((n) => [n.name, n]));
  const failure = new Map<string, Failure>(
    [...nodes.keys()].map((name) => {
      const r = random();
      return [name, r < 0.06 ? 'state' : r < 0.12 ? 'lock' : r < 0.18 ? 'delete' : undefined];
    })
  );
  const events: string[] = [];
  const held = new Set<string>();
  let active = 0;
  let most = 0;
  const call = async <T>(fn: () => T): Promise<T> => {
    most = Math.max(most, ++active);
    for (let i = Math.floor(random() * 5); i >= 0; i--) await Promise.resolve();
    active--;
    return fn();
  };
  const clear = (name: string) =>
    call(() => {
      expect(held.has(name)).toBe(true);
      events.push(name);
      if (failure.get(name) === 'delete') throw new Error('AccessDenied');
      return 1;
    });
  return {
    nodes,
    failure,
    events,
    held,
    most: () => most,
    logger: { debug: vi.fn(), warn: vi.fn() },
    lockManager: {
      acquireLockWithRetry: (name: string) =>
        call(() => {
          if (failure.get(name) === 'lock') throw new Error('locked');
          expect(held.has(name)).toBe(false);
          held.add(name);
          return true;
        }),
      releaseLock: (name: string) => call(() => void held.delete(name)),
    },
    stateBackend: {
      getState: (name: string) =>
        call(() => {
          if (failure.get(name) === 'state') throw new Error('unreadable');
          return { state: { stackName: name, resources: resourcesOf(nodes.get(name)!) } };
        }),
      deleteRollbackJournal: (name: string) => clear(name).then(() => true),
      dropRollbackJournalSegments: (name: string) => clear(name),
    },
  };
}

const SWEEPS = {
  'after a successful deploy': (tree: Node, w: ReturnType<typeof world>) =>
    dropNestedChildJournals({
      stateBackend: w.stateBackend as never,
      lockManager: w.lockManager as never,
      parentStackName: tree.name,
      region: 'us-east-1',
      resources: resourcesOf(tree) as never,
      logger: w.logger,
    }),
  'after a settled rollback': (tree: Node, w: ReturnType<typeof world>) =>
    dropSettledNestedJournals({
      stateBackend: w.stateBackend as never,
      lockManager: w.lockManager as never,
      parentStackName: tree.name,
      region: 'us-east-1',
      settled: settledOf(tree),
      runId: 'r',
      logger: w.logger,
    }),
};

describe.each(Object.entries(SWEEPS))('the sweep %s', (kind, sweep) => {
  const readsState = kind === 'after a successful deploy';

  it('keeps its order, bound and failure isolation over random trees', async () => {
    let widest = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const random = rng(seed);
      const tree = randomTree(random);
      const w = world(tree, random);
      await sweep(tree, w);

      // An unreadable state hides what is below it, and nothing else does.
      const hidden = (name: string): boolean =>
        readsState &&
        [...w.failure].some(([at, f]) => f === 'state' && name.startsWith(`${at}~`));
      const reached = [...w.nodes.keys()].filter((name) => !hidden(name));
      const expected = reached.filter((name) => w.failure.get(name) !== 'lock');
      expect([...w.events].sort(), `seed ${seed}`).toEqual(expected.sort());
      for (const name of w.events) {
        for (const under of w.events.filter((e) => e.startsWith(`${name}~`))) {
          expect(w.events.indexOf(under), `seed ${seed}: ${under}`).toBeLessThan(
            w.events.indexOf(name)
          );
        }
      }
      const failures = reached.filter((name) =>
        readsState ? w.failure.get(name) : ['lock', 'delete'].includes(w.failure.get(name) ?? '')
      );
      expect(w.logger.warn, `seed ${seed}`).toHaveBeenCalledTimes(failures.length);
      expect(w.held.size, `seed ${seed}`).toBe(0);
      expect(w.most(), `seed ${seed}`).toBeLessThanOrEqual(BOUND);
      widest = Math.max(widest, w.most());
    }
    expect(widest).toBe(BOUND);
  });
});
