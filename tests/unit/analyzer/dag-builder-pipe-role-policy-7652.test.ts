import { describe, it, expect } from 'vite-plus/test';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

/**
 * go-to-k/cdkd#7652: an L1 pipe refers only to its role, so without an
 * implicit edge cdkd created it beside the role's policy, and AWS failed the
 * pipe when its create-time permission check ran before the grant.
 */
const template = (pipe: Record<string, unknown>, extra = {}): CloudFormationTemplate => ({
  Resources: {
    Source: { Type: 'AWS::SQS::Queue', Properties: {} },
    PipeRole: { Type: 'AWS::IAM::Role', Properties: {} },
    PipeRoleDefaultPolicy: {
      Type: 'AWS::IAM::Policy',
      Properties: { Roles: [{ Ref: 'PipeRole' }], PolicyDocument: {} },
    },
    Pipe: { Type: 'AWS::Pipes::Pipe', Properties: pipe },
    ...extra,
  },
});

const levelOf = (levels: string[][], id: string): number =>
  levels.findIndex((level) => level.includes(id));

describe('DagBuilder: a pipe waits for its role policies (go-to-k/cdkd#7652)', () => {
  it('orders the pipe after every policy attached to its role (GetAtt Arn)', () => {
    const builder = new DagBuilder();
    const graph = builder.buildGraph(
      template(
        {
          RoleArn: { 'Fn::GetAtt': ['PipeRole', 'Arn'] },
          Source: { 'Fn::GetAtt': ['Source', 'Arn'] },
        },
        {
          LateGrant: {
            Type: 'AWS::IAM::RolePolicy',
            Properties: { RoleName: { Ref: 'PipeRole' }, PolicyDocument: {} },
          },
        }
      )
    );
    const deps = builder.getDirectDependencies(graph, 'Pipe');
    expect(deps).toContain('PipeRoleDefaultPolicy');
    expect(deps).toContain('LateGrant');
    const levels = builder.getExecutionLevels(graph);
    expect(levelOf(levels, 'Pipe')).toBeGreaterThan(levelOf(levels, 'PipeRoleDefaultPolicy'));
  });

  it('skips the edge that would close a cycle (a policy that names the pipe)', () => {
    const builder = new DagBuilder();
    const graph = builder.buildGraph(
      template(
        { RoleArn: { 'Fn::GetAtt': ['PipeRole', 'Arn'] } },
        {
          PipeRoleDefaultPolicy: {
            Type: 'AWS::IAM::Policy',
            Properties: {
              Roles: [{ Ref: 'PipeRole' }],
              PolicyDocument: { Statement: [{ Resource: { 'Fn::GetAtt': ['Pipe', 'Arn'] } }] },
            },
          },
        }
      )
    );
    expect(builder.getDirectDependencies(graph, 'PipeRoleDefaultPolicy')).toContain('Pipe');
    expect(builder.getDirectDependencies(graph, 'Pipe')).not.toContain('PipeRoleDefaultPolicy');
    expect(() => builder.getExecutionLevels(graph)).not.toThrow();
  });

  it('adds nothing for a role given as a literal ARN', () => {
    const builder = new DagBuilder();
    const graph = builder.buildGraph(
      template({ RoleArn: 'arn:aws:iam::123456789012:role/outside' })
    );
    expect(builder.getDirectDependencies(graph, 'Pipe')).not.toContain('PipeRoleDefaultPolicy');
  });

  it('leaves other role users alone (an EventBridge rule target role)', () => {
    const builder = new DagBuilder();
    const graph = builder.buildGraph(
      template(
        { RoleArn: { 'Fn::GetAtt': ['PipeRole', 'Arn'] } },
        {
          Rule: {
            Type: 'AWS::Events::Rule',
            Properties: { RoleArn: { 'Fn::GetAtt': ['PipeRole', 'Arn'] } },
          },
        }
      )
    );
    expect(builder.getDirectDependencies(graph, 'Rule')).not.toContain('PipeRoleDefaultPolicy');
  });
});
