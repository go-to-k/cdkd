/**
 * go-to-k/cdkd#9633: a nested stack's cleanup runs where its row stands in the old template's
 * delete order. Whatever depended on the row is deleted before it, whatever the row depended on
 * after it, and everything else waits for it.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((value: unknown) => Promise.resolve(value)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));
vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  withResourceDeadline: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

import {
  type CleanupOrderNode,
  cleanupDeleteOrder,
  nestedNodeId,
} from '../../../src/deployment/deploy-engine/replacement/cleanup-order.js';
import {
  type NestedCleanupContext,
  NestedCleanupQueue,
  getNestedCleanupQueue,
} from '../../../src/deployment/nested-cleanup-scope.js';
import { type Harness, removalHarness } from './_removal-cleanup-harness.js';

const KINDS = ['deferred', 'carried', 'removal'] as const;

/** Deterministic, so a failing seed replays. */
function random(seed: number): () => number {
  // A small seed would make the first value close to 0 every time.
  let x = seed * 1_000_003;
  return () => {
    x = (Math.imul(x, 48271) >>> 0) % 2147483647;
    return x / 2147483647;
  };
}

function reaches(edges: ReadonlyMap<string, ReadonlySet<string>>, from: string): Set<string> {
  const seen = new Set<string>();
  const stack = [...(edges.get(from) ?? [])];
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(edges.get(id) ?? []));
  }
  return seen;
}

describe('nested stack rows in the delete order, over generated templates', () => {
  it('orders every dependency through a row, waits for unrelated ones, and never makes a cycle', () => {
    let through = 0;
    let largest = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const next = random(seed);
      const size = 3 + Math.floor(next() * 6);
      largest = Math.max(largest, size);
      // An entry depends only on earlier ones, as an acyclic template does.
      const entries = Array.from({ length: size }, (_, i) => ({
        id: `L${i}`,
        nested: next() < 0.4,
        deps: Array.from({ length: i }, (_, j) => `L${j}`).filter(() => next() < 0.35),
      }));
      const nodes: CleanupOrderNode[] = entries
        .filter((entry) => !entry.nested)
        .map((entry) => ({
          id: `own#${entry.id}`,
          kind: KINDS[Math.floor(next() * 3)]!,
          logicalId: entry.id,
          resourceType: 'AWS::SQS::Queue',
          dependencies: entry.deps,
        }));
      const rows = new Map(entries.filter((e) => e.nested).map((e) => [e.id, e.deps]));
      const depsOf = new Map(entries.map((e) => [e.id, e.deps]));
      const order = cleanupDeleteOrder(nodes, undefined, {
        rows: [...rows.keys()],
        dependenciesOf: (id) => depsOf.get(id) ?? [],
      });

      const idOf = new Map(
        entries.map((e) => [e.id, e.nested ? nestedNodeId(e.id) : `own#${e.id}`])
      );
      for (const id of order.keys()) expect(reaches(order, id).has(id), `seed ${seed}`).toBe(false);
      for (const entry of entries) {
        for (const dep of entry.deps) {
          if (!entry.nested && !rows.has(dep)) continue;
          through++;
          expect(
            reaches(order, idOf.get(dep)!).has(idOf.get(entry.id)!),
            `seed ${seed}: ${dep} must wait for ${entry.id}`
          ).toBe(true);
        }
      }
      const usesRow = (id: string): boolean =>
        depsOf.get(id)!.some((dep) => rows.has(dep) || usesRow(dep));
      for (const node of nodes) {
        for (const row of rows.keys()) {
          const id = nestedNodeId(row);
          // Either way round, never unordered: the nested stack may hold an old user no
          // dependency names.
          expect(
            reaches(order, node.id).has(id) !== reaches(order, id).has(node.id),
            `seed ${seed}`
          ).toBe(true);
          if (!usesRow(node.logicalId)) expect(reaches(order, node.id).has(id)).toBe(true);
        }
      }
    }
    expect(through).toBeGreaterThan(200);
    expect(largest).toBe(8);
  });

  const own = (
    id: string,
    kind: CleanupOrderNode['kind'],
    dependencies: string[]
  ): CleanupOrderNode => ({ id, kind, logicalId: id, resourceType: 'T', dependencies });

  it('keeps an order between own resources that goes through an idle one', () => {
    const template: Record<string, string[]> = { Rule: ['Relay'], Relay: ['Q'], Q: ['Row'] };
    const order = cleanupDeleteOrder(
      [own('Rule', 'deferred', ['Relay']), own('Q', 'removal', ['Row'])],
      undefined,
      { rows: ['Row'], dependenciesOf: (id) => template[id] ?? [] }
    );
    expect(reaches(order, nestedNodeId('Row'))).toEqual(new Set(['Q', 'Rule']));
  });

  it("follows a chain of the last template before an earlier deploy's direct dependency", () => {
    const template: Record<string, string[]> = {
      Rule: ['Row'],
      Row: ['A'],
      A: ['Idle'],
      Idle: ['B'],
      B: ['C'],
    };
    const order = cleanupDeleteOrder(
      [
        own('Rule', 'removal', ['Row']),
        own('A', 'deferred', ['Idle']),
        own('B', 'deferred', ['C']),
        own('C', 'carried', ['Rule']),
      ],
      undefined,
      { rows: ['Row'], dependenciesOf: (id) => template[id] ?? [] }
    );
    expect([...reaches(order, nestedNodeId('Row'))]).toEqual(['Rule']);
  });

  it("follows the last template before an earlier deploy's copy", () => {
    const template: Record<string, string[]> = { Rule: ['Row'], Row: ['Q'] };
    const nodes = [own('Rule', 'deferred', ['Row']), own('Q', 'carried', ['Rule'])];
    for (const list of [nodes, [...nodes].reverse()]) {
      const order = cleanupDeleteOrder(list, undefined, {
        rows: ['Row'],
        dependenciesOf: (id) => template[id] ?? [],
      });
      expect(reaches(order, nestedNodeId('Row')).has('Rule')).toBe(true);
    }
  });

  it('breaks a cycle that records of two template generations make', () => {
    const nodes: CleanupOrderNode[] = [
      { id: 'n', kind: 'carried', logicalId: 'N', resourceType: 'T', dependencies: ['Row'] },
    ];
    const order = cleanupDeleteOrder(nodes, undefined, {
      rows: ['Row'],
      dependenciesOf: () => ['N'],
    });
    expect(order.get(nestedNodeId('Row'))).toEqual(new Set());
    expect(order.get('n')).toEqual(new Set([nestedNodeId('Row')]));
  });
});

