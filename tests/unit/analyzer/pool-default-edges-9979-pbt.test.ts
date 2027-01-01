/**
 * go-to-k/cdkd#9979, over generated templates.
 *
 * NoRefusedClient (specs/tla/pool-default/CdkdPoolDefault.tla) -> a pool's ALL attachment comes
 * after every client attachment of that pool, unless no order satisfies both that and the template.
 */
import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 9979);
const RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 400);

interface Node {
  kind: 'all' | 'client' | 'other';
  pool: 'PoolA' | 'PoolB';
  /** Indexes of earlier nodes, so the template itself never holds a cycle. */
  after: number[];
}

const nodesArb: fc.Arbitrary<Node[]> = fc.integer({ min: 2, max: 8 }).chain((n) =>
  fc.tuple(
    ...Array.from({ length: n }, (_, i) =>
      fc.record({
        kind: fc.constantFrom<Node['kind']>('all', 'client', 'other'),
        pool: fc.constantFrom<Node['pool']>('PoolA', 'PoolB'),
        after:
          i === 0
            ? fc.constant<number[]>([])
            : fc.uniqueArray(fc.nat({ max: i - 1 }), { maxLength: 2 }),
      })
    )
  )
);

const id = (i: number): string => `N${i}`;

const toTemplate = (nodes: Node[], order: number[]): CloudFormationTemplate => {
  const Resources: Record<string, unknown> = {};
  for (const i of order) {
    const { kind, pool, after } = nodes[i]!;
    Resources[id(i)] = {
      ...(after.length > 0 && { DependsOn: after.map(id) }),
      ...(kind === 'other'
        ? { Type: 'AWS::SQS::Queue', Properties: {} }
        : {
            Type: 'AWS::Cognito::UserPoolUICustomizationAttachment',
            Properties: { UserPoolId: { Ref: pool }, ClientId: kind === 'all' ? 'ALL' : `c${i}` },
          }),
    };
  }
  for (const pool of ['PoolA', 'PoolB'])
    Resources[pool] = { Type: 'AWS::Cognito::UserPool', Properties: {} };
  return { Resources } as unknown as CloudFormationTemplate;
};

/** Whether the declared order and the wanted one can both hold, decided without the builder. */
const satisfiable = (nodes: Node[]): boolean => {
  const before = nodes.map((node, i) => {
    const wanted = nodes.flatMap((other, j) =>
      node.kind === 'all' && other.kind === 'client' && other.pool === node.pool ? [j] : []
    );
    return new Set([...node.after, ...wanted].filter((j) => j !== i));
  });
  const done = new Set<number>();
  for (;;) {
    const next = before.findIndex((deps, i) => !done.has(i) && [...deps].every((d) => done.has(d)));
    if (next === -1) return done.size === nodes.length;
    done.add(next);
  }
};

const caseArb = nodesArb.chain((nodes) =>
  fc.record({
    nodes: fc.constant(nodes),
    order: fc.shuffledSubarray(
      nodes.map((_, i) => i),
      { minLength: nodes.length, maxLength: nodes.length }
    ),
  })
);

describe('the pool default edges over generated templates', () => {
  it('orders each ALL attachment after the clients of its pool and never closes a cycle', () => {
    const reached = { ordered: 0, skipped: 0, otherPool: 0 };
    fc.assert(
      fc.property(caseArb, ({ nodes, order }) => {
        const builder = new DagBuilder({ quiet: true });
        // buildGraph throws on a cycle.
        const graph = builder.buildGraph(toTemplate(nodes, order));
        const possible = satisfiable(nodes);
        const waitsFor = (from: number, on: number): boolean =>
          builder.getAllDependencies(graph, id(from)).has(id(on));
        nodes.forEach((all, a) => {
          if (all.kind !== 'all') return;
          nodes.forEach((client, c) => {
            if (client.kind !== 'client') return;
            if (client.pool === all.pool) {
              const forward = waitsFor(a, c);
              expect(forward !== waitsFor(c, a)).toBe(true);
              if (possible) expect(forward).toBe(true);
              reached[forward ? 'ordered' : 'skipped']++;
            } else {
              expect(graph.hasEdge(id(c), id(a))).toBe(all.after.includes(c));
              reached.otherPool++;
            }
          });
        });
      }),
      { seed: SEED, numRuns: RUNS }
    );
    for (const count of Object.values(reached)) expect(count).toBeGreaterThan(20);
  });
});
