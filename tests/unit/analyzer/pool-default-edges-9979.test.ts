import { describe, it, expect, vi } from 'vite-plus/test';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { buildDeleteGraph } from '../../../src/cli/commands/destroy-runner/under-lock-steps.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';

const UI = 'AWS::Cognito::UserPoolUICustomizationAttachment';
const pool = { Type: 'AWS::Cognito::UserPool', Properties: {} };
const look = (userPoolId: unknown, clientId: unknown, type = UI, DependsOn?: string[]) => ({
  Type: type,
  Properties: { UserPoolId: userPoolId, ClientId: clientId, CSS: '' },
  ...(DependsOn && { DependsOn }),
});
const build = (Resources: Record<string, unknown>, Parameters?: Record<string, unknown>) => {
  const builder = new DagBuilder({ quiet: true });
  return builder.buildGraph({ Resources, Parameters } as unknown as CloudFormationTemplate);
};
const client = {
  Type: 'AWS::Cognito::UserPoolClient',
  Properties: { UserPoolId: { Ref: 'Pool' } },
};

describe('the pool-wide UI customization is created after the per-client ones', () => {
  it.each([
    ['Ref', { Ref: 'Pool' }, { Ref: 'Pool' }],
    ['GetAtt and Ref', { 'Fn::GetAtt': ['Pool', 'UserPoolId'] }, { Ref: 'Pool' }],
    ['literal pool ids', 'us-east-1_a', 'us-east-1_a'],
    ['one parameter', { Ref: 'PoolParam' }, { Ref: 'PoolParam' }],
    ['the string GetAtt form', { 'Fn::GetAtt': 'Pool.UserPoolId' }, { Ref: 'Pool' }],
  ])('%s', (_name, allPool, clientPool) => {
    const graph = build(
      {
        Pool: pool,
        Web: client,
        All: look(allPool, 'ALL'),
        One: look(clientPool, { Ref: 'Web' }),
        Two: look(clientPool, 'literal-client'),
      },
      { PoolParam: { Type: 'String' } }
    );
    expect(graph.hasEdge('One', 'All')).toBe(true);
    expect(graph.hasEdge('Two', 'All')).toBe(true);
    expect(graph.hasEdge('One', 'Two')).toBe(false);
    expect(graph.hasEdge('Two', 'One')).toBe(false);
  });

  it.each([
    ['two pools of the template', { Ref: 'Pool' }, { Ref: 'Other' }],
    ['two literal pool ids', 'us-east-1_a', 'us-east-1_b'],
    ['a pool chosen by a condition', { 'Fn::If': ['C', { Ref: 'Pool' }, 'x'] }, { Ref: 'Pool' }],
    ['no pool', undefined, undefined],
  ])('leaves attachments unordered: %s', (_name, allPool, clientPool) => {
    const graph = build({
      Pool: pool,
      Other: pool,
      All: look(allPool, 'ALL'),
      One: look(clientPool, 'c'),
    });
    expect(graph.hasEdge('One', 'All')).toBe(false);
  });

  it('keeps an order that runs through another pool', () => {
    const graph = build({
      AllA: look('pool-a', 'ALL', UI, ['ClientB']),
      AllB: look('pool-b', 'ALL', UI, ['ClientC']),
      ClientB: look('pool-b', 'b'),
      ClientC: look('pool-c', 'c'),
    });
    expect(graph.hasEdge('ClientB', 'AllB')).toBe(true);
    expect(graph.hasEdge('ClientC', 'AllA')).toBe(false);
  });

  it("keeps another pool's resources deletable when a delete of the pool-wide one fails", () => {
    const row = (resourceType: string, properties: unknown, dependencies: string[] = []) => ({
      physicalId: 'x',
      resourceType,
      properties,
      attributes: {},
      dependencies,
    });
    const { dagBuilder, graph, blockingGraph } = buildDeleteGraph(
      {
        version: 1,
        stackName: 'S',
        outputs: {},
        lastModified: 0,
        resources: {
          PoolA: row(pool.Type, {}),
          PoolB: row(pool.Type, {}),
          AllA: row(UI, { UserPoolId: 'pool-a', ClientId: 'ALL' }, ['PoolA']),
          OneA: row(UI, { UserPoolId: 'pool-a', ClientId: 'a' }, ['PoolA']),
          OneB: row(UI, { UserPoolId: 'pool-b', ClientId: 'b' }, ['PoolB']),
        },
      } as unknown as StackState,
      { info: vi.fn(), debug: vi.fn() } as never
    );
    expect(graph.hasEdge('OneA', 'AllA')).toBe(true);
    expect([...dagBuilder.getAllDependencies(blockingGraph, 'AllA')].sort()).toEqual([
      'OneA',
      'PoolA',
    ]);
  });

  it('keeps the order the template declares', () => {
    const graph = build({
      Pool: pool,
      All: look({ Ref: 'Pool' }, 'ALL'),
      One: look({ Ref: 'Pool' }, 'c', UI, ['All']),
    });
    expect(graph.hasEdge('All', 'One')).toBe(true);
    expect(graph.hasEdge('One', 'All')).toBe(false);
  });

  it('does not order risk configurations, which Cognito accepts in any order', () => {
    const risk = 'AWS::Cognito::UserPoolRiskConfigurationAttachment';
    const graph = build({
      Pool: pool,
      All: look({ Ref: 'Pool' }, 'ALL', risk),
      One: look({ Ref: 'Pool' }, 'c', risk),
    });
    expect(graph.hasEdge('One', 'All')).toBe(false);
  });
});