describe('what a recorded dependency through a nested stack outranks and reaches', () => {
  const deps: Record<string, string[]> = {
    Relay: ['Owner'],
    Owner: ['Bus'],
    User: ['Rule'],
  };
  const dependenciesOf = (id: string): string[] => deps[id] ?? [];
  const removal = (logicalId: string, resourceType: string, dependencies: string[] = []) => ({
    id: `own#${logicalId}`,
    kind: 'deferred' as const,
    logicalId,
    resourceType,
    dependencies,
  });

  it('goes through a nested stack that has nothing to clean up', () => {
    const order = cleanupDeleteOrder([removal('Rule', 'AWS::Events::Rule', ['Relay'])], undefined, {
      rows: ['Owner'],
      dependenciesOf,
    });
    expect(order.get(nestedNodeId('Owner'))).toEqual(new Set(['own#Rule']));
    expect(order.get('own#Rule')).toEqual(new Set());
  });

  it('drops an order inferred from resource types that contradicts it', () => {
    // Types alone say the rule goes before the bus; the records say bus -> User -> Owner -> rule.
    const nodes = [
      removal('Bus', 'AWS::Events::EventBus', ['User']),
      removal('Rule', 'AWS::Events::Rule'),
    ];
    const chain: Record<string, string[]> = { User: ['Owner'], Owner: ['Rule'] };
    const order = cleanupDeleteOrder(nodes, undefined, {
      rows: ['Owner', 'User'],
      dependenciesOf: (id) => chain[id] ?? [],
    });
    expect(order.get(nestedNodeId('User'))).toEqual(new Set(['own#Bus']));
    expect(order.get(nestedNodeId('Owner'))).toEqual(new Set([nestedNodeId('User')]));
    expect(order.get('own#Rule')).toEqual(
      new Set([nestedNodeId('Owner'), nestedNodeId('User')])
    );
    expect(order.get('own#Bus')).toEqual(new Set());
  });
});

