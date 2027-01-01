import { describe, it, expect } from 'vite-plus/test';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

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
    ['a parameter and a literal', { Ref: 'PoolParam' }, 'us-east-1_a'],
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

  it('leaves attachments of two pools of the template unordered', () => {
    const graph = build({
      Pool: pool,
      Other: pool,
      All: look({ Ref: 'Pool' }, 'ALL'),
      One: look({ Ref: 'Other' }, 'c'),
    });
    expect(graph.hasEdge('One', 'All')).toBe(false);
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
