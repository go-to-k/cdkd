/**
 * go-to-k/cdkd#9507, over generated templates.
 *
 * NoReadBeforeSupply (specs/tla/late-supplier/CdkdLateSupplier.tla) -> every reader comes after the
 * block, unless the block already waits for that reader.
 */
import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 9507);
const RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 400);

const READ = { 'Fn::Select': [0, { 'Fn::GetAtt': ['Vpc', 'Ipv6CidrBlocks'] }] };

interface Node {
  kind: 'reader' | 'block' | 'ipv4' | 'other';
  /** Indexes of earlier nodes, so the template itself never holds a cycle. */
  after: number[];
}

const nodesArb: fc.Arbitrary<Node[]> = fc.integer({ min: 2, max: 8 }).chain((n) =>
  fc.tuple(
    ...Array.from({ length: n }, (_, i) =>
      fc.record({
        kind: fc.constantFrom<Node['kind']>('reader', 'block', 'ipv4', 'other'),
        after: i === 0 ? fc.constant<number[]>([]) : fc.uniqueArray(fc.nat({ max: i - 1 }), { maxLength: 2 }),
      })
    )
  )
);

const id = (i: number): string => `N${i}`;

const toTemplate = (nodes: Node[], order: number[]): CloudFormationTemplate => {
  const resource = ({ kind, after }: Node): Record<string, unknown> => ({
    ...(after.length > 0 && { DependsOn: after.map(id) }),
    ...(kind === 'reader' && { Type: 'AWS::SSM::Parameter', Properties: { Value: READ } }),
    ...(kind === 'other' && { Type: 'AWS::SQS::Queue', Properties: {} }),
    ...(kind === 'ipv4' && {
      Type: 'AWS::EC2::VPCCidrBlock',
      Properties: { VpcId: { Ref: 'Vpc' }, CidrBlock: '10.1.0.0/16' },
    }),
    ...(kind === 'block' && {
      Type: 'AWS::EC2::VPCCidrBlock',
      Properties: { VpcId: { Ref: 'Vpc' }, AmazonProvidedIpv6CidrBlock: true },
    }),
  });
  const Resources: Record<string, unknown> = {};
  for (const i of order) Resources[id(i)] = resource(nodes[i]!);
  Resources['Vpc'] = { Type: 'AWS::EC2::VPC', Properties: { CidrBlock: '10.0.0.0/16' } };
  return { Resources } as unknown as CloudFormationTemplate;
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

describe('the reader edges over generated templates', () => {
  it('orders every reader after every IPv6 block and never closes a cycle', () => {
    const reached = { ordered: 0, skipped: 0, ipv4: 0 };
    fc.assert(
      fc.property(caseArb, ({ nodes, order }) => {
        const builder = new DagBuilder({ quiet: true });
        // buildGraph throws on a cycle.
        const graph = builder.buildGraph(toTemplate(nodes, order));
        const waitsFor = (from: string, on: string): boolean =>
          builder.getAllDependencies(graph, from).has(on);
        nodes.forEach((reader, r) => {
          if (reader.kind !== 'reader') return;
          nodes.forEach((mover, m) => {
            if (mover.kind === 'block') {
              const forward = waitsFor(id(r), id(m));
              const backward = waitsFor(id(m), id(r));
              expect(forward !== backward).toBe(true);
              reached[forward ? 'ordered' : 'skipped']++;
            } else if (mover.kind === 'ipv4') {
              expect(graph.hasEdge(id(m), id(r))).toBe(reader.after.includes(m));
              reached.ipv4++;
            }
          });
        });
      }),
      { seed: SEED, numRuns: RUNS }
    );
    for (const count of Object.values(reached)) expect(count).toBeGreaterThan(20);
  });
});