describe('a deploy runs its nested stacks’ cleanups in that order', () => {
  let h: Harness;
  beforeEach(() => {
    h = removalHarness();
  });

  async function deployWith(
    children: string[],
    opts: Parameters<Harness['deploy']>[1],
    concurrency: number,
    run?: (name: string, context: NestedCleanupContext) => Promise<void>
  ) {
    const engine = h.makeEngine({ concurrency });
    const update = h.provider.update;
    h.provider.update = vi.fn(async (...args: Parameters<typeof update>) => {
      for (const child of children) {
        getNestedCleanupQueue()!.enqueue({
          stackName: `MyStack~${child}`,
          run: async (context) => {
            await run?.(child, context);
            h.order.push(`cleanup ${child}`);
            return { updatePartial: 0 };
          },
          abandon: () => undefined,
          fail: () => ({ updatePartial: 0 }),
        });
      }
      return update(...args);
    }) as typeof update;
    await h.deploy(engine, opts);
    return h.order.filter((step) => !step.startsWith('update'));
  }

  it.each([1, 4])('users of a row first, what it used last (concurrency %i)', async (concurrency) => {
    const order = await deployWith(
      ['Owner', 'Reader'],
      {
        removed: ['Used', 'User'],
        records: { User: { dependencies: ['Owner'] } },
        rows: { Owner: ['Used'], Reader: ['Owner'] },
      },
      concurrency
    );
    expect(order).toHaveLength(4);
    const at = (step: string): number => order.indexOf(step);
    expect(at('delete User-1')).toBeLessThan(at('cleanup Owner'));
    expect(at('cleanup Reader')).toBeLessThan(at('cleanup Owner'));
    expect(at('cleanup Owner')).toBeLessThan(at('delete Used-1'));
  });

  it('runs a cleanup of a stack that deletes nothing itself', async () => {
    expect(await deployWith(['Owner'], { rows: { Owner: [] } }, 4)).toEqual(['cleanup Owner']);
  });

  it('still deletes its own resources when a nested cleanup throws', async () => {
    const order = await deployWith(
      ['Owner'],
      { removed: ['Used'], rows: { Owner: ['Used'] } },
      4,
      async () => {
        throw new Error('boom');
      }
    );
    expect(order).toEqual(['delete Used-1']);
  });
});

describe('the queue', () => {
  const pass = (events: string[], queue: NestedCleanupQueue, stackName: string, pulls = true) =>
    queue.enqueue({
      stackName,
      run: async ({ below }) => {
        if (pulls) for (const row of below!.rows) await below!.run(row);
        events.push(stackName);
        return { updatePartial: 0 };
      },
      abandon: () => undefined,
      fail: () => ({ updatePartial: 0 }),
    });

  it('runs a nested cleanup its parent’s pass never ran', async () => {
    const events: string[] = [];
    const queue = new NestedCleanupQueue();
    pass(events, queue, 'R~A~G');
    pass(events, queue, 'R~A', false);
    await queue.runAll({ interrupted: () => false }, { info: vi.fn(), warn: vi.fn() }, 4);
    expect(events).toEqual(['R~A', 'R~A~G']);
  });

  it.each([1, 2, 3])('keeps to a concurrency of %i over every level', async (limit) => {
    const queue = new NestedCleanupQueue();
    let running = 0;
    let most = 0;
    const work = async (): Promise<void> => {
      most = Math.max(most, ++running);
      for (let tick = 0; tick < 20; tick++) await Promise.resolve();
      running--;
    };
    const ran: string[] = [];
    for (const name of ['R~A~1', 'R~A~2', 'R~A~3', 'R~B~1', 'R~B~2', 'R~B~3', 'R~C~1', 'R~A', 'R~B', 'R~C']) {
      queue.enqueue({
        stackName: name,
        run: async ({ below }) => {
          await Promise.all(below!.rows.map((row) => below!.run(row)));
          // A pass that waited for its nested stacks goes on with its own deletes.
          await work();
          ran.push(name);
          return { updatePartial: 0 };
        },
        abandon: () => undefined,
        fail: () => ({ updatePartial: 0 }),
      });
    }
    await queue.runAll({ interrupted: () => false }, { info: vi.fn(), warn: vi.fn() }, limit);
    expect(ran).toHaveLength(10);
    expect(most).toBe(limit);
  });

  it('saves right after its deletes when nothing is queued below', async () => {
    const queue = new NestedCleanupQueue();
    const events: string[] = [];
    for (const name of ['R~A', 'R~B', 'R~C']) {
      queue.enqueue({
        stackName: name,
        run: async ({ below }) => {
          events.push(`${name} deleted`);
          await below!.runRest();
          events.push(`${name} saved`);
          return { updatePartial: 0 };
        },
        abandon: () => undefined,
        fail: () => ({ updatePartial: 0 }),
      });
    }
    await queue.runAll({ interrupted: () => false }, { info: vi.fn(), warn: vi.fn() }, 1);
    expect(events).toEqual(
      ['R~A', 'R~B', 'R~C'].flatMap((name) => [`${name} deleted`, `${name} saved`])
    );
  });

  it('names the rows below a stack once, through a level that queued nothing', () => {
    const queue = new NestedCleanupQueue();
    for (const name of ['R~A~G1', 'R~A~G2~H', 'R~A~G2', 'R~B', 'R~AB']) pass([], queue, name);
    expect(queue.rowsBelow('R')).toEqual(['A', 'B', 'AB']);
    expect(queue.rowsBelow('R~A')).toEqual(['G1', 'G2']);
    expect(queue.rowsBelow('R~B')).toEqual([]);
  });
});
